import { createServer } from 'node:http';
import { createReadStream, mkdirSync } from 'node:fs';
import { readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createLibrarySearch } from './library-search.mjs';
import { volumeEpub } from './epub.mjs';
import { narrationStatus } from './narration-status.mjs';
import { createWorkerApi } from './worker-api.mjs';
import { createGapRepairManager } from './gap-repair.mjs';
import { createBackupManager, createAudioVerifyManager, sendAudioWithRange } from './audio-verify.mjs';

const root = fileURLToPath(new URL('./public/', import.meta.url));
try { process.loadEnvFile(fileURLToPath(new URL('./.env', import.meta.url))); } catch {}
const narrationWork = fileURLToPath(new URL('./.work/', import.meta.url));
const defaults = fileURLToPath(new URL('./data/', import.meta.url));
const data = resolve(process.env.SPURGEON_DATA_DIR || defaults);
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 4175);
const origin = process.env.SPURGEON_ORIGIN;
const adminEmails = new Set((process.env.SPURGEON_ADMIN_EMAILS || 'dwatnip123@gmail.com').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
const isAdminAccount = (account) => Boolean(account && adminEmails.has(account.email.toLowerCase()));
const secure = origin?.startsWith('https://');
const nativeOrigins = new Set(['capacitor://localhost', 'https://localhost']);
const cookieName = secure ? '__Host-spurgeon' : 'spurgeon';
const ttl = 30 * 24 * 60 * 60;
const derive = promisify(scrypt);
const hash = (value) => createHash('sha256').update(value).digest('hex');
mkdirSync(data, { recursive: true });
const db = new DatabaseSync(join(data, 'account.sqlite'));
const search = createLibrarySearch(data, root);
db.exec(`PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS account (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, password TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS session (token TEXT PRIMARY KEY, account INTEGER NOT NULL REFERENCES account(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS activity (account INTEGER NOT NULL REFERENCES account(id) ON DELETE CASCADE, key TEXT NOT NULL, version TEXT NOT NULL, changed INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(account,key));
  CREATE TABLE IF NOT EXISTS applied (account INTEGER NOT NULL REFERENCES account(id) ON DELETE CASCADE, version TEXT NOT NULL, PRIMARY KEY(account,version));
  CREATE TABLE IF NOT EXISTS volunteer_token (id INTEGER PRIMARY KEY, account INTEGER NOT NULL REFERENCES account(id) ON DELETE CASCADE, token_hash TEXT UNIQUE NOT NULL, label TEXT NOT NULL, sermons_done INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_seen_at INTEGER, revoked INTEGER NOT NULL DEFAULT 0);`);
try { db.exec('ALTER TABLE account ADD COLUMN paid_sermons INTEGER NOT NULL DEFAULT 0'); } catch {}
const backupManager = createBackupManager({ audioDir: join(root, 'audio'), dataDir: data });
const workerApi = createWorkerApi({
  root,
  narrationWork,
  token: process.env.SPURGEON_WORKER_TOKEN || '',
  db,
  dataDir: data,
  backupManager,
  isAdminEmail: (email) => adminEmails.has(String(email || '').toLowerCase()),
});

// Patch status plus live queue numbers. The stored counters survive new queueing; the progress
// bar total is what has been done plus what is still queued.
async function readPatchStatusWithProgress() {
  const stored = await readFile(join(data, 'patch-status.json'), 'utf8').then(t => JSON.parse(t)).catch(() => null);
  const live = await workerApi.patchProgress().catch(() => null);
  if (!stored && !live) return null;
  const status = { ...(stored || { processed: 0, patched: 0, errors: 0, log: [] }) };
  if (live) {
    status.live = live;
    status.total = (status.processed || 0) + live.remainingSermons;
    status.running = live.remainingSermons > 0 || live.inProgress.length > 0;
    if (status.running) status.finishedAt = null;
  }
  return status;
}
const gapRepair = createGapRepairManager({
  audioDir: join(root, 'audio'),
  libraryDir: join(root, 'library'),
  onBeforeModify: (slug, reason) => backupManager.createBackup(slug, reason || 'gap-repair'),
});
const audioVerify = createAudioVerifyManager({
  audioDir: join(root, 'audio'),
  libraryDir: join(root, 'library'),
  dataDir: data,
  scriptPath: fileURLToPath(new URL('./scripts/verify_audio.py', import.meta.url)),
});
const findAccount = db.prepare('SELECT * FROM account WHERE email = ?');
const findSession = db.prepare('SELECT account.id, account.email FROM session JOIN account ON account.id = session.account WHERE token = ? AND expires > ?');
const getActivity = db.prepare('SELECT version, changed, value FROM activity WHERE account = ? AND key = ?');
const setActivity = db.prepare('INSERT INTO activity VALUES (?, ?, ?, ?, ?) ON CONFLICT(account,key) DO UPDATE SET version=excluded.version,changed=excluded.changed,value=excluded.value');
const applyOnce = db.prepare('INSERT OR IGNORE INTO applied VALUES (?, ?)');
const listActivity = db.prepare('SELECT key, version, changed, value FROM activity WHERE account = ?');
const allowedOperations = new Set(['read', 'listen', 'readDone', 'listenDone', 'favorite', 'note']);
const keyPattern = /^[a-z0-9-]{1,180}\/(read|listen|readDone|listenDone|favorite|note\/[a-z0-9-]{1,80})$/;
const uuidPattern = /^[a-f0-9-]{36}$/;
const attempts = new Map();

function json(response, status, payload, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  response.end(JSON.stringify(payload));
}

async function body(request) {
  if (!request.headers['content-type']?.startsWith('application/json')) throw Object.assign(new Error('Expected JSON'), { status: 415 });
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 768000) throw Object.assign(new Error('Request is too large'), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); } catch {
    throw Object.assign(new Error('Invalid JSON'), { status: 400 });
  }
}

