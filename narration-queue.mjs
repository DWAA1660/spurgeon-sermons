import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, truncate, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { workerFiles } from './worker-files.mjs';

const hour = 60 * 60 * 1000;
const leaseTime = 12 * 60 * 1000;
const staleHeartbeat = 3 * 60 * 1000;
const staleProgress = 15 * 60 * 1000;
const phases = new Set(['loading', 'rendering', 'encoding', 'uploading']);
const maxAudioBytes = 240 * 1024 * 1024;
const maxChunkBytes = 8 * 1024 * 1024;
const slugPattern = /^[a-z0-9-]{1,180}$/;
const model = 'Qwen/Qwen3-TTS-12Hz-1.7B-Base';
const license = 'https://creativecommons.org/publicdomain/zero/1.0/';
const digest = value => createHash('sha256').update(value).digest('hex');
const maxCodes = 50; // Of each kind, per account.
const random = size => randomBytes(size).toString('hex');
const fail = (status, message) => Object.assign(new Error(message), { status });
const workerRoot = new URL('./colab/', import.meta.url);
const narrationFiles = {
  'launcher.py': new URL('launcher.py', workerRoot),
  'worker.py': new URL('worker.py', workerRoot),
  'renderer.py': new URL('./scripts/narrate.py', import.meta.url),
};

