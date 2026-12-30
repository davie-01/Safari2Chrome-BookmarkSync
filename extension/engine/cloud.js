// A cloud snapshot is side s, the connected device is side c. Only the snapshot
// crosses the network. Native IDs, pairing state and prior values stay on the device.
import { computeDiff } from './diff.js';
import { buildPlan } from './plan.js';
import { commitSync } from './commit.js';
import { emptyHub, newHubId, applyHubOps } from './hub.js';
import { ROOTS } from './util.js';

export const fail = code => { throw Object.assign(new Error(code), { code }); };
export const aad = (name, rev) => 'BookmarkSync/v1/' + name + '/' + rev;

function validate(tree) {
  const seen = new Set();
  function visit(node, depth, root) {
    if (!node || depth > 96 || seen.size >= 100000 || typeof node.title !== 'string' ||
        typeof node.id !== 'string' || seen.has(node.id) ||
        (root ? node.id !== root : !/^h[a-f0-9]{32}$/.test(node.id))) fail('badSnapshot');
    seen.add(node.id);
    if (node.kind === 'folder' && Array.isArray(node.children)) {
      for (const child of node.children) visit(child, depth + 1);
    } else if (root || node.kind !== 'bookmark' || typeof node.url !== 'string' || node.children) fail('badSnapshot');
  }
  for (const root of ROOTS) visit(tree?.roots?.[root], 0, root);
  return tree;
}

export class Cloud {
  constructor(io) { this.io = io; this.preview = null; this.busy = false; }

  // MV3 may stop the worker while a person is reviewing a preview.
  async remember(preview) {
    this.preview = preview;
    await this.io.savePreview?.(preview);
  }

  async open(profile, snapshot) {
    if (!Number.isSafeInteger(snapshot.rev) || snapshot.rev < (profile.rev || 1)) fail('rollback');
    const data = await this.io.decrypt(profile, snapshot.blob, aad(profile.name, snapshot.rev));
    if (data.version !== 1) fail('badSnapshot');
    return validate(data.tree);
  }

  async seal(profile, tree, rev) {
    const blob = await this.io.encrypt(profile, { version: 1, tree: validate(tree) }, aad(profile.name, rev));
    if (blob.length > 8388608) fail('tooLarge');
    return blob;
  }

  async connect(p, old) {
    const name = p.name.trim().toLowerCase();
    const origin = p.origin.trim().replace(/\/$/, '');
    if (!/^https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/i.test(origin)) fail('badOrigin');
    if (!/^[a-z0-9][a-z0-9_.-]{2,63}$/.test(name) || typeof p.password !== 'string' ||
        p.password.length < 12 || p.password.length > 256) fail('badCredentials');
    if (old && (name !== old.name || origin !== old.origin)) fail('logoutFirst');
    const key = p.key?.trim() ? await this.io.importKey(p.key.trim()) : null;
    const profile = { origin, name, key, enabled: false, generation:crypto.randomUUID() };
    const auth = { name, password: p.password, protocol: 2, device: this.io.device || 'chrome' };
    if (p.register) {
      auth.blob = await this.seal(profile, emptyHub().tree, 1);
      auth.code = p.code;
    }
    const { token, id, expires, access } = await this.io.request(profile, p.register ? 'register' : 'login', auth);
    if (!/^[\w-]{43}$/.test(token) || !/^[\w-]{43}$/.test(id)) fail('badResponse');
    Object.assign(profile, { token, id, expires, access });
    try {
      if (access?.active === false) fail('subscriptionRequired');
      if (access?.initialized === false) {
        if (!p.initialize || !key) fail('initializeRequired');
        // Only encrypted empty roots leave this device. A competing initializer wins once.
        const blob = await this.seal(profile, emptyHub().tree, 1);
        await this.io.request(profile, 'initialize', { blob });
      } else if (p.initialize) fail('alreadyInitialized');
      if (!key) fail('keyRequired');
      if (old?.id === id) Object.assign(profile, { pair: old.pair, rev: old.rev, store: old.store });
      const snapshot = await this.io.request(profile, 'snapshot');
      await this.open(profile, snapshot);
      profile.rev = snapshot.rev;
      if (snapshot.access) profile.access = snapshot.access;
      await this.io.save(profile);
    } catch (e) {
      await this.io.request(profile, 'logout', {}).catch(() => {});
      throw e;
    }
    if (old && old.token !== token) await this.io.request(old, 'logout', {}).catch(() => {});
    await this.remember(null);
  }

  status(p) {
    if (!p) return { linked: false };
    const { name, origin, enabled, rev, last, pending, error, expires } = p;
    return { linked: true, name, origin, enabled, rev, last, pending, error, expires, access: p.access, ready: !!p.pair };
  }