function sessionCookie(token, age) {
  return `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`;
}

function sessionToken(request) {
  const match = request.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(`${cookieName}=`));
  const token = match?.slice(cookieName.length + 1);
  return /^[a-f0-9]{64}$/.test(token ?? '') ? hash(token) : null;
}

async function verifyPassword(account, password) {
  if (typeof password !== 'string' || password.length < 10 || password.length > 128) return false;
  const secret = await derive(password, account?.salt || 'unused-constant-signin-salt', 64);
  return Boolean(account && timingSafeEqual(secret, Buffer.from(account.password, 'hex')));
}

function validOperation(op) {
  if (!op || typeof op.key !== 'string' || !keyPattern.test(op.key) || !uuidPattern.test(op.version) || !Number.isSafeInteger(op.changed)) return false;
  const kind = op.key.split('/')[1];
  if (!allowedOperations.has(kind)) return false;
  if (kind === 'note') return op.value === null || (
    typeof op.value?.text === 'string' && op.value.text.length <= 6000 &&
    (op.value.anchor === null || /^p\d+$/.test(op.value.anchor)) &&
    (op.value.seconds === null || (Number.isFinite(op.value.seconds) && op.value.seconds >= 0))
  );
  if (kind === 'read') return /^p\d+$/.test(op.value?.anchor);
  if (kind === 'listen') return typeof op.value?.edition === 'string' && op.value.edition.length <= 100 && Number.isFinite(op.value.seconds) && op.value.seconds >= 0;
  return typeof op.value === 'boolean';
}

function sync(account, operations) {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const op of operations) {
      if (!applyOnce.run(account, op.version).changes) continue;
      const old = getActivity.get(account, op.key);
      const changed = Math.min(op.changed, Date.now());
      const newer = !old || changed > old.changed || (changed === old.changed && op.version > old.version);
      if (old && op.key.includes('/note/') && old.version !== op.base) {
        const previous = JSON.parse(old.value);
        if (JSON.stringify(previous) === JSON.stringify(op.value)) continue;
        const copy = newer ? previous : op.value;
        if (copy) {
          const conflictKey = `${op.key.split('/note/')[0]}/note/${newer ? old.version : op.version}`;
          setActivity.run(account, conflictKey, newer ? old.version : op.version, changed, JSON.stringify({ ...copy, conflict: true }));
        }
      }
      if (newer) setActivity.run(account, op.key, op.version, changed, JSON.stringify(op.value));
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return listActivity.all(account).map(row => ({ ...row, value: JSON.parse(row.value) }));
}

