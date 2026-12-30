// Entry point of the engine bundle that runs inside the macOS agent (JavaScriptCore).
// The agent provides one function:
//   __nativeCall(method: string, paramsJSON: string, resolve(json: string), reject(code, message))
// and calls BMS.handle(method, paramsJSON) -> Promise<json string>.

import { Coordinator, DEFAULT_SETTINGS } from './coordinator.js';
import { CloudWork } from './cloud-work.js';
import { Cloud } from './cloud.js';
import { newSafariUUID } from './util.js';
import { canonicalize } from './url.js';

if (typeof globalThis.structuredClone !== 'function') {
  globalThis.structuredClone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
}
if (!globalThis.crypto || typeof globalThis.crypto.randomUUID !== 'function') {
  globalThis.crypto = { ...(globalThis.crypto || {}), randomUUID: () => globalThis.__uuid() };
}

const native = (method, params) => new Promise((resolve, reject) => {
  globalThis.__nativeCall(method, JSON.stringify(params === undefined ? null : params),
    (json) => resolve(json ? JSON.parse(json) : null),
    (code, message) => reject(Object.assign(new Error(message || code), { code })));
});

function endpointFrom(d) {
  return {
    ...d,
    read: (prefs) => native('endpoint.read', { id: d.id, prefs }),
    apply: (ops, opts) => native('endpoint.apply', { id: d.id, ops, opts }),
  };
}

const coordinator = new Coordinator({
  store: {
    load: () => native('store.load'),
    save: (state, expectedRevision) => native('store.save', { state, expectedRevision }).then((r) => r.revision),
  },
  settings: {
    load: () => native('settings.load'),
    save: (settings) => native('settings.save', { settings }),
  },
  kv: {
    get: (key) => native('kv.get', { key }),
    set: (key, value) => native('kv.set', { key, value }),
  },
  endpoints: {
    list: async () => ((await native('endpoints.list')) || []).map(endpointFrom),
  },
});

// Cloud and local writes share the same exclusion flag and Safari executor.
// A second pairing against Safari keeps local sync independent of network availability.
const cloud = new Cloud({
  lock: coordinator, idGen: newSafariUUID, device: 'mac',
  load: () => native('cloud.load'),
  save: profile => native('cloud.save', { profile }),
  generate: () => native('cloud.generate'),
  importKey: key => native('cloud.importKey', { key }),
  encrypt: ({ key }, value, context) => native('cloud.encrypt', { key, value, context }),
  decrypt: ({ key }, blob, context) => native('cloud.decrypt', { key, blob, context }),
  request: ({ origin, token }, path, data, known) => native('cloud.request', { origin, token, path, data, known }),
  read: () => native('endpoint.read', { id: 'safari' }),
  apply: async (ops, local) => native('endpoint.apply', { id: 'safari', ops, cloudSource:true, opts: {
    expectedFingerprint: local.fingerprint,
    allowWhileSafariRunning: (await coordinator.settings()).safariWhileRunning !== false,
  } }),
});

const work = new CloudWork(cloud, {
  load: () => native('kv.get', { key:'cloudWork' }),
  save: value => native('kv.set', { key:'cloudWork', value }),
  arm: due => native('wake.arm', { due }),
});
const handlers = {
  cloud: p => p.action === 'check' ? work.signal('check').then(() => ({})) : cloud.handle(p),
  wake: p => {
    if (p.action === 'flush') return work.flush();
    if (p.action === 'reset') return work.reset();
    if (p.action === 'restore') return work.restore();
    return work.signal(p.action, p);
  },
  ping: async () => ({ pong: true }),
  clearHistory: async () => { await coordinator.deps.kv.set('history', []); return { ok: true }; },
  settings: () => coordinator.settings(),
  saveSettings: (p) => coordinator.saveSettings(p.patch || {}),
  defaults: async () => DEFAULT_SETTINGS,
  scan: () => coordinator.scan(),
  preview: (p) => coordinator.preview(p.scanId, p.choices),
  run: (p) => coordinator.run(p.scanId, p.choices || {}, { rescan: !!p.rescan }),
  autoRun: () => coordinator.autoRun(),
  history: async () => (await native('kv.get', { key: 'history' })) || [],
  pending: async () => (await native('kv.get', { key: 'pending' })) || null,
  lastRun: async () => (await native('kv.get', { key: 'lastRun' })) || null,
  isRunning: async () => ({ running: coordinator.running }),
  offlineEndpoints: () => coordinator.offlineEndpoints(),
  forgetEndpoint: (p) => coordinator.forgetEndpoint(p.id),
  canonicalize: async (p) => ({ href: canonicalize(p.url) }),
};

globalThis.BMS = {
  version: 2,
  async handle(method, paramsJSON) {
    const h = handlers[method];
    if (!h) throw Object.assign(new Error(`unknown engine method ${method}`), { code: 'unknownMethod' });
    const params = paramsJSON ? JSON.parse(paramsJSON) : {};
    const result = await h(params || {});
    return JSON.stringify(result === undefined ? null : result);
  },
};
