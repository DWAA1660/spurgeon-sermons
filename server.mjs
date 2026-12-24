import { createServer } from 'node:http';
import { createReadStream, mkdirSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createLibrarySearch } from './library-search.mjs';
import { volumeEpub } from './epub.mjs';
import { correctCatalog } from './text-clean.mjs';
import { createNarrationQueue } from './narration-queue.mjs';
import { createTranslationQueue } from './translation-queue.mjs';
import { languageByCode } from './languages.mjs';
import { createPodcast } from './podcast.mjs';
import { startGemma } from './gemma.mjs';

const root = fileURLToPath(new URL('./public/', import.meta.url));
try { process.loadEnvFile(fileURLToPath(new URL('./.env', import.meta.url))); } catch {}
const defaults = fileURLToPath(new URL('./data/', import.meta.url));
const data = resolve(process.env.SPURGEON_DATA_DIR || defaults);
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 4175);
const origin = process.env.SPURGEON_ORIGIN;
const trustProxy = process.env.SPURGEON_TRUST_PROXY === '1';
const secure = origin?.startsWith('https://');
const nativeOrigins = new Set(['capacitor://localhost', 'https://localhost', 'http://localhost']);
const cookieName = secure ? '__Host-spurgeon' : 'spurgeon';
const ttl = 60 * 24 * 60 * 60;
const derive = promisify(scrypt);
const hash = (value) => createHash('sha256').update(value).digest('hex');
mkdirSync(data, { recursive: true });
// The review script, or an old process that is still closing, may hold the file for a moment.
const db = new DatabaseSync(join(data, 'account.sqlite'), { timeout: 5000 });
const searches = new Map();
// Each language has its own index, opened the first time someone searches in it.
function searchIn(language) {
  if (!searches.has(language)) searches.set(language, createLibrarySearch(data, root, language));
  return searches.get(language);
}
db.exec(`PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS account (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, password TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS session (token TEXT PRIMARY KEY, account INTEGER NOT NULL REFERENCES account(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS activity (account INTEGER NOT NULL REFERENCES account(id) ON DELETE CASCADE, key TEXT NOT NULL, version TEXT NOT NULL, changed INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(account,key));
  CREATE TABLE IF NOT EXISTS applied (account INTEGER NOT NULL REFERENCES account(id) ON DELETE CASCADE, version TEXT NOT NULL, PRIMARY KEY(account,version));`);
// `updated` is server time, used for incremental sync. Older rows default to 0 and arrive on a full sync.
try { db.exec('ALTER TABLE activity ADD COLUMN updated INTEGER NOT NULL DEFAULT 0'); } catch {}
try { db.exec('ALTER TABLE account ADD COLUMN created INTEGER NOT NULL DEFAULT 0'); } catch {}
db.exec('CREATE INDEX IF NOT EXISTS activity_updated ON activity(account, updated)');

const findAccount = db.prepare('SELECT * FROM account WHERE email = ?');
const findAccountById = db.prepare('SELECT * FROM account WHERE id = ?');
const findSession = db.prepare('SELECT account.id, account.email FROM session JOIN account ON account.id = session.account WHERE token = ? AND expires > ?');
const getActivity = db.prepare('SELECT version, changed, value FROM activity WHERE account = ? AND key = ?');
const setActivity = db.prepare('INSERT INTO activity (account, key, version, changed, value, updated) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(account,key) DO UPDATE SET version=excluded.version,changed=excluded.changed,value=excluded.value,updated=excluded.updated');
const applyOnce = db.prepare('INSERT OR IGNORE INTO applied VALUES (?, ?)');
const listActivity = db.prepare('SELECT key, version, changed, value FROM activity WHERE account = ? AND updated > ?');
const slugPattern = /^[a-z0-9-]{1,180}$/;
const keyPattern = /^[a-z0-9-]{1,180}\/(read|listen|readDone|listenDone|favorite|queue|settings|days|note\/[a-z0-9-]{1,80})$/;
const uuidPattern = /^[a-f0-9-]{36}$/;
const attempts = new Map();
const narration = createNarrationQueue({
  db, root, data, json, body,
  reference: resolve(process.env.SPURGEON_NARRATION_REFERENCE ||
    fileURLToPath(new URL('./.work/narration/narrator-reference.wav', import.meta.url))),
  origin: (process.env.SPURGEON_NARRATION_ORIGIN || origin || `http://127.0.0.1:${port}`).replace(/\/$/, ''),
});
const translation = createTranslationQueue({
  db, root, data, json, body, grants: narration,
  origin: (process.env.SPURGEON_NARRATION_ORIGIN || origin || `http://127.0.0.1:${port}`).replace(/\/$/, ''),
});
translation.adopt().catch(error => console.error('Could not list stored translations', error))
  .then(() => translation.inspect()).then(found => found && console.log(`${found} published translations have paragraphs to repair`))
  .catch(error => console.error('Could not check the published translations', error));