async function accountApi(request, response, path, url = new URL(request.url, 'http://localhost')) {
  const token = sessionToken(request);
  const account = token && findSession.get(token, Date.now());
  const isAdmin = isAdminAccount(account);
  if (path === '/api/session' && request.method === 'GET') return json(response, 200, { email: account?.email ?? null, isAdmin });
  if (path === '/api/admin/overview' && request.method === 'GET') {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    const leaderboard = db.prepare(`
      SELECT account.id, account.email, account.paid_sermons AS paidSermons,
        COALESCE(SUM(volunteer_token.sermons_done), 0) AS sermonsDone,
        SUM(CASE WHEN volunteer_token.revoked = 0 THEN 1 ELSE 0 END) AS activeKeys,
        MAX(volunteer_token.last_seen_at) AS lastSeenAt
      FROM account
      LEFT JOIN volunteer_token ON volunteer_token.account = account.id
      GROUP BY account.id, account.email, account.paid_sermons
      HAVING COUNT(volunteer_token.id) > 0 OR account.paid_sermons > 0
      ORDER BY sermonsDone DESC, lastSeenAt DESC
    `).all().map(row => ({
      ...row,
      unpaidSermons: Math.max(0, row.sermonsDone - row.paidSermons),
    }));
    const keys = db.prepare(`
      SELECT volunteer_token.id, account.email, volunteer_token.label, volunteer_token.sermons_done AS sermonsDone,
        volunteer_token.created_at AS createdAt, volunteer_token.last_seen_at AS lastSeenAt, volunteer_token.revoked
      FROM volunteer_token
      JOIN account ON account.id = volunteer_token.account
      ORDER BY volunteer_token.sermons_done DESC, volunteer_token.created_at DESC
    `).all();
    const totalAccounts = db.prepare('SELECT COUNT(*) AS count FROM account').get().count;
    const totalVolunteerSermons = leaderboard.reduce((sum, row) => sum + row.sermonsDone, 0);
    const totalPaidSermons = leaderboard.reduce((sum, row) => sum + row.paidSermons, 0);
    const totalUnpaidSermons = leaderboard.reduce((sum, row) => sum + row.unpaidSermons, 0);
    const totalActiveKeys = keys.filter(k => !k.revoked).length;
    const nStatus = await narrationStatus(root, narrationWork, Date.now(), workerApi.activeWorkers());
    const completed = Number(nStatus.done || 0);
    const eligible = Number(nStatus.total || 0);
    const patchStatus = await readPatchStatusWithProgress();
    const [verifyStatus, backupsInfo] = await Promise.all([
      audioVerify.status(),
      backupManager.listBackups(),
    ]);
    return json(response, 200, {
      summary: { totalAccounts, totalVolunteers: leaderboard.length, totalVolunteerSermons, totalPaidSermons, totalUnpaidSermons, totalActiveKeys },
      narration: { completed, eligible, remaining: Math.max(0, eligible - completed) },
      gapRepair: gapRepair.status(),
      patchStatus,
      verify: verifyStatus,
      backupSummary: { totalCount: backupsInfo.totalCount, totalBytes: backupsInfo.totalBytes },
      activeWorkers: workerApi.activeWorkers(),
      leaderboard,
      keys,
    });
  }
  if (path === '/api/admin/gap-repair' && request.method === 'GET') {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    const nStatus = await narrationStatus(root, narrationWork, Date.now(), workerApi.activeWorkers());
    const completed = Number(nStatus.done || 0);
    const eligible = Number(nStatus.total || 0);
    const patchStatus = await readPatchStatusWithProgress();
    return json(response, 200, {
      narration: { completed, eligible, remaining: Math.max(0, eligible - completed) },
      gapRepair: gapRepair.status(),
      patchStatus,
    });
  }
  if (path === '/api/admin/verify/status' && request.method === 'GET') {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    const [verifyStatus, patchStatus, backupsInfo] = await Promise.all([
      audioVerify.status(),
      readPatchStatusWithProgress(),
      backupManager.listBackups(),
    ]);
    return json(response, 200, {
      verify: verifyStatus,
      gapRepair: gapRepair.status(),
      patchStatus,
      backupSummary: { totalCount: backupsInfo.totalCount, totalBytes: backupsInfo.totalBytes },
    });
  }
  if (path === '/api/admin/verify/report' && request.method === 'GET') {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    const report = await audioVerify.getReport({
      filter: url.searchParams.get('filter') || 'all',
      search: url.searchParams.get('search') || '',
      limit: Number(url.searchParams.get('limit')) || 200,
      offset: Number(url.searchParams.get('offset')) || 0,
    });
    return json(response, 200, report);
  }
  if (path === '/api/admin/verify/export' && request.method === 'GET') {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    const format = url.searchParams.get('format') === 'patch-queue' ? 'patch-queue' : 'report';
    const report = await audioVerify.getReport({ filter: 'all', limit: 50000, offset: 0 });
    const payload = format === 'patch-queue' ? report.patchQueue : report;
    const filename = format === 'patch-queue' ? 'patch-queue.json' : 'verification-report.json';
    response.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    });
    return response.end(JSON.stringify(payload, null, 2));
  }
  if (path === '/api/admin/backups' && request.method === 'GET') {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    const slugFilter = url.searchParams.get('slug') || null;
    return json(response, 200, await backupManager.listBackups(slugFilter));
  }
  const adminAudioMatch = /^\/api\/admin\/audio\/([a-z0-9-]+)\.mp3$/.exec(path);
  if (adminAudioMatch && (request.method === 'GET' || request.method === 'HEAD')) {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    return sendAudioWithRange(request, response, join(root, 'audio', `${adminAudioMatch[1]}.mp3`));
  }
  const adminBackupAudioMatch = /^\/api\/admin\/backups\/([a-z0-9-]+)\/([a-zA-Z0-9._-]+)\/audio\.mp3$/.exec(path);
  if (adminBackupAudioMatch && (request.method === 'GET' || request.method === 'HEAD')) {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    try {
      const filePath = backupManager.getBackupAudioPath(adminBackupAudioMatch[1], adminBackupAudioMatch[2]);
      return sendAudioWithRange(request, response, filePath);
    } catch {
      return json(response, 400, { error: 'Invalid backup path' });
    }
  }
  if (path === '/api/volunteer/status' && request.method === 'GET') {
    if (!account) return json(response, 401, { error: 'Sign in to volunteer your machine' });
    const keys = db.prepare('SELECT id, label, sermons_done, created_at, last_seen_at FROM volunteer_token WHERE account = ? AND revoked = 0 ORDER BY created_at DESC').all(account.id);
    const totalRow = db.prepare('SELECT COALESCE(SUM(sermons_done), 0) AS total FROM volunteer_token WHERE account = ?').get(account.id);
    const acctRow = db.prepare('SELECT paid_sermons FROM account WHERE id = ?').get(account.id);
    const sermonsDone = totalRow?.total || 0;
    const paidSermons = acctRow?.paid_sermons || 0;
    return json(response, 200, { email: account.email, sermonsDone, paidSermons, unpaidSermons: Math.max(0, sermonsDone - paidSermons), keys });
  }
  if (request.method !== 'POST') return json(response, 405, { error: 'Method unavailable' });
  if (request.headers['sec-fetch-site'] === 'cross-site' && !nativeOrigins.has(request.headers.origin)) return json(response, 403, { error: 'Origin unavailable' });
  if (path === '/api/volunteer/token') {
    if (!account) return json(response, 401, { error: 'Sign in to create a volunteer key' });
    const input = await body(request);
    const label = (typeof input?.label === 'string' ? input.label.trim() : '').slice(0, 64) || 'My computer';
    const rawToken = `vol_${randomBytes(24).toString('hex')}`;
    const now = Date.now();
    const inserted = db.prepare('INSERT INTO volunteer_token (account, token_hash, label, created_at) VALUES (?, ?, ?, ?)').run(account.id, hash(rawToken), label, now);
    return json(response, 200, { id: Number(inserted.lastInsertRowid), label, token: rawToken, created_at: now });
  }
  if (path === '/api/volunteer/revoke') {
    if (!account) return json(response, 401, { error: 'Sign in to revoke a volunteer key' });
    const input = await body(request);
    const keyId = Number(input?.id);
    if (!Number.isSafeInteger(keyId) || keyId < 1) return json(response, 400, { error: 'Invalid key id' });
    db.prepare('UPDATE volunteer_token SET revoked = 1 WHERE id = ? AND account = ?').run(keyId, account.id);
    return json(response, 200, { ok: true });
  }
  if (path === '/api/admin/revoke') {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    const input = await body(request);
    const keyId = Number(input?.id);
    if (!Number.isSafeInteger(keyId) || keyId < 1) return json(response, 400, { error: 'Invalid key id' });
    db.prepare('UPDATE volunteer_token SET revoked = 1 WHERE id = ?').run(keyId);
    return json(response, 200, { ok: true });
  }
  if (path === '/api/admin/payout') {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    const input = await body(request);
    const accountId = Number(input?.accountId);
    const mode = String(input?.mode || 'add');
    if (!Number.isSafeInteger(accountId) || accountId < 1) return json(response, 400, { error: 'Invalid account id' });
    const target = db.prepare('SELECT id, paid_sermons FROM account WHERE id = ?').get(accountId);
    if (!target) return json(response, 404, { error: 'Account not found' });
    let nextPaid = target.paid_sermons;
    if (mode === 'mark-all-paid') {
      const doneRow = db.prepare('SELECT COALESCE(SUM(sermons_done), 0) AS total FROM volunteer_token WHERE account = ?').get(accountId);
      nextPaid = Math.max(target.paid_sermons, doneRow?.total || 0);
    } else if (mode === 'add') {
      const delta = Number(input?.amount);
      if (!Number.isSafeInteger(delta) || delta < -100000 || delta > 100000) return json(response, 400, { error: 'Invalid amount' });
      nextPaid = Math.max(0, target.paid_sermons + delta);
    } else if (mode === 'set') {
      const value = Number(input?.amount);
      if (!Number.isSafeInteger(value) || value < 0 || value > 100000) return json(response, 400, { error: 'Invalid amount' });
      nextPaid = value;
    } else {
      return json(response, 400, { error: 'Invalid payout mode' });
    }
    db.prepare('UPDATE account SET paid_sermons = ? WHERE id = ?').run(nextPaid, accountId);
    return json(response, 200, { ok: true, accountId, paidSermons: nextPaid });
  }
  if (path === '/api/admin/gap-repair') {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    const input = await body(request);
    const action = String(input?.action || 'start');
    if (action === 'cancel') {
      return json(response, 200, { ok: gapRepair.cancel(), gapRepair: gapRepair.status() });
    }
    if (action !== 'start') return json(response, 400, { error: 'Invalid gap-repair action' });
    const mode = input?.mode === 'apply' ? 'apply' : 'scan';
    const minGap = Number(input?.minGap) || 2.0;
    const force = Boolean(input?.force);
    const backup = input?.backup !== false;
    const slugs = Array.isArray(input?.slugs) && input.slugs.length
      ? input.slugs
      : (typeof input?.slug === 'string' && input.slug.trim() ? [input.slug.trim()] : null);
    try {
      const status = await gapRepair.start({ mode, minGap, force, slugs, concurrency: 4, backup });
      return json(response, 200, { ok: true, gapRepair: status });
    } catch (error) {
      return json(response, 409, { error: error.message, gapRepair: gapRepair.status() });
    }
  }
  if (path === '/api/admin/verify/start') {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    const input = await body(request);
    try {
      const verify = await audioVerify.start(input || {});
      return json(response, 200, { ok: true, verify });
    } catch (error) {
      return json(response, 409, { error: error.message, verify: await audioVerify.status() });
    }
  }
  if (path === '/api/admin/verify/cancel') {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    return json(response, 200, { ok: audioVerify.cancel(), verify: await audioVerify.status() });
  }
  if (path === '/api/admin/verify/clear') {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    return json(response, 200, await audioVerify.clearReport());
  }
  if (path === '/api/admin/backups/create') {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    const input = await body(request);
    const slug = typeof input?.slug === 'string' ? input.slug.trim() : '';
    const reason = typeof input?.reason === 'string' ? input.reason.trim() : 'manual';
    try {
      const created = await backupManager.createBackup(slug, reason || 'manual');
      return json(response, 200, { ok: true, backup: created });
    } catch (error) {
      return json(response, 400, { error: error.message });
    }
  }
  if (path === '/api/admin/backups/restore') {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    const input = await body(request);
    const slug = typeof input?.slug === 'string' ? input.slug.trim() : '';
    const backupId = typeof input?.backupId === 'string' ? input.backupId.trim() : '';
    const safetyBackup = input?.safetyBackup !== false;
    try {
      const restored = await backupManager.restoreBackup(slug, backupId, { safetyBackup });
      return json(response, 200, restored);
    } catch (error) {
      return json(response, 400, { error: error.message });
    }
  }
  if (path === '/api/admin/backups/delete') {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    const input = await body(request);
    const slug = typeof input?.slug === 'string' ? input.slug.trim() : '';
    const backupId = typeof input?.backupId === 'string' ? input.backupId.trim() : '';
    try {
      return json(response, 200, await backupManager.deleteBackup(slug, backupId));
    } catch (error) {
      return json(response, 400, { error: error.message });
    }
  }
  if (path === '/api/admin/backups/prune') {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    const input = await body(request);
    const keep = input?.keepPerSermon ?? 1;
    return json(response, 200, await backupManager.pruneBackups(keep));
  }
  if (path === '/api/admin/requeue-sermon') {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    const input = await body(request);
    const rawSlugs = Array.isArray(input?.slugs) ? input.slugs : (typeof input?.slug === 'string' ? [input.slug] : []);
    const slugs = [...new Set(rawSlugs.map(s => String(s).trim()).filter(s => /^[a-z0-9-]+$/.test(s)))];
    if (!slugs.length) return json(response, 400, { error: 'Provide at least one valid sermon slug' });
    const backup = input?.backup !== false;
    const quarantineDir = join(narrationWork, 'quarantine');
    mkdirSync(quarantineDir, { recursive: true });
    const requeued = [];
    for (const slug of slugs) {
      if (backup) {
        await backupManager.createBackup(slug, 'pre-requeue').catch(() => {});
      }
      let moved = false;
      for (const ext of ['.mp3', '.json']) {
        const src = join(root, 'audio', `${slug}${ext}`);
        const dst = join(quarantineDir, `${slug}.${Date.now()}${ext}`);
        try {
          await rename(src, dst);
          moved = true;
        } catch {}
      }
      if (moved) requeued.push(slug);
    }
    return json(response, 200, { ok: true, requeued });
  }
  if (path === '/api/admin/patch-paragraphs') {
    if (!account) return json(response, 401, { error: 'Sign in required' });
    if (!isAdmin) return json(response, 403, { error: 'Admin access required' });
    const input = await body(request);
    const rawItems = Array.isArray(input?.items) ? input.items : [];
    const items = [];
    for (const item of rawItems) {
      const slug = typeof item?.slug === 'string' ? item.slug.trim() : '';
      const anchors = Array.isArray(item?.anchors)
        ? [...new Set(item.anchors.map(a => String(a).trim()).filter(a => /^[a-z0-9-]+$/i.test(a)))]
        : [];
      if (/^[a-z0-9-]+$/.test(slug) && anchors.length) items.push({ slug, anchors });
    }
    if (!items.length) return json(response, 400, { error: 'Provide at least one { slug, anchors } entry' });
    const backup = input?.backup !== false;
    // Merge through the worker API so this never races workers removing finished jobs.
    const { items: mergedItems } = await workerApi.mutatePatchQueue(existing => {
      const mergedMap = new Map();
      for (const it of existing.items) {
        if (it?.slug && Array.isArray(it.anchors) && it.anchors.length) {
          mergedMap.set(it.slug, new Set(it.anchors));
        }
      }
      for (const it of items) {
        if (!mergedMap.has(it.slug)) mergedMap.set(it.slug, new Set());
        for (const a of it.anchors) mergedMap.get(it.slug).add(a);
      }
      const merged = [...mergedMap.entries()].map(([slug, set]) => ({ slug, anchors: [...set].sort() }));
      return { requestedAt: Date.now(), backup, items: merged };
    });
    // Keep the running tallies when more work is added to a queue that is still being worked.
    const previous = await readFile(join(data, 'patch-status.json'), 'utf8').then(t => JSON.parse(t)).catch(() => null);
    const keep = previous && (previous.running || mergedItems.length > items.length);
    const logLine = `[${new Date().toISOString().slice(11, 19)}] Queued ${items.length} sermon(s) (${mergedItems.length} total pending) for paragraph patching`;
    const initialStatus = {
      running: true,
      startedAt: keep ? previous.startedAt || Date.now() : Date.now(),
      finishedAt: null,
      total: (keep ? previous.processed || 0 : 0) + mergedItems.length,
      processed: keep ? previous.processed || 0 : 0,
      patched: keep ? previous.patched || 0 : 0,
      errors: keep ? previous.errors || 0 : 0,
      current: keep ? previous.current : 'Queued for Qwen3-TTS patcher (local or Colab)...',
      log: [...(keep && Array.isArray(previous.log) ? previous.log : []), logLine].slice(-60),
    };
    await writeFile(join(data, 'patch-status.json'), JSON.stringify(initialStatus, null, 2), 'utf8');
    return json(response, 200, { ok: true, patchStatus: initialStatus });
  }
  if (path === '/api/logout') {
    if (token) db.prepare('DELETE FROM session WHERE token = ?').run(token);
    return json(response, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
  }
  if (path === '/api/sync') {
    if (!account) return json(response, 401, { error: 'Sign in to sync' });
    const input = await body(request);
    if (!Array.isArray(input?.operations) || input.operations.length > 100 || !input.operations.every(validOperation)) return json(response, 400, { error: 'Invalid activity' });
    if (findSession.get(token, Date.now())?.id !== account.id) return json(response, 401, { error: 'Sign in to sync' });
    return json(response, 200, { entries: sync(account.id, input.operations) });
  }
  if (path !== '/api/login' && path !== '/api/signup' && path !== '/api/delete-account') return json(response, 404, { error: 'Not found' });
  const ip = request.socket.remoteAddress;
  const now = Date.now();
  for (const [address, attempt] of attempts) if (attempt.until < now) attempts.delete(address);
  const attempt = attempts.get(ip) || { count: 0, until: now + 10 * 60000 };
  attempts.set(ip, attempt);
  if (++attempt.count > 20) return json(response, 429, { error: 'Try again in a few minutes' });
  const input = await body(request);
  if (path === '/api/delete-account') {
    if (!account) return json(response, 401, { error: 'Sign in to delete your account' });
    const current = findAccount.get(account.email);
    if (!await verifyPassword(current, input?.password)) return json(response, 403, { error: 'Password is incorrect' });
    if (findSession.get(token, Date.now())?.id !== account.id) return json(response, 401, { error: 'Sign in to delete your account' });
    db.prepare('DELETE FROM account WHERE id = ?').run(account.id);
    return json(response, 200, { deleted: true }, { 'Set-Cookie': sessionCookie('', 0) });
  }
  const email = typeof input?.email === 'string' ? input.email.toLowerCase().trim() : '';
  const password = input?.password;
  if (email.length > 254 || !/^\S+@\S+\.\S+$/.test(email) || typeof password !== 'string' || password.length < 10 || password.length > 128) {
    return json(response, 400, { error: 'Enter a valid email and a password of 10 to 128 characters' });
  }
  const existing = findAccount.get(email);
  let id;
  if (path === '/api/signup') {
    const salt = randomBytes(24).toString('hex');
    const secret = (await derive(password, salt, 64)).toString('hex');
    const inserted = db.prepare('INSERT OR IGNORE INTO account (email,salt,password) VALUES (?,?,?)').run(email, salt, secret);
    if (!inserted.changes) return json(response, 409, { error: 'An account already exists. Try signing in.' });
    id = inserted.lastInsertRowid;
  } else {
    if (!await verifyPassword(existing, password)) return json(response, 401, { error: 'Email or password is incorrect' });
    if (findAccount.get(email)?.password !== existing.password) return json(response, 401, { error: 'Email or password is incorrect' });
    id = existing.id;
  }
  if (token) db.prepare('DELETE FROM session WHERE token = ?').run(token);
  db.prepare('DELETE FROM session WHERE expires <= ?').run(now);
  const next = randomBytes(32).toString('hex');
  db.prepare('INSERT INTO session VALUES (?,?,?)').run(hash(next), id, now + ttl * 1000);
  return json(response, 200, { email, isAdmin: adminEmails.has(email) }, { 'Set-Cookie': sessionCookie(next, ttl) });
}

