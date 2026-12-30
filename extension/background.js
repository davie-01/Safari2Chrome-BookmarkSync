// MV3 service worker. This browser profile is one sync endpoint: the BookmarkSync agent on
// the Mac runs the sync engine and calls us (RPC over native messaging) to read and write
// this profile's bookmarks. We also report bookmark changes and proxy the UI page's
// requests to the agent.

import { AgentClient } from './agent-client.js';
import { parseBookmarkHtml, restoreChromeOrder } from './backup-order.js';
import { normalizeChrome, executeChrome } from './chrome-adapter.js';

import { browserCloud } from './cloud-client.js';
import { CloudWork } from './engine/cloud-work.js';
import { BrowserChannel } from './browser-channel.js';

const cloud = browserCloud(chrome.bookmarks, chrome.storage.local, chrome.storage.session);
const platform = chrome.runtime.getPlatformInfo?.().then(info => info.os) || Promise.resolve('mac');
let useNative = false;
const agent = new AgentClient({ connectNative: name => {
  if (!useNative) throw Object.assign(new Error('Local sync disabled'), { code: 'disabled' });
  return chrome.runtime.connectNative(name);
} });
const local = {
  get: async (k) => (await chrome.storage.local.get(k))[k],
  set: async (k, v) => chrome.storage.local.set({ [k]: v }),
};

const modeReady = Promise.all([platform, local.get('localLink')]).then(([os, link]) => {
  useNative = os === 'mac' && link !== false;
});
const recoveryAlarm = 'cloud-pending';
let cloudTimer;
const changed = () => toUI({ event: 'cloud.changed' });
const work = new CloudWork(cloud, {
  load: () => local.get('cloudWork'),
  save: value => local.set('cloudWork', value),
  async arm(due) {
    clearTimeout(cloudTimer);
    if (due == null || useNative) return chrome.alarms.clear(recoveryAlarm);
    const wait = Math.max(0, due - Date.now());
    // Short debounce while awake, plus a single durable wake only if Chrome
    // terminates us before the work is acknowledged.
    if (wait < 30000) cloudTimer = setTimeout(flush, wait);
    const when = Math.max(Date.now() + 35000, due);
    const queued = await chrome.alarms.get(recoveryAlarm);
    if (!queued || Math.abs(queued.scheduledTime - when) > 10000)
      await chrome.alarms.create(recoveryAlarm, { when });
  },
});
const socketOrigin = 'https://bookmarksync.vvanlab.com';
const socketAlarm = 'cloud-reconnect';
const channel = new BrowserChannel(cloud, work, {
  origin:socketOrigin, changed, failed,
  enabled:() => !useNative && !!globalThis.indexedDB,
  online:() => navigator.onLine !== false,
  permitted:() => chrome.permissions.contains({ origins:[socketOrigin+'/*'] }),
  open:url => new WebSocket(url),
  load:async () => (await chrome.storage.session.get('socketRetry')).socketRetry,
  async save(state) {
    await chrome.storage.session.set({socketRetry:state});
    if (!state?.due) return chrome.alarms.clear(socketAlarm);
    await chrome.alarms.create(socketAlarm, {when:Math.max(Date.now()+35000, state.due)});
  },
  async ready(rev,generation) {
    // A failed offline edit must upload even if the server revision is unchanged.
    const job = await local.get('cloudWork');
    const source = job?.epoch === generation && job.attempt ? 'recovery' : 'remote';
    await work.signal(source,{rev,generation});
  },
});
function failed() {
  changed();
  chrome.action.setBadgeText({ text:'!' }).catch(()=>{});
}
async function flush() {
  await modeReady;
  if (useNative) return;
  try {
    const r = await work.flush();
    if (r && !r.skipped) {
      changed();
      await chrome.action.setBadgeText({ text:r.pending ? String(r.pending) : '' });
    }
  } catch (e) {
    if (['expired','subscriptionRequired'].includes(e.code)) await stopWork();
    failed();
  }
}
async function stopWork() {
  await Promise.all([channel.stop(), work.reset()]);
}
function signal(source, options) {
  return modeReady.then(()=>!useNative && work.signal(source, options)).catch(failed);
}
chrome.permissions?.onRemoved?.addListener(perms => {
  if (perms.origins?.includes(socketOrigin+'/*')) channel.stop('denied').catch(failed);
});
globalThis.addEventListener?.('offline',()=>channel.disconnected());
globalThis.addEventListener?.('online',()=>modeReady.then(()=>channel.resume('online')));
chrome.windows?.onFocusChanged?.addListener(id=>{
  if (id !== chrome.windows.WINDOW_ID_NONE)
    modeReady.then(()=>channel.resume('focus'));
});