function json(response, status, payload, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  response.end(JSON.stringify(payload));
}

async function body(request, limit = 768000) {
  if (!request.headers['content-type']?.startsWith('application/json')) throw Object.assign(new Error('Expected JSON'), { status: 415 });
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) throw Object.assign(new Error('Request is too large'), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); } catch {
    throw Object.assign(new Error('Invalid JSON'), { status: 400 });
  }
}

function sessionCookie(token, age) {
  return `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`;
}

// The website uses an HttpOnly cookie. The Android and iOS apps run on their own origin and send a bearer token.
function sessionToken(request) {
  const bearer = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.authorization || '')?.[1];
  if (bearer) return hash(bearer);
  const match = request.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(`${cookieName}=`));
  const token = match?.slice(cookieName.length + 1);
  return /^[a-f0-9]{64}$/.test(token ?? '') ? hash(token) : null;
}

async function verifyPassword(account, password) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) return false;
  const secret = await derive(password, account?.salt || 'unused-constant-signin-salt', 64);
  return Boolean(account && timingSafeEqual(secret, Buffer.from(account.password, 'hex')));
}

async function passwordRecord(password) {
  const salt = randomBytes(24).toString('hex');
  return { salt, secret: (await derive(password, salt, 64)).toString('hex') };
}

function validOperation(op) {
  if (!op || typeof op.key !== 'string' || !keyPattern.test(op.key) || !uuidPattern.test(op.version) || !Number.isSafeInteger(op.changed)) return false;
  const kind = op.key.split('/')[1];
  if (kind === 'note') return op.value === null || (
    typeof op.value?.text === 'string' && op.value.text.length <= 6000 &&
    (op.value.anchor === null || op.value.anchor === undefined || /^p\d+$/.test(op.value.anchor)) &&
    (op.value.seconds === null || op.value.seconds === undefined || (Number.isFinite(op.value.seconds) && op.value.seconds >= 0))
  );
  if (kind === 'read') return op.value === null || /^p\d+$/.test(op.value?.anchor);
  if (kind === 'listen') return op.value === null || (typeof op.value?.edition === 'string' && op.value.edition.length <= 100 &&
    Number.isFinite(op.value.seconds) && op.value.seconds >= 0 &&
    (op.value.duration === undefined || (Number.isFinite(op.value.duration) && op.value.duration >= 0)));
  if (kind === 'queue') return op.key === 'account/queue' && Array.isArray(op.value) && op.value.length <= 500 && op.value.every(id => typeof id === 'string' && slugPattern.test(id));
  if (kind === 'settings') return op.key === 'account/settings' && op.value && typeof op.value === 'object' && !Array.isArray(op.value) && JSON.stringify(op.value).length <= 4000;
  if (kind === 'days') return op.key === 'account/days' && op.value && typeof op.value === 'object' && !Array.isArray(op.value) &&
    Object.keys(op.value).length <= 400 && Object.entries(op.value).every(([day, seconds]) => /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(seconds) && seconds >= 0 && seconds <= 86400);
  return typeof op.value === 'boolean';
}

