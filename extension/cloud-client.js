import { Cloud, fail } from './engine/cloud.js';
import { executeChrome, normalizeChrome } from './chrome-adapter.js';

const text = new TextEncoder();
function encode(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 16384) s += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(s);
}
const decode = str => Uint8Array.from(atob(str), ch => ch.charCodeAt(0));

export const webCrypto = {
  generate: () => encode(crypto.getRandomValues(new Uint8Array(32))),
  async importKey(value) {
    if (!/^[a-zA-Z0-9+/]{43}=$/.test(value) || encode(decode(value)) !== value) fail('badKey');
    return crypto.subtle.importKey('raw', decode(value), 'AES-GCM', false, ['encrypt', 'decrypt']);
  },
  async encrypt({ key }, value, context) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: text.encode(context) },
      key, text.encode(JSON.stringify(value)));
    const result = new Uint8Array(12 + data.byteLength);
    result.set(iv); result.set(new Uint8Array(data), 12);
    return encode(result);
  },
  async decrypt({ key }, blob, context) {
    try {
      const data = decode(blob);
      const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(0, 12), additionalData: text.encode(context) },
        key, data.slice(12));
      return JSON.parse(new TextDecoder().decode(raw));
    } catch { fail('badKey'); }
  },
};

// IndexedDB can structured-clone a non-extractable CryptoKey. No sync storage.
function profileDB(value) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('bookmarksync-cloud', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('profiles');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('profiles', value === undefined ? 'readonly' : 'readwrite');
      const store = tx.objectStore('profiles');
      const request = value === undefined ? store.get('current') :
        value === null ? store.delete('current') : store.put(value, 'current');
      tx.oncomplete = () => { db.close(); resolve(request.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

export async function request({ origin, token }, path, data, known, cancel) {
  if (origin !== 'https://bookmarksync.vvanlab.com') fail('badOrigin');
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (known) headers['If-None-Match'] = '"' + known + '"';
  const response = await fetch(origin + '/v1/' + path, {
    method: data ? (path === 'snapshot' ? 'PUT' : 'POST') : 'GET', headers,
    body: data ? JSON.stringify(data) : undefined, credentials: 'omit', cache: 'no-store', redirect: 'error',
    referrerPolicy: 'no-referrer', signal: cancel ? AbortSignal.any([cancel, AbortSignal.timeout(12000)]) : AbortSignal.timeout(20000),
  });
  if (Number(response.headers.get('content-length')) > 8500000) fail('tooLarge');
  const result = await response.json();
  if (!response.ok) {
    const raw = response.headers.get('Retry-After');
    const retryAfter = /^\d+$/.test(raw || '') ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
    const code = result.error || 'httpError';
    throw Object.assign(new Error(code), { code, retryAfter: Number.isFinite(retryAfter) ? Math.max(0, retryAfter) : 0 });
  }
  return result;
}

export function browserCloud(bookmarks, storage, session) {
  return new Cloud({
    ...webCrypto, request, load: () => profileDB(), save: value => profileDB(value),
    loadPreview: async () => (await session?.get('cloudPreview'))?.cloudPreview,
    savePreview: preview => session?.set({ cloudPreview: preview }),
    async read() {
      const current = normalizeChrome((await bookmarks.getTree())[0]);
      const digest = await crypto.subtle.digest('SHA-256', text.encode(JSON.stringify(current.tree)));
      return { ...current, fingerprint: encode(new Uint8Array(digest)) };
    },
    async apply(ops, local) {
      // Retain a pre-write copy for manual recovery, including folder order.
      await storage.set({ cloudBackup: { tree: local.tree, at: Date.now() } });
      const result = await executeChrome(ops, bookmarks, local.rootIds);
      return { ...result, applied: result.done };
    },
  });
}