  async handle(p) {
    const { action } = p;
    if (action === 'status') return this.status(await this.io.load());
    if (this.busy || this.io.lock?.running) fail('busy');
    this.busy = true;
    if (this.io.lock) this.io.lock.running = true;
    try {
      const profile = await this.io.load();
      if (action === 'generate') return { key: await this.io.generate() };
      if (action === 'connect') {
        await this.connect(p, profile);
        return this.status(await this.io.load());
      }
      if (!profile) {
        if (action === 'tick') return;
        fail('loginRequired');
      }
      if (action === 'logout') {
        let revoked = true;
        try { await this.io.request(profile, 'logout', {}); } catch { revoked = false; }
        await this.io.save(null);
        await this.remember(null);
        return { linked: false, revoked };
      }
      if (action === 'refreshAccess' || (action === 'enable' && p.enabled && profile.access?.active === false)) {
        try { profile.access = await this.io.request(profile, 'account'); }
        catch (e) {
          if (e.code === 'expired') { profile.enabled = false; profile.error = 'expired'; await this.io.save(profile); }
          throw e;
        }
        if (!profile.access.active) { profile.enabled = false; profile.error = 'subscriptionRequired'; }
        else if (profile.error === 'subscriptionRequired') profile.error = null;
        await this.io.save(profile);
        if (action === 'refreshAccess') return this.status(profile);
        if (!profile.access.active) fail('subscriptionRequired');
      }
      if (action === 'enable') {
        await this.remember(null);
        profile.enabled = p.enabled === true;
        await this.io.save(profile);
        return this.status(profile);
      }
      if (action === 'cancel') {
        if ((this.preview || await this.io.loadPreview?.())?.scanId === p.scanId) await this.remember(null);
        return this.status(profile);
      }
      this.preview ||= await this.io.loadPreview?.();
      if (action === 'tick' && p.generation && p.generation !== (profile.generation || profile.id)) return { skipped:true };
      if (action === 'tick' && (!profile.enabled || !profile.pair || this.preview?.until > Date.now())) return;
      if (!profile.enabled) fail('disabled');
      if (!['scan', 'run', 'tick'].includes(action)) fail('badRequest');
      try {
        return await this.sync(profile, p);
      } catch (e) {
        profile.error = typeof e.code === 'string' ? e.code : 'syncFailed';
        if (profile.error === 'expired' || profile.error === 'subscriptionRequired') profile.enabled = false;
        if (profile.error === 'subscriptionRequired' && profile.access) profile.access.active = false;
        await this.io.save(profile);
        throw e;
      }
    } finally {
      this.busy = false;
      if (this.io.lock) this.io.lock.running = false;
    }
  }

  async sync(profile, { action, scanId, choices = {}, localOnly = false }) {
    const local = await this.io.read();
    if (profile.store && profile.store !== local.store) fail('storeChanged');
    const known = action === 'tick' && profile.fingerprint === local.fingerprint && !profile.error ? profile.rev : null;
    if (known && localOnly) return { ...this.status(profile), skipped:true };
    const snapshot = await this.io.request(profile, 'snapshot', null, known);
    const accessChanged = snapshot.access && JSON.stringify(snapshot.access) !== JSON.stringify(profile.access);
    if (snapshot.access) profile.access = snapshot.access;
    if (known && snapshot.unchanged && snapshot.rev === known) {
      if (accessChanged) await this.io.save(profile);
      return this.status(profile);
    }
    const remote = await this.open(profile, snapshot);
    const diff = computeDiff(profile.pair || {}, remote, local.tree, { direction: 'both', orderMaster: 's' });
    if (action === 'scan') {
      await this.remember({ scanId: crypto.randomUUID(), until: Date.now() + 300000,
        rev: snapshot.rev, fingerprint: local.fingerprint, id: profile.id });
      return { scanId: this.preview.scanId, rev: snapshot.rev, items: diff.items, warnings: diff.warnings, stats: diff.stats };
    }
    if (action === 'run') {
      const prev = this.preview;
      await this.remember(null);
      if (!prev || prev.id !== profile.id || prev.scanId !== scanId || prev.until < Date.now() ||
          prev.rev !== snapshot.rev || prev.fingerprint !== local.fingerprint) fail('stale');
    } else {
      choices = {};
      if (diff.warnings.length) fail('massMissing');
    }
    for (const item of diff.items) {
      if (item.suspicious || (item.type === 'order' && item.changedBy === 'both')) choices[item.id] ??= 'ignore';
    }
    const plan = buildPlan(diff, choices, { idGen: { s: newHubId, c: this.io.idGen || null } });
    if (action === 'tick' && [...plan.ops.s, ...plan.ops.c].some(op => op.op === 'remove')) fail('unsafePlan');
    if (plan.failedItems.length) fail('unsafePlan');
    const verify = async () => {
      if ((await this.io.read()).fingerprint !== local.fingerprint) fail('stale');
    };
    await verify();
    let rev = snapshot.rev;
    if (plan.ops.s.length) {
      applyHubOps({ tree: remote, meta: {} }, plan.ops.s);
      const blob = await this.seal(profile, remote, rev + 1);
      const saved = await this.io.request(profile, 'snapshot', { rev, blob });
      if (saved.rev !== rev + 1) fail('badResponse');
      if (saved.access) profile.access = saved.access;
      rev++;
      await verify();
    }
    let result = {};
    if (plan.ops.c.length) {
      result = await this.io.apply(plan.ops.c, local);
      if (result.error || result.deferred || result.applied !== plan.ops.c.length) fail('writeFailed');
    }
    const after = await this.io.read();
    const pair = commitSync({ state: profile.pair || {}, diff, plan, results: {
      s: { applied: true }, c: result,
    }, sTree: remote, cTree: after.tree });
    const pending = computeDiff(pair, remote, after.tree).items.length;
    Object.assign(profile, { pair, store: local.store, fingerprint: after.fingerprint, rev, last: Date.now(), pending, error: null });
    await this.io.save(profile);
    return { ...this.status(profile), sent: plan.ops.s.length, received: plan.ops.c.length };
  }
}