function sync(account, operations, since) {
  const now = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const op of operations) {
      if (!applyOnce.run(account, op.version).changes) continue;
      const old = getActivity.get(account, op.key);
      const changed = Math.min(op.changed, now);
      const newer = !old || changed > old.changed || (changed === old.changed && op.version > old.version);
      if (old && op.key.includes('/note/') && old.version !== op.base) {
        const previous = JSON.parse(old.value);
        if (JSON.stringify(previous) === JSON.stringify(op.value)) continue;
        const copy = newer ? previous : op.value;
        if (copy) {
          const conflictKey = `${op.key.split('/note/')[0]}/note/${newer ? old.version : op.version}`;
          setActivity.run(account, conflictKey, newer ? old.version : op.version, changed, JSON.stringify({ ...copy, conflict: true }), now);
        }
      }
      if (newer) setActivity.run(account, op.key, op.version, changed, JSON.stringify(op.value), now);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  // Overlap the cursor slightly so a write that committed in the same millisecond is never skipped.
  const cursor = Number.isSafeInteger(since) && since > 0 ? since - 5000 : -1;
  return { entries: listActivity.all(account, cursor).map(row => ({ ...row, value: JSON.parse(row.value) })), cursor: now, full: cursor < 0 };
}

function clientAddress(request) {
  const forwarded = trustProxy ? String(request.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
  return forwarded || request.socket.remoteAddress || 'unknown';
}

function rateLimited(request) {
  const now = Date.now();
  for (const [address, attempt] of attempts) if (attempt.until < now) attempts.delete(address);
  const address = clientAddress(request);
  const attempt = attempts.get(address) || { count: 0, until: now + 10 * 60000 };
  attempts.set(address, attempt);
  return { limited: attempt.count >= 30, fail: () => { attempt.count++; } };
}

function startSession(id, previous) {
  const now = Date.now();
  if (previous) db.prepare('DELETE FROM session WHERE token = ?').run(previous);
  db.prepare('DELETE FROM session WHERE expires <= ?').run(now);
  const next = randomBytes(32).toString('hex');
  db.prepare('INSERT INTO session VALUES (?,?,?)').run(hash(next), id, now + ttl * 1000);
  return next;
}

async function accountApi(request, response, path) {
  const token = sessionToken(request);
  const account = token && findSession.get(token, Date.now());
  if (path === '/api/session' && request.method === 'GET') return json(response, 200, { email: account?.email ?? null });
  if (request.method !== 'POST') return json(response, 405, { error: 'Method unavailable' });
  if (request.headers['sec-fetch-site'] === 'cross-site' && !nativeOrigins.has(request.headers.origin)) return json(response, 403, { error: 'Origin unavailable' });
  if (path === '/api/logout') {
    if (token) db.prepare('DELETE FROM session WHERE token = ?').run(token);
    return json(response, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
  }
  if (path === '/api/sync') {
    if (!account) return json(response, 401, { error: 'Sign in to sync' });
    const input = await body(request);
    if (!Array.isArray(input?.operations) || input.operations.length > 200 || !input.operations.every(validOperation)) return json(response, 400, { error: 'Invalid activity' });
    return json(response, 200, sync(account.id, input.operations, input.since));
  }
  if (!['/api/login', '/api/signup', '/api/delete-account', '/api/change-password'].includes(path)) return json(response, 404, { error: 'Not found' });
  const limit = rateLimited(request);
  if (limit.limited) return json(response, 429, { error: 'Too many attempts. Try again in a few minutes.' });
  const input = await body(request);
  const native = input?.client === 'native';
  if (path === '/api/delete-account' || path === '/api/change-password') {
    if (!account) return json(response, 401, { error: 'Sign in first' });
    const current = findAccountById.get(account.id);
    if (!await verifyPassword(current, input?.password)) { limit.fail(); return json(response, 403, { error: 'Password is incorrect' }); }
    if (path === '/api/delete-account') {
      db.prepare('DELETE FROM account WHERE id = ?').run(account.id);
      return json(response, 200, { deleted: true }, { 'Set-Cookie': sessionCookie('', 0) });
    }
    const next = input?.newPassword;
    if (typeof next !== 'string' || next.length < 8 || next.length > 128) return json(response, 400, { error: 'Choose a new password of 8 to 128 characters' });
    const record = await passwordRecord(next);
    db.prepare('UPDATE account SET salt = ?, password = ? WHERE id = ?').run(record.salt, record.secret, account.id);
    db.prepare('DELETE FROM session WHERE account = ?').run(account.id);
    narration.revoke(account.id);
    const fresh = startSession(account.id);
    return json(response, 200, { email: account.email, ...(native ? { token: fresh } : {}) }, { 'Set-Cookie': sessionCookie(fresh, ttl) });
  }
  const email = typeof input?.email === 'string' ? input.email.toLowerCase().trim() : '';
  const password = input?.password;
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || typeof password !== 'string' || password.length < 8 || password.length > 128) {
    return json(response, 400, { error: 'Enter a valid email and a password of at least 8 characters' });
  }
  let id;
  if (path === '/api/signup') {
    const record = await passwordRecord(password);
    const inserted = db.prepare('INSERT OR IGNORE INTO account (email,salt,password,created) VALUES (?,?,?,?)').run(email, record.salt, record.secret, Date.now());
    if (!inserted.changes) { limit.fail(); return json(response, 409, { error: 'An account with that email already exists. Try signing in.' }); }
    id = inserted.lastInsertRowid;
  } else {
    const existing = findAccount.get(email);
    if (!await verifyPassword(existing, password)) { limit.fail(); return json(response, 401, { error: 'Email or password is incorrect' }); }
    id = existing.id;
  }
  const next = startSession(id, token);
  return json(response, 200, { email, ...(native ? { token: next } : {}) }, { 'Set-Cookie': sessionCookie(next, ttl) });
}

// Durations and editions of every published recording, so lists can show length and progress
// without fetching each recording's manifest. Only changed manifests are re-read.
const audioDir = join(root, 'audio');
const audioCache = new Map();
let audioIndex = null;
let audioIndexAt = 0;
let audioIndexBuilding = null;
async function readAudioIndex() {
  if (audioIndex && Date.now() - audioIndexAt < 60000) return audioIndex;
  if (audioIndexBuilding) return audioIndexBuilding;
  audioIndexBuilding = (async () => {
    const names = await readdir(audioDir).catch(() => []);
    const set = new Set(names);
    const audio = {};
    const previews = [];
    for (const name of names) {
      if (name.endsWith('.preview.mp3')) {
        if (set.has(name.replace(/\.mp3$/, '.json'))) previews.push(name.slice(0, -12));
        continue;
      }
      if (!name.endsWith('.mp3')) continue;
      const slug = name.slice(0, -4);
      if (!set.has(`${slug}.json`)) continue;
      const file = join(audioDir, `${slug}.json`);
      const info = await stat(file).catch(() => null);
      if (!info) continue;
      let cached = audioCache.get(slug);
      if (!cached || cached.mtime !== info.mtimeMs) {
        const manifest = await readFile(file, 'utf8').then(JSON.parse).catch(() => null);
        if (!manifest) continue;
        cached = { mtime: info.mtimeMs, seconds: Math.round(Number(manifest.seconds) || 0), edition: String(manifest.edition || '') };
        audioCache.set(slug, cached);
      }
      audio[slug] = [cached.seconds, cached.edition];
    }
    audioIndex = { audio, previews: previews.sort(), complete: Object.keys(audio).sort() };
    audioIndexAt = Date.now();
    return audioIndex;
  })().finally(() => { audioIndexBuilding = null; });
  return audioIndexBuilding;
}

const podcast = createPodcast({ root, origin: (origin || `http://127.0.0.1:${port}`).replace(/\/$/, ''), email: process.env.SPURGEON_PODCAST_EMAIL, audioIndex: readAudioIndex });

const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.mp3': 'audio/mpeg', '.zip': 'application/zip', '.txt': 'text/plain; charset=utf-8' };

// The imported catalog stays as it is on disk; wrong Scripture passages are corrected as it is served.
const correctionsFile = new URL('./text-repairs.json', import.meta.url);
let servedCatalog = null;
async function catalogFile(request, response) {
  const file = resolve(root, 'library', 'catalog.json');
  const [info, corrections] = await Promise.all([stat(file).catch(() => null), stat(correctionsFile)]);
  if (!info?.isFile()) return json(response, 404, { error: 'Not available' });
  if (servedCatalog?.modified !== info.mtimeMs) {
    const text = JSON.stringify(correctCatalog(JSON.parse(await readFile(file, 'utf8'))));
    servedCatalog = { modified: info.mtimeMs, body: Buffer.from(text), etag: `"${createHash('sha256').update(text).digest('hex').slice(0, 24)}"` };
  }
  const { body, etag } = servedCatalog;
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', ETag: etag, 'Last-Modified': new Date(Math.max(info.mtimeMs, corrections.mtimeMs)).toUTCString() };
  if (request.headers['if-none-match'] === etag) return response.writeHead(304, headers).end();
  response.writeHead(200, { ...headers, 'Content-Length': body.length });
  response.end(request.method === 'HEAD' ? undefined : body);
}

async function staticFile(request, response, path) {
  const file = resolve(root, `.${path}`);
  if (!file.startsWith(root.endsWith(sep) ? root : root + sep)) return json(response, 404, { error: 'Not found' });
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return json(response, 404, { error: 'Not available' });
  const ext = extname(file);
  const cache = path.endsWith('.mp3') ? 'public, max-age=86400' : /^\/library\/(sermons|texts)\//.test(path) ? 'public, max-age=3600' : 'no-cache';
  const headers = { 'Content-Type': mime[ext] || 'application/octet-stream', 'Cache-Control': cache, 'Accept-Ranges': 'bytes', 'Last-Modified': info.mtime.toUTCString() };
  if (ext === '.zip') headers['Content-Disposition'] = `attachment; filename="${path.split('/').at(-1)}"`;
  if (!request.headers.range && request.headers['if-modified-since'] && new Date(request.headers['if-modified-since']) >= new Date(info.mtime.toUTCString())) {
    response.writeHead(304, headers).end();
    return;
  }
  let start = 0;
  let end = info.size - 1;
  const range = request.headers.range;
  if (range && (ext === '.mp3' || ext === '.zip')) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match?.[1]) start = Number(match[1]);
    else if (match?.[2]) start = Math.max(0, info.size - Number(match[2]));
    if (match?.[1] && match[2]) end = Math.min(end, Number(match[2]));
    if (!match || (!match[1] && !match[2]) || start > end || start >= info.size) {
      response.writeHead(416, { 'Content-Range': `bytes */${info.size}` }).end();
      return;
    }
    headers['Content-Range'] = `bytes ${start}-${end}/${info.size}`;
  }
  response.writeHead(headers['Content-Range'] ? 206 : 200, { ...headers, 'Content-Length': info.size ? end - start + 1 : 0 });
  if (request.method === 'HEAD' || !info.size) return response.end();
  const stream = createReadStream(file, { start, end });
  response.on('close', () => stream.destroy());
  stream.on('error', () => response.destroy());
  stream.pipe(response);
}