async function cloudMessage(msg) {
  await modeReady;
  const mac = (await platform) === 'mac';
  if (msg.action === 'mode') return { mac, useNative };
  if (msg.action === 'localLink') {
    if (!mac || cloud.busy) throw new Error('busy');
    if (msg.enabled && (await cloud.handle({ action: 'status' })).enabled) throw new Error('disableCloud');
    await local.set('localLink', !!msg.enabled);
    useNative = !!msg.enabled;
    if (useNative) start();
    else {
      announced = null;
      agent.disconnect();
      await reconnect.reset();
    }
    await stopWork();
    return { mac, useNative };
  }
  if (useNative) return engine('cloud', msg, 120000);
  if (msg.action === 'check') {
    channel.resume('manual');
    await work.signal('check');
    return {};
  }
  let result;
  try {
    result = await cloud.handle(msg);
  } catch (e) {
    if (['scan', 'run', 'refreshAccess'].includes(msg.action)) {
      toUI({ event: 'cloud.changed' });
      if (e.code === 'expired' || e.code === 'subscriptionRequired') await stopWork();
    }
    if (msg.action === 'run' || msg.action === 'scan') await work.signal('release');
    throw e;
  }
  if (msg.action === 'logout') {
    await chrome.storage.local.remove('cloudBackup');
    await chrome.permissions.remove({ origins: ['https://bookmarksync.vvanlab.com/*'] }).catch(() => {});
  }
  if (msg.action === 'logout' || msg.action === 'enable' || msg.action === 'run') {
    await chrome.action.setBadgeText({ text: result.pending && result.enabled ? String(result.pending) : '' });
  }
  if (['enable','logout','connect','refreshAccess'].includes(msg.action) && !result.enabled)
    await stopWork();
  else if (msg.action === 'enable' && result.ready) await work.signal('recovery');
  else if (['cancel','run','scan'].includes(msg.action)) await work.signal('release');
  if (result?.enabled && result.ready) {
    if (['enable','run','refreshAccess'].includes(msg.action)) channel.resume('enabled');
    else if (msg.action === 'status' && channel.state === 'off') channel.resume();
    result.channel = channel.state;
  }
  if (['enable', 'logout', 'connect', 'run', 'refreshAccess'].includes(msg.action)) toUI({ event: 'cloud.changed' });
  return result;
}

// ---- identity ------------------------------------------------------------------

async function endpointId() {
  let id = await local.get('endpointId');
  if (!id) {
    id = `cr-${crypto.randomUUID()}`;
    await local.set('endpointId', id);
  }
  return id;
}

