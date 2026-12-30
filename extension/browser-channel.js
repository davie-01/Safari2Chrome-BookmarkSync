// One socket per direct browser profile, owned by the MV3 worker, never a tab.
// The only client message is the one-time connection ticket. On a healthy
// connection a beat updates an in-memory deadline and does nothing else.
const silence = 27000;
const retryMs = [2000, 5000, 15000, 40000, 90000, 300000, 600000];
const epoch = p => p?.generation || p?.id;
const active = p => p?.enabled && p.pair && p.access?.active !== false;

export class BrowserChannel {
  constructor(cloud, work, io) {
    this.cloud = cloud;
    this.work = work;
    this.io = io;
    this.state = 'off';
    this.ignoreFocus = false;
    this.link = null;
  }

  show(state) {
    if (state === this.state) return;
    this.state = state;
    this.io.changed();
  }

  drop() {
    const link = this.link;
    this.link = null;
    clearTimeout(this.timer);
    link?.abort.abort();
    link?.socket?.close();
  }

  stop(state = 'off') {
    this.ignoreFocus = true;
    this.drop();
    this.show(state);
    return this.io.save(null);
  }

  // A retry is durable across MV3 suspension. Only failures set an alarm.
  arm(due) {
    clearTimeout(this.timer);
    const delay = due - Date.now();
    if (delay < 30000) this.timer = setTimeout(() => this.resume('alarm'), Math.max(0, delay));
  }

  async retry(link, error) {
    if (link !== this.link) return;
    this.drop();
    if (['expired','subscriptionRequired'].includes(error?.code)) {
      await this.stop('unavailable');
      // Let the ordinary authenticated client validate the failure and handle
      // a revoked device or expired subscription without touching other logins.
      await this.work.signal('recovery', { generation:link.generation });
      return;
    }
    const offline = !this.io.online();
    const exhausted = link.failures >= retryMs.length && !offline;
    const unavailable = ['notificationsDisabled','notFound','badOrigin','initializeRequired'].includes(error?.code);
    this.ignoreFocus = unavailable;
    const wait = retryMs[Math.min(link.failures,retryMs.length-1)] * (0.85 + Math.random()*0.3);
    const notBefore = Date.now() + Math.max(error?.retryAfter || 0, error?.code === 'slowDown' ? 60000 : 0);
    const due = unavailable || exhausted ? null : Math.max(notBefore, Date.now() + Math.round(wait));
    this.show(offline ? 'offline' : due ? 'waiting' : 'unavailable');
    if (due) this.arm(due);
    await this.io.save({generation:link.generation, due, notBefore,
      failures:Math.min(link.failures+1,retryMs.length), offline, unavailable});
  }

  resume(reason = 'worker') {
    if (!this.io.enabled() || (reason === 'focus' && this.ignoreFocus)) return;
    if (this.link) {
      // A wake event can arrive while a cold worker is loading its profile.
      // Keep the event so exhausted retries can restart on the first focus.
      if (!this.link.generation && this.link.reason === 'worker') this.link.reason = reason;
      // A suspended machine can resume with an apparently open, stale socket.
      if (!this.link.ready || Date.now() - this.link.last < silence) return;
      this.drop();
    }
    const link = this.link = {abort:new AbortController(), failures:0, reason};
    clearTimeout(this.timer);
    this.connect(link).catch(error => this.retry(link, error)).catch(this.io.failed);
  }

  async connect(link) {
    const [p, saved] = await Promise.all([this.cloud.io.load(), this.io.load()]);
    if (this.link !== link) return;
    if (!active(p) || p.origin !== this.io.origin || !this.io.enabled()) {
      this.drop();
      this.ignoreFocus = true;
      this.show('off');
      if (saved) await this.io.save(null);
      return;
    }
    link.generation = epoch(p);
    this.ignoreFocus = false;
    const reason = link.reason;
    if (saved?.generation === link.generation) {
      const restart = ['online','startup','manual','enabled'].includes(reason)
        || (saved.offline && this.io.online()) || (reason==='focus' && !saved.due && !saved.unavailable);
      if (!restart) link.failures = saved.failures;
      if (saved.notBefore > Date.now() || (!restart && (!saved.due || saved.due > Date.now()))) {
        this.drop();
        this.ignoreFocus = !!saved.unavailable;
        this.show(!this.io.online() ? 'offline' : saved.due ? 'waiting' : 'unavailable');
        if (saved.due) this.arm(saved.due);
        return;
      }
    }
    if (!this.io.online()) return this.retry(link);
    if (!await this.io.permitted()) {
      if (this.link === link) await this.stop('denied');
      return;
    }
    if (this.link !== link) return;
    this.show('connecting');
    const {ticket} = await this.cloud.io.request(p, 'socket-ticket', {}, null, link.abort.signal);
    if (this.link !== link) return;
    if (!/^[\w-]{43}$/.test(ticket || '')) throw new Error('invalid socket ticket');
    const socket = link.socket = this.io.open(this.io.origin.replace(/^https:/, 'wss:') + '/v1/socket');
    const lost = () => this.retry(link).catch(this.io.failed);
    this.timer = setTimeout(lost, 10000);
    socket.onopen = () => {
      if (link !== this.link) return;
      try { socket.send(ticket); } catch { lost(); }
    };
    socket.onclose = socket.onerror = lost;
    socket.onmessage = ({data}) => {
      if (link !== this.link) return;
      if (link.ready && Date.now() - link.last >= silence) {
        this.resume('wake');
        return;
      }
      if (data === '.' && link.ready) {
        // A real post-handshake frame proves the route still passes data.
        // A mere 'ready' followed by a silent proxy must keep its backoff.
        link.failures = 0;
        this.watch(link);
        return;
      }
      let msg;
      if (typeof data !== 'string' || data.length > 128) return lost();
      try { msg = JSON.parse(data); } catch { return lost(); }
      if (msg?.type !== (link.ready ? 'change' : 'ready') || !Number.isSafeInteger(msg.rev) || msg.rev < 1) return lost();
      this.watch(link);
      if (!link.ready) {
        link.ready = link.last;
        this.show('connected');
        this.io.save(null).catch(this.io.failed);
        this.io.ready(msg.rev,link.generation).catch(this.io.failed);
      } else if (msg.rev > link.rev) {
        link.failures = 0;
        this.work.signal('remote',{rev:msg.rev, generation:link.generation}).catch(this.io.failed);
      }
      link.rev = Math.max(link.rev || 0, msg.rev);
    };
  }

  watch(link) {
    link.last = Date.now();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.link !== link) return;
      // No inbound frame before Chrome's 30-second limit, or sleep/wake.
      // Retry promptly after sleep; back off when a proxy is silently failing.
      if (Date.now() - link.last > silence + 3000) {
        this.drop();
        this.resume('wake');
      } else this.retry(link).catch(this.io.failed);
    }, silence);
  }

  disconnected() {
    if (!this.link) return;
    if (this.link.generation) this.retry(this.link).catch(this.io.failed);
    else { this.drop(); this.resume(); }
  }
}
