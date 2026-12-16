import { apiOrigin } from './config.js';

const db = new Promise((resolve, reject) => {
  const request = indexedDB.open('spurgeons-sermons', 1);
  request.onupgradeneeded = () => {
    for (const name of ['profiles', 'downloads']) request.result.createObjectStore(name);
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

function empty() { return { entries: {}, pending: [] }; }
export async function profile(key) { return await get('profiles', key) || empty(); }

export function forgetProfile(key) {
  return access('profiles', 'readwrite', store => { store.delete(key); });
}

function change(key, edit) {
  return access('profiles', 'readwrite', (store, done) => {
    const request = store.get(key);
    request.onsuccess = () => {
      const data = request.result || empty();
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
      const data = account.result || empty();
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

export function applySync(email, sent, entries) {
  const versions = new Set(sent.map(entry => entry.version));
  return change(email, data => {
    data.pending = data.pending.filter(entry => !versions.has(entry.version));
    data.entries = Object.fromEntries(entries.map(entry => [entry.key, entry]));
    for (const entry of data.pending) data.entries[entry.key] = entry;
  });
}

export function url(path) { return `${apiOrigin}${path}`; }

export async function request(path, data) {
  const options = { credentials: 'include', signal: AbortSignal.timeout(12000) };
  if (data !== undefined) Object.assign(options, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const response = await fetch(url(path), options);
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || 'Could not reach the library'), { status: response.status });
  return result;
}

export async function content(path) {
  const options = { signal: AbortSignal.timeout(10000) };
  let response;
  try { response = await fetch(url(path), options); } catch (error) {
    if (!apiOrigin || !path.startsWith('/library/')) throw error;
  }
  if (apiOrigin && path.startsWith('/library/') && !response?.ok) response = await fetch(path, { signal: AbortSignal.timeout(3500) });
  if (!response.ok) throw Object.assign(new Error('This item is unavailable right now'), { status: response.status });
  return response.json();
}

export function download(id) { return get('downloads', id); }
export function saveDownload(id, patch) {
  return access('downloads', 'readwrite', (store, done) => {
    const request = store.get(id);
    request.onsuccess = () => {
      const value = { ...request.result, ...patch, id };
      store.put(value, id);
      done(value);
    };
  });
}
export function removeDownload(id) {
  return access('downloads', 'readwrite', store => { store.delete(id); });
}
export function listDownloads() {
  return access('downloads', 'readonly', (store, done) => {
    const request = store.getAllKeys();
    request.onsuccess = () => done(request.result);
  });
}