const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.jpg': 'image/jpeg', '.png': 'image/png', '.woff2': 'font/woff2', '.mp3': 'audio/mpeg', '.zip': 'application/zip' };

async function staticFile(request, response, path) {
  const file = resolve(root, `.${path}`);
  if (!file.startsWith(root.endsWith(sep) ? root : root + sep)) return json(response, 404, { error: 'Not found' });
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return json(response, 404, { error: 'Not available yet' });
  const ext = extname(file);
  const cache = path.endsWith('.mp3') ? 'public, max-age=3600' : 'no-cache';
  const headers = { 'Content-Type': mime[ext] || 'application/octet-stream', 'Cache-Control': cache, 'Accept-Ranges': 'bytes' };
  if (ext === '.zip') headers['Content-Disposition'] = `attachment; filename="${path.split('/').at(-1)}"`;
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

const server = createServer(async (request, response) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  try {
    const incoming = request.headers.origin;
    const expected = origin || `http://${request.headers.host}`;
    if (incoming && nativeOrigins.has(incoming)) {
      response.setHeader('Access-Control-Allow-Origin', incoming);
      response.setHeader('Access-Control-Allow-Credentials', 'true');
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
      response.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
      response.setHeader('Vary', 'Origin');
      if (request.method === 'OPTIONS') return response.writeHead(204).end();
    } else if (incoming && incoming !== expected && request.method !== 'GET' && request.method !== 'HEAD') {
      return json(response, 403, { error: 'Origin unavailable' });
    }
    const url = new URL(request.url, 'http://localhost');
    const path = decodeURIComponent(url.pathname);
    if (path === '/api/health' && request.method === 'GET') return json(response, 200, { ok: true });
    if (path === '/api/narration-status' && request.method === 'GET') {
      return json(response, 200, await narrationStatus(root, narrationWork, Date.now(), workerApi.activeWorkers()));
    }
    if (path === '/api/leaderboard' && request.method === 'GET') {
      const rows = db.prepare(`
        SELECT account.email,
          COALESCE(SUM(volunteer_token.sermons_done), 0) AS sermonsDone,
          MAX(volunteer_token.last_seen_at) AS lastSeenAt
        FROM account
        JOIN volunteer_token ON volunteer_token.account = account.id
        GROUP BY account.id, account.email
        HAVING sermonsDone > 0
        ORDER BY sermonsDone DESC, lastSeenAt DESC
        LIMIT 100
      `).all();
      const contributors = rows.map((row, idx) => ({
        rank: idx + 1,
        name: String(row.email || '').split('@')[0],
        sermonsDone: row.sermonsDone,
        lastSeenAt: row.lastSeenAt,
      }));
      const totalVolunteerSermons = contributors.reduce((sum, c) => sum + c.sermonsDone, 0);
      return json(response, 200, { totalVolunteerSermons, contributors });
    }
    if (path.startsWith('/api/worker/')) {
      return await workerApi.handle(request, response, path);
    }
    if (path === '/api/catalog-status' && request.method === 'GET') {
      const files = await readdir(join(root, 'library', 'sermons')).catch(() => []);
      const audio = await readdir(join(root, 'audio')).catch(() => []);
      return json(response, 200, { texts: files.filter(name => name.endsWith('.json')).length,
        audio: audio.filter(name => name.endsWith('.mp3') && !name.endsWith('.preview.mp3')).length,
        previews: audio.filter(name => name.endsWith('.preview.mp3')).length });
    }
    if (path === '/api/audio-index' && request.method === 'GET') {
      const audio = await readdir(join(root, 'audio')).catch(() => []);
      const set = new Set(audio);
      const complete = [];
      const previews = [];
      for (const name of audio) {
        if (name.endsWith('.preview.mp3')) {
          const slug = name.slice(0, -12);
          if (set.has(`${slug}.preview.json`)) previews.push(slug);
        } else if (name.endsWith('.mp3')) {
          const slug = name.slice(0, -4);
          if (set.has(`${slug}.json`)) complete.push(slug);
        }
      }
      complete.sort();
      previews.sort();
      return json(response, 200, { complete, previews });
    }
    if (path === '/api/search' && request.method === 'GET') {
      return json(response, 200, { ids: await search(url.searchParams.get('q') || '') });
    }
    const volume = /^\/api\/volumes\/(\d{1,2})\.epub$/.exec(path);
    if (volume && request.method === 'GET') {
      const epub = await volumeEpub(root, Number(volume[1]));
      if (!epub) return json(response, 404, { error: 'The volume EPUB is available once all indexed texts for the volume are imported' });
      response.writeHead(200, { 'Content-Type': 'application/epub+zip', 'Content-Disposition': `attachment; filename="spurgeon-volume-${Number(volume[1])}.epub"`, 'Content-Length': epub.byteLength });
      return response.end(epub);
    }
    if (path.startsWith('/api/')) return await accountApi(request, response, path, url);
    if (request.method !== 'GET' && request.method !== 'HEAD') return json(response, 405, { error: 'Method unavailable' });
    if (path === '/' || /^\/sermon\/[a-z0-9-]+\/?$/.test(path)) return await staticFile(request, response, '/index.html');
    if (path.startsWith('/library/') && !/^\/library\/(catalog\.json|sermons\/[a-z0-9-]+\.json)$/.test(path)) return json(response, 404, { error: 'Not found' });
    if (path.startsWith('/audio/') && !/^\/audio\/[a-z0-9-]+(?:\.preview)?\.(mp3|json)$/.test(path)) return json(response, 404, { error: 'Not found' });
    if (path.startsWith('/exports/') && path !== '/exports/spurgeons-sermons-epub-library.zip') return json(response, 404, { error: 'Not found' });
    return await staticFile(request, response, path);
  } catch (error) {
    if (!error.status) console.error(error);
    if (!response.headersSent) json(response, error.status || 500, { error: error.status ? error.message : 'Request failed' });
    else response.destroy();
  }
});
server.listen(port, host, () => console.log(`Spurgeon's Sermons at http://${host}:${server.address().port}`));