export function createNarrationQueue({ db, root, data, reference, origin, json, body, files = narrationFiles }) {
  const worker = workerFiles('worker.py', files);
  db.exec(`
    CREATE TABLE IF NOT EXISTS narration_admin (
      account INTEGER PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS narration_job (
      slug TEXT PRIMARY KEY, owner INTEGER REFERENCES account(id) ON DELETE SET NULL,
      worker TEXT, grant TEXT, lease TEXT UNIQUE, lease_until INTEGER NOT NULL DEFAULT 0,
      source_hash TEXT, reference_hash TEXT, upload TEXT, bytes INTEGER, total_bytes INTEGER,
      manifest TEXT, submitted INTEGER, published INTEGER
    );
  `);
  // An account may have several codes. The tables first held one each; its codes are kept.
  for (const table of ['narration_grant', 'background_grant']) {
    const key = db.prepare(`PRAGMA table_info(${table})`).all().find(column => column.pk)?.name;
    if (key === 'digest') continue;
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE ${table}_new (
        account INTEGER NOT NULL REFERENCES account(id) ON DELETE CASCADE,
        digest TEXT NOT NULL PRIMARY KEY, expires INTEGER NOT NULL
      );
      ${key ? `INSERT INTO ${table}_new SELECT account, digest, expires FROM ${table}; DROP TABLE ${table};` : ''}
      ALTER TABLE ${table}_new RENAME TO ${table};
      CREATE INDEX ${table}_account ON ${table}(account);
      COMMIT;`);
  }
  const columns = new Set(db.prepare('PRAGMA table_info(narration_job)').all().map(column => column.name));
  for (const [name, type] of [['heartbeat_at', 'INTEGER'], ['progress_at', 'INTEGER'], ['phase', 'TEXT'], ['segments_done', 'INTEGER'], ['segments_total', 'INTEGER']]) {
    if (!columns.has(name)) db.exec(`ALTER TABLE narration_job ADD COLUMN ${name} ${type}`);
  }
  db.prepare('UPDATE narration_job SET heartbeat_at = lease_until - ? WHERE heartbeat_at IS NULL AND lease_until > 0 AND submitted IS NULL').run(leaseTime);
  const stage = join(data, 'narration-staging');
  const audioDir = join(root, 'audio');
  const sourcePath = slug => join(root, 'library', 'sermons', `${slug}.json`);
  const getJob = db.prepare('SELECT * FROM narration_job WHERE slug = ?');
  const hasAdmin = db.prepare('SELECT 1 FROM narration_admin WHERE account = ?');
  const isAdmin = account => Boolean(account && hasAdmin.get(account.id));
  const findGrant = db.prepare('SELECT account, digest, expires FROM narration_grant WHERE digest = ? AND expires > ?');
  const findBackground = db.prepare('SELECT account, digest, expires FROM background_grant WHERE digest = ? AND expires > ?');
  const activeForWorker = db.prepare('SELECT * FROM narration_job WHERE grant = ? AND worker = ? AND submitted IS NULL AND lease_until > ?');
  const countLeases = db.prepare('SELECT count(*) AS count FROM narration_job WHERE owner = ? AND submitted IS NULL AND lease_until > ?');
  const reserve = db.prepare(`
    INSERT INTO narration_job(slug, owner, worker, grant, lease, lease_until, source_hash, reference_hash, heartbeat_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET owner=excluded.owner, worker=excluded.worker, grant=excluded.grant,
      lease=excluded.lease, lease_until=excluded.lease_until, source_hash=excluded.source_hash,
      reference_hash=excluded.reference_hash, heartbeat_at=excluded.heartbeat_at, progress_at=NULL,
      phase=NULL, segments_done=NULL, segments_total=NULL, upload=NULL, bytes=NULL, total_bytes=NULL`);
  const releaseGrant = db.prepare('UPDATE narration_job SET lease_until = 0 WHERE owner = ? AND submitted IS NULL');
  const uploads = new Set();
  const enabled = () => Boolean(reference && existsSync(reference) && origin);
  const removeDraft = id => id && unlink(join(stage, `${id}.mp3`)).catch(error => {
    if (error.code !== 'ENOENT') console.error('Could not clean narration staging file', error.code);
  });

  function withdraw(account) {
    db.prepare('DELETE FROM narration_grant WHERE account = ?').run(account);
    releaseGrant.run(account);
  }

  const revokeBackground = account => db.prepare('DELETE FROM background_grant WHERE account = ?').run(account);

  function revoke(account) {
    withdraw(account);
    revokeBackground(account);
  }

  // A new code leaves the earlier ones, and the workers that use them, alone.
  function add(table, account, lifetime) {
    const now = Date.now();
    db.prepare(`DELETE FROM ${table} WHERE expires <= ?`).run(now);
    if (db.prepare(`SELECT count(*) AS count FROM ${table} WHERE account = ?`).get(account.id).count >= maxCodes) {
      throw fail(429, `You have ${maxCodes} worker codes in use. Use one of those, or revoke them first.`);
    }
    const code = `nw_${random(32)}`;
    db.prepare(`INSERT INTO ${table} (account, digest, expires) VALUES (?, ?, ?)`).run(account.id, digest(code), now + lifetime);
    return { code, expires: now + lifetime };
  }

  // Admits narration and translation workers alike.
  const issue = account => add('narration_grant', account, 48 * hour);

  // An administrator's code for unattended computers. It outlives the ordinary one and admits translation workers only.
  const issueBackground = account => add('background_grant', account, 365 * 24 * hour);

  // Translation workers may also come without an account. They make up their own identity, "an_" and 64
  // hexadecimal digits, which only keeps their leases apart. translation-queue.mjs limits what they can do.
  function authorize(request, background = false) {
    const anonymous = background && /^Bearer (an_[a-f0-9]{64})$/.exec(request.headers.authorization || '')?.[1];
    if (anonymous) return { account: null, digest: `anon:${digest(anonymous)}`, anonymous: true };
    const token = /^Bearer (nw_[a-f0-9]{64})$/.exec(request.headers.authorization || '')?.[1];
    const grant = token && (findGrant.get(digest(token), Date.now()) || (background && findBackground.get(digest(token), Date.now())));
    if (!grant) throw fail(401, 'Get a current worker code from your account');
    return grant;
  }

  function leaseFor(slug, request, grant, allowSubmitted = false) {
    const job = getJob.get(slug);
    if (!findGrant.get(grant.digest, Date.now()) || !job || !job.lease || job.grant !== grant.digest ||
        job.owner !== grant.account || request.headers['x-narration-lease'] !== job.lease ||
        (job.submitted ? !allowSubmitted : job.lease_until <= Date.now())) {
      throw fail(409, 'This worker no longer holds the job');
    }
    return job;
  }

  function describe(job) {
    return { slug: job.slug, lease: job.lease, sourceHash: job.source_hash, referenceHash: job.reference_hash };
  }

  async function claim(grant, worker, skip = []) {
    if (typeof worker !== 'string' || !/^[a-f0-9]{32}$/.test(worker)) throw fail(400, 'Invalid worker identifier');
    if (!Array.isArray(skip) || skip.length > 100 || skip.some(slug => !validNarrationSlug(slug))) throw fail(400, 'Invalid skipped jobs');
    const skipped = new Set(skip);
    const [catalog, files, voice] = await Promise.all([
      readFile(join(root, 'library', 'catalog.json')).then(JSON.parse),
      readdir(audioDir).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error)),
      readFile(reference),
    ]);
    const source = new Set(files);
    const pending = catalog.items
      .filter(item => validNarrationSlug(item.id) && !item.linkOnly && !skipped.has(item.id) &&
        !(source.has(`${item.id}.mp3`) && source.has(`${item.id}.json`)))
      .sort((a, b) => (Number(b.words) || 0) - (Number(a.words) || 0));
    const now = Date.now();
    const oldUploads = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!findGrant.get(grant.digest, now)) throw fail(401, 'Worker code expired');
      const existing = activeForWorker.get(grant.digest, worker, now);
      if (existing) {
        db.exec('COMMIT');
        return { job: describe(existing), remaining: pending.length };
      }
      if (countLeases.get(grant.account, now).count >= 16) throw fail(429, 'This account has 16 active workers');
      let remaining = 0;
      let job = null;
      for (const item of pending) {
        const prev = getJob.get(item.id);
        if (prev?.submitted || prev?.published) continue;
        if (!existsSync(sourcePath(item.id))) continue;
        remaining++;
        if (job || (prev?.owner !== null && prev?.lease_until > now)) continue;
        const sourceHash = digest(readFileSync(sourcePath(item.id)));
        reserve.run(item.id, grant.account, worker, grant.digest, random(24), now + leaseTime, sourceHash, digest(voice), now);
        if (prev?.upload) oldUploads.push(prev.upload);
        job = describe(getJob.get(item.id));
      }
      db.exec('COMMIT');
      for (const upload of oldUploads) void removeDraft(upload);
      return { job, remaining };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  async function receiveAudio(request, slug, grant) {
    const current = leaseFor(slug, request, grant);
    const length = Number(request.headers['content-length']);
    const offset = Number(request.headers['x-narration-offset']);
    const total = Number(request.headers['x-narration-size']);
    if (!Number.isSafeInteger(length) || length < 1 || length > maxChunkBytes ||
        !Number.isSafeInteger(total) || total < 4 || total > maxAudioBytes ||
        !Number.isSafeInteger(offset) || offset < 0 || offset + length > total ||
        (offset === 0 && length < 4)) throw fail(413, 'Invalid MP3 size');
    if (request.headers['content-type'] !== 'audio/mpeg') throw fail(415, 'Expected an MP3');
    const received = current.bytes ?? 0;
    if (current.total_bytes !== null && current.total_bytes !== total) throw fail(409, 'Upload size changed');
    if (offset + length <= received) {
      for await (const _ of request) { /* Consume a retried chunk without appending it twice. */ }
      return { received };
    }
    if (offset !== received) throw fail(409, 'Upload chunks arrived out of order');
    if (uploads.has(current.lease)) throw fail(409, 'Upload already in progress');
    uploads.add(current.lease);
    const id = current.upload ?? random(24);
    const chunkId = random(24);
    const chunkPath = join(stage, `${chunkId}.mp3`);
    const target = join(stage, `${id}.mp3`);
    let wroteTarget = false;
    try {
      await mkdir(stage, { recursive: true, mode: 0o700 });
      let size = 0;
      let first = Buffer.alloc(0);
      await pipeline(request, new Transform({
        transform(chunk, _, callback) {
          size += chunk.length;
          if (size > length) return callback(fail(413, 'Invalid MP3 size'));
          if (first.length < 4) first = Buffer.concat([first, chunk.subarray(0, 4 - first.length)]);
          callback(null, chunk);
        },
      }), createWriteStream(chunkPath, { flags: 'wx', mode: 0o600 }));
      if (size !== length || (offset === 0 &&
          !(first.toString('ascii', 0, 3) === 'ID3' || (first[0] === 0xff && (first[1] & 0xe0) === 0xe0)))) {
        throw fail(400, 'Invalid MP3');
      }
      leaseFor(slug, request, grant);
      if (offset === 0) {
        await rename(chunkPath, target);
        wroteTarget = true;
      } else {
        const info = await stat(target);
        if (info.size < offset) throw fail(409, 'Staged audio was truncated');
        // A restart may have interrupted an append before SQLite recorded it.
        await truncate(target, offset);
        wroteTarget = true;
        await pipeline(createReadStream(chunkPath), createWriteStream(target, { flags: 'a' }));
      }
      leaseFor(slug, request, grant);
      db.prepare("UPDATE narration_job SET upload = ?, bytes = ?, total_bytes = ?, phase = 'uploading', progress_at = ? WHERE slug = ?")
        .run(id, offset + length, total, Date.now(), slug);
      return { received: offset + length };
    } catch (error) {
      if (wroteTarget) {
        if (offset === 0) await removeDraft(id);
        else await truncate(target, offset).catch(() => {});
      }
      throw error;
    } finally {
      uploads.delete(current.lease);
      await removeDraft(chunkId);
    }
  }

  async function complete(request, slug, grant) {
    const input = await body(request);
    const job = leaseFor(slug, request, grant, true);
    if (job.submitted) return { submitted: true };
    if (!job.upload || job.bytes !== job.total_bytes || uploads.has(job.lease)) throw fail(409, 'Finish uploading the MP3 first');
    const [source, voice, audioHash] = await Promise.all([
      readFile(sourcePath(slug)), readFile(reference), sha256File(join(stage, `${job.upload}.mp3`)),
    ]);
    const latest = leaseFor(slug, request, grant, true);
    if (latest.submitted) return { submitted: true };
    if (uploads.has(latest.lease) || latest.upload !== job.upload) throw fail(409, 'Upload changed; retry submission');
    const anchors = new Set(JSON.parse(source).blocks.map(block => block.id));
    let previous = -1;
    const seen = new Set();
    if (!input || input.id !== slug || input.model !== model || input.excerpt !== false ||
        input.sourceHash !== latest.source_hash || digest(source) !== latest.source_hash ||
        input.referenceHash !== latest.reference_hash || digest(voice) !== latest.reference_hash ||
        input.audioHash !== audioHash || input.bytes !== latest.bytes ||
        typeof input.edition !== 'string' || !/^[a-f0-9]{20}$/.test(input.edition) ||
        !Number.isFinite(input.seconds) || input.seconds <= 0 || input.seconds > 8 * 3600 ||
        !Array.isArray(input.paragraphs) || !input.paragraphs.length ||
        !input.paragraphs.every(row => {
          if (!row || typeof row.anchor !== 'string' || !anchors.has(row.anchor) || seen.has(row.anchor) ||
              !Number.isFinite(row.seconds) || row.seconds < 0 || row.seconds >= input.seconds || row.seconds <= previous) return false;
          previous = row.seconds;
          seen.add(row.anchor);
          return true;
        })) throw fail(400, 'Narration metadata does not match the job');
    const manifest = {
      id: slug, edition: input.edition, seconds: input.seconds, bytes: latest.bytes, sourceHash: latest.source_hash,
      audioHash, model, voiceDesign: 'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign', referenceHash: latest.reference_hash,
      paragraphs: input.paragraphs.map(({ anchor, seconds }) => ({ anchor, seconds })), excerpt: false, draft: true,
      credit: "AI narration inspired by accounts of Spurgeon's preaching. CC0 1.0 Universal.", license,
    };
    db.prepare('UPDATE narration_job SET submitted = ?, manifest = ?, lease_until = 0 WHERE slug = ?')
      .run(Date.now(), JSON.stringify(manifest), slug);
    return { submitted: true };
  }

  async function adminStatus() {
    const [catalog, files] = await Promise.all([
      readFile(join(root, 'library', 'catalog.json')).then(JSON.parse),
      readdir(audioDir).catch(error => { if (error.code === 'ENOENT') return []; throw error; }),
    ]);
    const available = new Set(files);
    const jobs = new Map(db.prepare('SELECT slug, owner, lease_until, heartbeat_at, progress_at, phase, segments_done, segments_total, bytes, total_bytes, submitted, published FROM narration_job').all().map(row => [row.slug, row]));
    const now = Date.now();
    const rows = [];
    const counts = { queued: 0, active: 0, stalled: 0, review: 0, published: 0 };
    for (const { id, title, linkOnly } of catalog.items) {
      if (!validNarrationSlug(id) || linkOnly) continue;
      const job = jobs.get(id);
      const onSite = available.has(`${id}.mp3`) && available.has(`${id}.json`);
      if (onSite && !job) continue;
      const heartbeat = job?.heartbeat_at ?? null;
      const active = job?.owner != null && job.lease_until > now;
      const stalled = active && heartbeat !== null && now - heartbeat >= staleHeartbeat;
      const state = onSite || job?.published ? 'published' : job?.submitted ? 'review' :
        stalled ? 'stalled' : active ? 'active' : 'queued';
      counts[state]++;
      rows.push({
        slug: id, title, state, heartbeatAt: heartbeat, phase: job?.phase ?? null,
        leaseExpired: Boolean(job && job.lease_until > 0 && job.lease_until <= now && !job.submitted),
        progressAt: job?.progress_at ?? null,
        progressLate: Boolean(active && job.progress_at !== null && now - job.progress_at >= staleProgress),
        segmentsDone: job?.segments_done ?? null, segmentsTotal: job?.segments_total ?? null,
        bytes: job?.bytes ?? null, totalBytes: job?.total_bytes ?? null, submittedAt: job?.submitted ?? null,
      });
    }
    const order = ['stalled', 'active', 'review', 'queued', 'published'];
    rows.sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state));
    return { checkedAt: now, counts, rows };
  }

  function renew(job, input) {
    const now = Date.now();
    const phase = job.bytes > 0 ? 'uploading' : phases.has(input?.phase) ? input.phase : job.phase;
    const validSegments = phase === 'rendering' && Number.isSafeInteger(input?.segmentsTotal) &&
      Number.isSafeInteger(input.segmentsDone) && input.segmentsTotal > 0 && input.segmentsTotal <= 20000 &&
      input.segmentsDone >= 0 && input.segmentsDone <= input.segmentsTotal;
    const done = validSegments ? input.segmentsDone : job.segments_done;
    const total = validSegments ? input.segmentsTotal : job.segments_total;
    const changed = phase !== job.phase || done !== job.segments_done || total !== job.segments_total;
    db.prepare('UPDATE narration_job SET lease_until = ?, heartbeat_at = ?, phase = ?, progress_at = ?, segments_done = ?, segments_total = ? WHERE slug = ?')
      .run(now + leaseTime, now, phase, changed ? now : job.progress_at, done, total, job.slug);
  }

  async function handle(request, response, path, account) {
    const route = path.slice('/api/narration/'.length);
    if (route === 'availability' && request.method === 'GET') return json(response, 200, { enabled: enabled(), admin: isAdmin(account) });
    if (route === 'admin/status') {
      if (!account) throw fail(401, 'Sign in as an administrator');
      if (!isAdmin(account)) throw fail(403, 'Administrator access required');
      if (request.method !== 'GET') throw fail(405, 'Method unavailable');
      return json(response, 200, await adminStatus());
    }
    if (!enabled()) return json(response, 503, { error: 'Narration workers are unavailable' });
    if (route === 'notebook' || route === 'code' || route === 'revoke') {
      if (!account) throw fail(401, 'Sign in to contribute');
      if (route === 'notebook' && request.method === 'GET') {
        const notebook = JSON.parse(await readFile(new URL('spurgeon-worker.ipynb', workerRoot)));
        notebook.cells[1].source[0] = `SITE = ${JSON.stringify(origin)}\n`;
        return response.writeHead(200, {
          'Content-Type': 'application/x-ipynb+json',
          'Content-Disposition': 'attachment; filename="spurgeon-account-linked-worker.ipynb"',
          'Cache-Control': 'no-store',
        }).end(JSON.stringify(notebook));
      }
      if (request.method !== 'POST' || route === 'notebook') throw fail(405, 'Method unavailable');
      await body(request);
      if (route === 'revoke') {
        revoke(account.id);
        return json(response, 200, { revoked: true });
      }
      return json(response, 201, issue(account));
    }

    const grant = authorize(request);
    if (await worker.handle(request, response, route)) return;
    if (route === 'reference' && request.method === 'GET') {
      return response.writeHead(200, { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' }).end(await readFile(reference));
    }
    if (route === 'claim' && request.method === 'POST') {
      const input = await body(request);
      const update = await worker.update(input?.version);
      if (update) return json(response, 200, { update, job: null });
      return json(response, 200, await claim(grant, input?.worker, input?.skip));
    }
    const match = /^jobs\/([a-z0-9-]{1,180})\/(heartbeat|release|audio|complete)$/.exec(route);
    if (!match) return json(response, 404, { error: 'Not found' });
    const [, slug, operation] = match;
    if (operation === 'audio' && request.method === 'PUT') return json(response, 200, await receiveAudio(request, slug, grant));
    if (request.method !== 'POST' || operation === 'audio') throw fail(405, 'Method unavailable');
    if (operation === 'complete') return json(response, 200, await complete(request, slug, grant));
    const input = await body(request);
    const job = leaseFor(slug, request, grant);
    if (operation === 'heartbeat') renew(job, input);
    else db.prepare('UPDATE narration_job SET lease_until = 0 WHERE slug = ?').run(job.slug);
    return json(response, 200, { ok: true });
  }

  return { handle, revoke, issue, revokeCodes: withdraw, issueBackground, revokeBackground, authorize, isAdmin };
}

export async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export const validNarrationSlug = value => typeof value === 'string' && slugPattern.test(value);