// Paths the single-page app answers itself.
const appRoutes = /^\/(?:|sermon\/[a-z0-9-]+\/?|privacy\/?|delete-account\/?|terms\/?|admin\/?)$/;

const server = createServer(async (request, response) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  try {
    const incoming = request.headers.origin;
    const expected = origin || `http://${request.headers.host}`;
    if (incoming && nativeOrigins.has(incoming)) {
      response.setHeader('Access-Control-Allow-Origin', incoming);
      response.setHeader('Access-Control-Allow-Credentials', 'true');
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, Authorization');
      response.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
      response.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range');
      response.setHeader('Access-Control-Max-Age', '86400');
      response.setHeader('Vary', 'Origin');
      if (request.method === 'OPTIONS') return response.writeHead(204).end();
    } else if (incoming && incoming !== expected && request.method !== 'GET' && request.method !== 'HEAD') {
      return json(response, 403, { error: 'Origin unavailable' });
    }
    const url = new URL(request.url, 'http://localhost');
    const path = decodeURIComponent(url.pathname);
    if (path === '/api/health' && request.method === 'GET') return json(response, 200, { ok: true });
    if (path.startsWith('/api/narration/')) {
      const token = sessionToken(request);
      const account = token && findSession.get(token, Date.now());
      return await narration.handle(request, response, path, account);
    }
    if (path.startsWith('/api/translation/')) {
      const token = sessionToken(request);
      const account = token && findSession.get(token, Date.now());
      return await translation.handle(request, response, path, account, url);
    }
    if (path === '/api/catalog-status' && request.method === 'GET') {
      const files = await readdir(join(root, 'library', 'sermons')).catch(() => []);
      const index = await readAudioIndex();
      return json(response, 200, { texts: files.filter(name => name.endsWith('.json')).length, audio: index.complete.length, previews: index.previews.length });
    }
    if (path === '/api/audio-index' && request.method === 'GET') {
      const index = await readAudioIndex();
      response.setHeader('Cache-Control', 'public, max-age=300');
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return response.end(JSON.stringify(index));
    }
    if (path === '/api/search' && request.method === 'GET') {
      const language = url.searchParams.get('lang') || 'eng';
      if (language !== 'eng' && !languageByCode.has(language)) return json(response, 400, { error: 'Unknown language' });
      return json(response, 200, { ids: await searchIn(language)(url.searchParams.get('q') || '') });
    }
    const volume = /^\/api\/volumes\/(\d{1,2})\.epub$/.exec(path);
    if (volume && request.method === 'GET') {
      const epub = await volumeEpub(root, Number(volume[1]));
      if (!epub) return json(response, 404, { error: 'This volume is not available as an EPUB yet' });
      response.writeHead(200, { 'Content-Type': 'application/epub+zip', 'Content-Disposition': `attachment; filename="spurgeon-volume-${Number(volume[1])}.epub"`, 'Content-Length': epub.byteLength });
      return response.end(epub);
    }
    if (path.startsWith('/api/')) return await accountApi(request, response, path);
    if (request.method !== 'GET' && request.method !== 'HEAD') return json(response, 405, { error: 'Method unavailable' });
    if (path === '/podcast.xml' || path === '/podcast.csv') return await podcast(request, response, path);
    // The commands on the Translations page download these.
    if (/^\/translate\.(?:ps1|sh|py)$/.test(path)) {
      const script = (await readFile(new URL(`./colab${path}`, import.meta.url), 'utf8')).replaceAll('\r', '').replaceAll('__SITE__', expected);
      return response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end(request.method === 'HEAD' ? undefined : script);
    }
    if (appRoutes.test(path)) return await staticFile(request, response, '/index.html');
    const cleaned = /^\/library\/texts\/eng\/([a-z0-9-]{1,180})\.json$/.exec(path);
    if (cleaned) {
      const edition = await translation.english(cleaned[1]);
      return edition ? json(response, 200, edition, { 'Cache-Control': 'public, max-age=3600' }) : json(response, 404, { error: 'Not available' });
    }
    if (path === '/library/catalog.json') return await catalogFile(request, response);
    if (path.startsWith('/library/') && !/^\/library\/(catalog\.json|sermons\/[a-z0-9-]+\.json|texts\/[a-z]{3}\/[a-z0-9-]+\.json)$/.test(path)) return json(response, 404, { error: 'Not found' });
    if (path.startsWith('/audio/') && !/^\/audio\/[a-z0-9-]+(?:\.preview)?\.(mp3|json)$/.test(path)) return json(response, 404, { error: 'Not found' });
    if (path.startsWith('/exports/') && path !== '/exports/spurgeons-sermons-epub-library.zip') return json(response, 404, { error: 'Not found' });
    return await staticFile(request, response, path);
  } catch (error) {
    if (!error.status) console.error(error);
    if (!response.headersSent) json(response, error.status || 500, { error: error.status ? error.message : 'Request failed' });
    else response.destroy();
  }
});
server.listen(port, host, () => {
  console.log(`Spurgeon's Sermons at http://${host}:${server.address().port}`);
  // Only on the public site, so a copy on a developer's computer does not translate.
  const key = process.env.GEMINI_API_KEY?.trim();
  if (secure && key && process.env.SPURGEON_GEMMA !== '0') startGemma({ site: `http://127.0.0.1:${server.address().port}`, data, key, identify: translation.adoptWorker });
});
