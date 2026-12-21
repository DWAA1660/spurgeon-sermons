// Local-first storage. Every change is written to IndexedDB at once and sent to the account
// server in the background; the server merges changes from all of a reader's devices.
import { apiOrigin } from './config.js';

const native = Boolean(window.Capacitor?.isNativePlatform?.());
const db = new Promise((resolve, reject) => {
  const request = indexedDB.open('spurgeons-sermons', 1);
  request.onupgradeneeded = () => {
    for (const name of ['profiles', 'downloads']) if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name);
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function access(name, mode, run) {
  const connection = await db;
  return new Promise((resolve, reject) => {
    const transaction = connection.transaction(name, mode);
    let value;
    transaction.oncomplete = () => resolve(value);
    transaction.onabort = transaction.onerror = () => reject(transaction.error);
    run(transaction.objectStore(name), result => { value = result; });
  });
}

function get(name, key) {
  return access(name, 'readonly', (store, done) => {
    const request = store.get(key);
    request.onsuccess = () => done(request.result);
  });
}

const empty = () => ({ entries: {}, pending: [], cursor: 0 });
export async function profile(key) { return { ...empty(), ...(await get('profiles', key) || {}) }; }
export function forgetProfile(key) { return access('profiles', 'readwrite', store => { store.delete(key); }); }

function change(key, edit) {
  return access('profiles', 'readwrite', (store, done) => {
    const request = store.get(key);
    request.onsuccess = () => {
      const data = { ...empty(), ...(request.result || {}) };
      edit(data);
      store.put(data, key);
      done(data);
    };
  });
}

export function saveActivity(profileKey, key, value, base) {
  return change(profileKey, data => {
    const previous = data.entries[key];
    const op = { key, value, version: crypto.randomUUID(), changed: Date.now(), base: base ?? previous?.version };
    data.entries[key] = op;
    if (profileKey !== 'guest') {
      if (!key.includes('/note/')) data.pending = data.pending.filter(item => item.key !== key);
      data.pending.push(op);
    }
  });
}

export async function mergeGuest(email) {
  await access('profiles', 'readwrite', store => {
    const guest = store.get('guest');
    const account = store.get(email);
    account.onsuccess = () => {
      if (!guest.result) return;
      const data = { ...empty(), ...(account.result || {}) };
      for (const entry of Object.values(guest.result.entries)) {
        if (data.pending.some(item => item.version === entry.version)) continue;
        if ((data.entries[entry.key]?.changed ?? 0) <= entry.changed) data.entries[entry.key] = entry;
        data.pending.push(entry);
      }
      store.put(data, email);
      store.delete('guest');
    };
  });
}

// Applies a server reply. A full reply replaces the local copy; an incremental one is merged.
export function applySync(email, sent, reply) {
  const versions = new Set(sent.map(entry => entry.version));
  return change(email, data => {
    data.pending = data.pending.filter(entry => !versions.has(entry.version));
    const entries = reply.full ? {} : data.entries;
    for (const entry of reply.entries) entries[entry.key] = entry;
    for (const entry of data.pending) entries[entry.key] = entry;
    data.entries = entries;
    data.cursor = reply.cursor || 0;
  });
}

export const token = {
  get: () => localStorage.getItem('spurgeon-token'),
  set: value => value ? localStorage.setItem('spurgeon-token', value) : localStorage.removeItem('spurgeon-token'),
};

export function url(path) { return `${apiOrigin}${path}`; }

export async function request(path, data, timeout = 15000) {
  const headers = {};
  const options = { credentials: 'include', signal: AbortSignal.timeout(timeout), headers };
  const bearer = token.get();
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (data !== undefined) {
    Object.assign(options, { method: 'POST', body: JSON.stringify(native ? { ...data, client: 'native' } : data) });
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetch(url(path), options);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(result.error || 'Could not reach the library'), { status: response.status });
  return result;
}

// Library content. The app bundles a catalog snapshot, so fall back to it when offline.
export async function content(path, timeout = 12000) {
  let response;
  try { response = await fetch(url(path), { signal: AbortSignal.timeout(timeout) }); } catch (error) {
    if (!apiOrigin) throw error;
  }
  if (apiOrigin && !response?.ok && path.startsWith('/library/')) response = await fetch(path, { signal: AbortSignal.timeout(4000) }).catch(() => null);
  if (!response?.ok) throw Object.assign(new Error('This item is unavailable right now'), { status: response?.status });
  return response.json();
}

export function download(id) { return get('downloads', id); }
export function saveDownload(id, patch) {
  return access('downloads', 'readwrite', (store, done) => {
    const request = store.get(id);
    request.onsuccess = () => {
      const value = { ...request.result, ...patch, id, savedAt: request.result?.savedAt || Date.now() };
      store.put(value, id);
      done(value);
    };
  });
}
export function removeDownload(id) { return access('downloads', 'readwrite', store => { store.delete(id); }); }
export function listDownloads() {
  return access('downloads', 'readonly', (store, done) => {
    const out = [];
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return done(out);
      const value = cursor.value || {};
      if (!String(cursor.key).startsWith('spurgeon-')) out.push({ id: cursor.key, audio: Boolean(value.audio), bytes: value.audio?.size || 0, text: Boolean(value.text), savedAt: value.savedAt || 0 });
      cursor.continue();
    };
  });
}