function browserFromUA() {
  const brands = (navigator.userAgentData?.brands || []).map((b) => b.brand);
  const ua = navigator.userAgent || '';
  if (brands.includes('Microsoft Edge') || /Edg\//.test(ua)) return 'edge';
  if (brands.includes('Brave')) return 'brave';
  if (brands.includes('Opera') || /OPR\//.test(ua)) return 'opera';
  if (/Vivaldi/.test(ua)) return 'vivaldi';
  if (brands.includes('Google Chrome')) return 'chrome';
  return 'chromium';
}

let announced = null;
async function announce() {
  if (!useNative) return;
  try {
    const r = await agent.request('endpoint.hello', {
      endpoint: { id: await endpointId(), browser: browserFromUA(), ua: navigator.userAgent, extVersion: chrome.runtime.getManifest().version },
    }, { timeoutMs: 15000 });
    const reconnected = !announced;
    announced = r.endpoint;
    if (reconnected) toUI({ event: 'agent.connected' });
    reconnect.reset();
    await local.set('endpoint', r.endpoint);
  } catch (e) {
    announced = null;
    console.warn('endpoint.hello failed', e);
    // The host is up but the agent is not: the host says "agent.available" when it is back.
    // Anything else (the host itself gone, a timeout) needs us to try again.
    if (!(agent.connected && e.code === 'agentUnavailable')) reconnect.schedule();
  }
}
agent.onConnect(() => { announce(); });

// ---- executor (RPC from the agent) ---------------------------------------------------

let suppressUntil = 0; // ignore bookmark events caused by our own writes

function fingerprint(str) {
  // FNV-1a 64-bit over the JSON of the normalized tree
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ c, 2246822519) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}:${str.length}`;
}

agent.onRpc(async (method, params) => {
  if (!useNative) throw new Error('disabled');
  const store = params?.chromeStore || params?.prefs?.chromeStore || 'auto';
  switch (method) {
    case 'read': {
      const n = normalizeChrome((await chrome.bookmarks.getTree())[0], store);
      return { tree: n.tree, fingerprint: fingerprint(JSON.stringify(n.tree)), store: n.store };
    }
    case 'apply': {
      const { rootIds } = normalizeChrome((await chrome.bookmarks.getTree())[0], store);
      suppressUntil = Number.POSITIVE_INFINITY;
      try {
        const r = await executeChrome(params.ops || [], chrome.bookmarks, rootIds);
        return { applied: r.done, done: r.done, created: r.created, error: r.error || null };
      } finally {
        suppressUntil = Date.now() + 1500;
      }
    }
    case 'ping':
      return { pong: true };
    case 'restoreOrder': {
      // The App has no bookmarks API of its own; it asks us to reorder from an HTML export.
      const backup = parseBookmarkHtml(params.html || '');
      if (!backup.bar && !backup.other) throw Object.assign(new Error('没有在文件里找到书签栏或其他书签'), { code: 'badBackup' });
      const { rootIds } = normalizeChrome((await chrome.bookmarks.getTree())[0], store);
      if (params.dryRun) return restoreChromeOrder(chrome.bookmarks, rootIds, backup, { dryRun: true });
      suppressUntil = Number.POSITIVE_INFINITY;
      try { return await restoreChromeOrder(chrome.bookmarks, rootIds, backup); }
      finally { suppressUntil = Date.now() + 1500; reportChange('restoreOrder'); }
    }
    default:
      throw Object.assign(new Error(`unknown rpc ${method}`), { code: 'unknownRpc' });
  }
});

// ---- change reporting ---------------------------------------------------------------

let changeTimer = null;
let importing = false;
let recordingLocal;
chrome.bookmarks.onImportBegan?.addListener(()=>{ importing = true; });
async function reportChange(kind) {
  await modeReady;
  if (kind === 'import') importing = false;
  if (importing) return;
  if (!useNative) {
    // A large paste can fire thousands of callbacks before the first IDB read
    // finishes. The pending signal will inspect the *full* tree after debounce.
    if (!recordingLocal) {
      if (channel.state === 'unavailable' || channel.state === 'off') channel.resume('focus');
      recordingLocal = signal('local').finally(() => { recordingLocal = null; });
    }
    return recordingLocal;
  }
  if (Date.now() < suppressUntil) return;
  clearTimeout(changeTimer);
  changeTimer = setTimeout(() => agent.event('bookmarks.changed', { kind }), 300);
  toUI({ event: 'changed', reason: kind });
}
for (const ev of ['onCreated', 'onRemoved', 'onChanged', 'onMoved', 'onChildrenReordered']) {
  chrome.bookmarks[ev].addListener(() => reportChange(ev));
}
chrome.bookmarks.onImportEnded?.addListener(() => reportChange('import'));

// ---- UI messaging -----------------------------------------------------------------

const engine = (method, params = {}, timeoutMs = 60000) => agent.request(`engine.${method}`, { params }, { timeoutMs });

const handlers = {
  cloud: cloudMessage,
  status: async () => {
    await modeReady;
    if (!useNative) return { standalone: true };
    const out = { endpointId: await endpointId(), endpoint: announced || (await local.get('endpoint')) || null };
    try { out.agent = await agent.request('hello', {}, { timeoutMs: 8000 }); } catch (e) { out.agentError = { code: e.code || 'error', message: e.message }; }
    if (out.agent) {
      try { out.settings = await engine('settings'); } catch { out.settings = {}; }
      try { out.pending = await engine('pending'); } catch { /* ignore */ }
      if (!announced) announce();
    }
    return out;
  },
  scan: () => engine('scan', {}, 120000),
  preview: (m) => engine('preview', { scanId: m.scanId, choices: m.choices }, 120000),
  run: async (m) => { const r = await engine('run', { scanId: m.scanId, choices: m.choices, rescan: m.rescan }, 600000); refreshBadge(); return r; },
  settings: () => engine('settings'),
  saveSettings: (m) => engine('saveSettings', { patch: m.patch }),
  history: () => engine('history'),
  resetState: () => agent.request('state.reset'),
  reveal: (m) => agent.request('reveal', { what: m.what }),
  backups: () => agent.request('backups.list'),
  storage: () => agent.request('storage.stats'),
  clean: (m) => agent.request('storage.clean', { what: m.what, dryRun: m.dryRun }),
  clearHistory: () => engine('clearHistory'),
  restoreOrder: async (m) => {
    const backup = parseBookmarkHtml(m.html);
    if (!backup.bar && !backup.other) throw Object.assign(new Error('没有在文件里找到书签栏或其他书签'), { code: 'badBackup' });
    let store = 'auto';
    try { store = (await engine('settings'))?.endpoints?.[await endpointId()]?.chromeStore || 'auto'; } catch { /* default */ }
    const { rootIds } = normalizeChrome((await chrome.bookmarks.getTree())[0], store);
    if (m.dryRun) return restoreChromeOrder(chrome.bookmarks, rootIds, backup, { dryRun: true });
    suppressUntil = Number.POSITIVE_INFINITY; // not an edit to sync mid-way; report once at the end
    try { return await restoreChromeOrder(chrome.bookmarks, rootIds, backup); }
    finally { suppressUntil = Date.now() + 1500; reportChange('restoreOrder'); }
  },
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!Object.hasOwn(handlers, msg?.type)) return false;
  const h = handlers[msg.type];
  if (!h) return false;
  Promise.resolve()
    .then(async () => {
      await modeReady;
      if (!useNative && !['cloud', 'status', 'settings'].includes(msg.type)) throw new Error('disabled');
      if (!useNative && msg.type === 'settings') return {};
      return h(msg);
    })
    .then((result) => sendResponse({ ok: true, result }))
    .catch((e) => sendResponse({ ok: false, error: { code: e.code || 'error', message: e.message } }));
  return true;
});

function toUI(ev) {
  chrome.runtime.sendMessage({ type: 'event', ...ev }).catch(() => {});
}

agent.onEvent((ev) => {
  if (ev.event === 'agent.disconnected') {
    announced = null;
    toUI(ev);
    // only when the host itself is gone; otherwise it reconnects and reports "agent.available"
    if (!agent.connected) reconnect.schedule();
    return;
  }
  if (ev.event === 'agent.available') { announce(); return; }
  if (ev.event === 'pending') refreshBadge(ev.pending);
  if (ev.event === 'autoRun') refreshBadge();
  toUI(ev);
});

chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL('ui/index.html');
  const tabs = await chrome.tabs.query({ url });
  if (tabs.length) {
    await chrome.tabs.update(tabs[0].id, { active: true });
    await chrome.windows.update(tabs[0].windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
});

// ---- keep the endpoint online ------------------------------------------------------

// Nothing runs on a schedule while the endpoint is online: the native port keeps this
// worker alive, and the host reconnects to the agent by itself. Only when the host cannot be
// reached (not installed, broken manifest) do we try again, once per failure with a growing
// wait: short waits on a timer while the worker is alive, longer ones as a one-shot alarm
// that wakes a stopped worker. Failures are counted in session storage, which outlives the
// worker. After the last step only events reconnect (browser start, a bookmark edit, the UI).
const reconnect = {
  steps: [3, 10, 30, 60, 300, 300, 300, 300], // seconds
  alarm: 'reconnect',
  timer: null,
  busy: false,
  async schedule() {
    if (!useNative || this.timer || this.busy) return;
    this.busy = true;
    try {
      if (await chrome.alarms.get(this.alarm)) return;
      const n = (await chrome.storage.session.get('reconnectFailures')).reconnectFailures || 0;
      if (n >= this.steps.length) { console.warn('native host unreachable; waiting for the next event'); return; }
      await chrome.storage.session.set({ reconnectFailures: n + 1 });
      const s = this.steps[n] * (0.8 + Math.random() * 0.4); // profiles do not retry in lockstep
      if (s < 30) this.timer = setTimeout(() => { this.timer = null; ensureOnline(); }, s * 1000);
      else await chrome.alarms.create(this.alarm, { delayInMinutes: s / 60 });
    } catch (e) {
      console.warn('cannot schedule reconnect', e);
    } finally {
      this.busy = false;
    }
  },
  async reset() {
    clearTimeout(this.timer);
    this.timer = null;
    try {
      await chrome.alarms.clear(this.alarm);
      await chrome.storage.session.set({ reconnectFailures: 0 });
    } catch { /* nothing to undo */ }
  },
};

async function ensureOnline() {
  if (!useNative) return;
  if (agent.connected && announced) return;
  if (agent.connected) { await announce(); return; }
  try { agent.connect(); } catch { reconnect.schedule(); } // a new port announces itself (onConnect)
}

chrome.alarms.onAlarm.addListener(async (a) => {
  await modeReady;
  if (a.name === recoveryAlarm && !useNative) await flush();
  if (a.name === socketAlarm && !useNative) channel.resume('alarm');
  if (a.name === reconnect.alarm) await ensureOnline();
});
chrome.alarms.clear('keepalive'); // the periodic alarm of earlier versions

async function refreshBadge(pending) {
  let p = pending;
  if (p === undefined) { try { p = await engine('pending'); } catch { return; } }
  const n = (p?.items || 0);
  await chrome.action.setBadgeBackgroundColor({ color: p?.conflicts || p?.heldDeletes || p?.heldOrders ? '#d97706' : '#2563eb' });
  await chrome.action.setBadgeText({ text: n ? String(Math.min(n, 999)) : '' });
}

async function start(recover = false) {
  await modeReady;
  await chrome.alarms.clear('encrypted-cloud'); // remove the 1.2.0 periodic alarm, even on upgrade
  if (!useNative) {
    if (recover) {
      await work.signal('recovery');
    } else await work.restore();
    channel.resume(recover ? 'startup' : 'worker');
    return;
  }
  try { agent.connect(); } catch (e) { console.warn(e); }
  refreshBadge();
}
chrome.runtime.onStartup.addListener(()=>start(true).catch(failed));
chrome.runtime.onInstalled.addListener(()=>{
  chrome.storage.local.remove?.('cloudPush').catch(failed);
  start(true).catch(failed);
});
start().catch(failed);
