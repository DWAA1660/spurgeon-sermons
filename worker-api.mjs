import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';

const MAX_AUDIO_BYTES = 100 * 1024 * 1024;
const MAX_JSON_BYTES = 512 * 1024;
const HEARTBEAT_TTL_MS = 15 * 60 * 1000;
const slugPattern = /^[a-z0-9-]+$/;
const sha256Pattern = /^[a-f0-9]{64}$/i;

function json(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(payload));
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

function digestHex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function fileSha256(path) {
  return new Promise((resolve, reject) => {
    const hasher = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', chunk => hasher.update(chunk));
    stream.on('end', () => resolve(hasher.digest('hex')));
    stream.on('error', reject);
  });
}

async function readJsonBody(request, limit) {
  let length = 0;
  const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) throw Object.assign(new Error('Request is too large'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Invalid JSON'), { status: 400 });
  }
}

export function createWorkerApi({ root, narrationWork, token, db = null, dataDir = null, backupManager = null, isAdminEmail = null }) {
  const expectedDigest = token ? digest(token) : null;
  const heartbeats = new Map();
  const patchLeases = new Map(); // slug -> { worker, expiresAt }
  const PATCH_LEASE_MS = 15 * 60 * 1000;
  const patchFailures = new Map(); // slug -> community failure count
  const patchWorkerStats = new Map(); // worker label -> { repaired, errors, lastSeen, current }
  const patchCompletions = []; // timestamps of recent completed repairs, for the hourly rate

  let patchStatsLoaded = false;
  async function loadPatchStats() {
    if (patchStatsLoaded || !dataDir) return;
    patchStatsLoaded = true;
    try {
      const saved = JSON.parse(await readFile(join(dataDir, 'patch-status.json'), 'utf8'));
      for (const [name, row] of Object.entries(saved.workers || {})) {
        if (!patchWorkerStats.has(name)) patchWorkerStats.set(name, { repaired: 0, errors: 0, lastSeen: 0, current: null, ...row });
      }
      const recent = Array.isArray(saved.recentRepairs) ? saved.recentRepairs.filter(Number.isFinite) : [];
      patchCompletions.unshift(...recent.filter(t => !patchCompletions.includes(t)));
      patchCompletions.sort((a, b) => a - b);
    } catch {}
  }

  function noteWorker(name, change) {
    const key = String(name || 'unknown').slice(0, 64);
    const row = patchWorkerStats.get(key) || { repaired: 0, errors: 0, lastSeen: 0, current: null };
    Object.assign(row, change(row), { lastSeen: Date.now() });
    patchWorkerStats.set(key, row);
  }

  // Whole-campaign totals from the published manifests themselves (paragraphsPatched is
  // cumulative), cached briefly because it reads every manifest.
  let repairScan = { at: 0, sermons: new Map(), pending: null };
  async function scanRepairedManifests() {
    const now = Date.now();
    if (now - repairScan.at < 2 * 60 * 1000) return repairScan.sermons;
    if (repairScan.pending) return repairScan.pending;
    repairScan.pending = (async () => {
      const audioDir = join(root, 'audio');
      const names = (await readdir(audioDir).catch(() => [])).filter(n => n.endsWith('.json'));
      const sermons = new Map();
      for (let i = 0; i < names.length; i += 64) {
        await Promise.all(names.slice(i, i + 64).map(async name => {
          try {
            const meta = JSON.parse(await readFile(join(audioDir, name), 'utf8'));
            if (Array.isArray(meta.paragraphsPatched) && meta.paragraphsPatched.length) {
              sermons.set(name.slice(0, -5), meta.paragraphsPatched.length);
            }
          } catch {}
        }));
      }
      repairScan = { at: Date.now(), sermons, pending: null };
      return sermons;
    })();
    try { return await repairScan.pending; } finally { repairScan.pending = null; }
  }

  // Live progress for the admin page, read from the queue itself rather than counters that
  // reset whenever more work is queued.
  async function patchProgress() {
    await loadPatchStats();
    const now = Date.now();
    for (const [k, lease] of patchLeases) if (lease.expiresAt <= now) patchLeases.delete(k);
    while (patchCompletions.length && patchCompletions[0] < now - 24 * 3600 * 1000) patchCompletions.shift();
    const q = await readPatchQueue();
    const items = q.items.filter(it => it?.slug && Array.isArray(it.anchors) && it.anchors.length);
    const inProgress = [...patchLeases.entries()].map(([slug, lease]) => ({
      slug, worker: lease.worker, anchors: lease.anchors || [], since: lease.expiresAt - PATCH_LEASE_MS,
    }));
    const workers = [...patchWorkerStats.entries()]
      .map(([worker, row]) => ({ worker, ...row, active: now - row.lastSeen < 20 * 60 * 1000 }))
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .slice(0, 60);
    const perHour = patchCompletions.filter(t => t > now - 3600 * 1000).length;
    const repaired = await scanRepairedManifests();
    const queuedSlugs = new Set(items.map(it => it.slug));
    let finishedSermons = 0;
    let repairedParagraphs = 0;
    for (const [slug, count] of repaired) {
      repairedParagraphs += count;
      if (!queuedSlugs.has(slug)) finishedSermons += 1;
    }
    const overall = {
      finishedSermons,
      totalSermons: finishedSermons + items.length,
      repairedParagraphs,
      remainingParagraphs: items.reduce((n, it) => n + it.anchors.length, 0),
      countedAt: repairScan.at || now,
    };
    const waiting = Math.max(0, items.length - inProgress.length);
    return {
      remainingSermons: items.length,
      remainingAnchors: items.reduce((n, it) => n + it.anchors.length, 0),
      waiting,
      inProgress,
      repairedLastHour: perHour,
      repairedLastDay: patchCompletions.length,
      overall,
      etaHours: perHour ? Math.round((items.length / perHour) * 10) / 10 : null,
      activeWorkers: workers.filter(w => w.active).length,
      workers,
    };
  }
  const MAX_COMMUNITY_PATCH_FAILURES = 3;
  const findVolunteer = db?.prepare('SELECT volunteer_token.id, volunteer_token.account, volunteer_token.label, volunteer_token.sermons_done, account.email FROM volunteer_token JOIN account ON account.id = volunteer_token.account WHERE volunteer_token.token_hash = ? AND volunteer_token.revoked = 0');
  const touchVolunteer = db?.prepare('UPDATE volunteer_token SET last_seen_at = ? WHERE id = ?');
  const creditVolunteer = db?.prepare('UPDATE volunteer_token SET sermons_done = sermons_done + 1, last_seen_at = ? WHERE id = ?');

  // Admin tokens and admin-account volunteer tokens are trusted patchers. Community volunteer
  // tokens may also patch, but only the slug they currently lease, and their uploads must pass
  // the manifest sanity checks below before anything replaces the live audio.
  function isPatchAdmin(auth) {
    if (!auth) return false;
    if (auth.kind === 'admin') return true;
    return Boolean(auth.email && typeof isAdminEmail === 'function' && isAdminEmail(auth.email));
  }

  function isPatchAuthorized(auth) {
    return Boolean(auth && (auth.kind === 'admin' || auth.kind === 'volunteer'));
  }

  function leaseOwner(auth) {
    return auth.kind === 'volunteer' ? `v${auth.id}` : 'admin';
  }

  function holdsLease(auth, slug) {
    if (isPatchAdmin(auth)) return true;
    const lease = patchLeases.get(slug);
    if (!lease || lease.expiresAt <= Date.now()) {
      // Leases live in memory, so a server restart forgets them while workers are still busy.
      // A worker finishing a job nobody else holds keeps it rather than losing its work.
      patchLeases.set(slug, { worker: auth.label || 'volunteer', owner: leaseOwner(auth), anchors: lease?.anchors, expiresAt: Date.now() + PATCH_LEASE_MS });
      return true;
    }
    return lease.owner === leaseOwner(auth);
  }

  function stagedPatchPath(audioDir, slug) {
    // Deliberately not ending in .mp3 so catalog and verification scans ignore it.
    return join(audioDir, `${slug}.mp3.patch-staged`);
  }

  async function checkCommunityPatch(audioDir, slug, record) {
    let current;
    try {
      current = JSON.parse(await readFile(join(audioDir, `${slug}.json`), 'utf8'));
    } catch {
      return 'Sermon has no published audio to patch';
    }
    const anchors = list => (Array.isArray(list) ? list.map(p => p?.anchor).join(',') : '');
    if (!Array.isArray(record.paragraphs) || anchors(record.paragraphs) !== anchors(current.paragraphs)) {
      return 'Patched manifest must keep the same paragraph anchors';
    }
    if (current.referenceHash && record.referenceHash !== current.referenceHash) {
      return 'Patched manifest must keep the narrator reference';
    }
    const before = Number(current.seconds) || 0;
    const after = Number(record.seconds) || 0;
    if (!(after > 0) || Math.abs(after - before) > Math.max(120, before * 0.25)) {
      return 'Patched audio length changed too much';
    }
    let last = -1;
    for (const p of record.paragraphs) {
      const s = Number(p?.seconds);
      if (!Number.isFinite(s) || s < last || s > after + 1) return 'Patched paragraph timestamps are invalid';
      last = s;
    }
    return null;
  }

  async function readPatchQueue() {
    if (!dataDir) return { items: [], total: 0 };
    try {
      const raw = JSON.parse(await readFile(join(dataDir, 'patch-request.json'), 'utf8'));
      const items = Array.isArray(raw?.items) ? raw.items : [];
      return { ...raw, items };
    } catch {
      return { items: [] };
    }
  }

  async function writePatchQueue(payload) {
    if (!dataDir) return;
    const reqPath = join(dataDir, 'patch-request.json');
    const staged = join(dataDir, `patch-request.${randomBytes(6).toString('hex')}.tmp`);
    await writeFile(staged, JSON.stringify(payload, null, 2), 'utf8');
    await rename(staged, reqPath);
  }

  // Many workers finish jobs every few seconds while the admin may be queueing more, so every
  // read-modify-write of the queue and status files runs one at a time.
  let patchQueueChain = Promise.resolve();
  function serialize(task) {
    const run = patchQueueChain.then(task, task);
    patchQueueChain = run.catch(() => {});
    return run;
  }

  function mutatePatchQueue(mutator) {
    return serialize(async () => {
      const q = await readPatchQueue();
      const next = await mutator(q);
      if (next) await writePatchQueue(next);
      return next || q;
    });
  }

  // Remove the anchors a worker just handled; anchors the admin added meanwhile stay queued.
  function withoutHandled(items, slug, handled) {
    const done = new Set(handled || []);
    return items.flatMap(it => {
      if (it?.slug !== slug) return [it];
      if (!done.size) return [];
      const left = (it.anchors || []).filter(a => !done.has(a));
      return left.length ? [{ ...it, anchors: left }] : [];
    });
  }

  function updatePatchStatus(mutator) {
    return serialize(() => writePatchStatus(mutator));
  }

  async function writePatchStatus(mutator) {
    if (!dataDir) return null;
    await loadPatchStats();
    const statusPath = join(dataDir, 'patch-status.json');
    let cur = { running: false, startedAt: Date.now(), finishedAt: null, total: 0, processed: 0, patched: 0, errors: 0, current: null, log: [] };
    try {
      cur = { ...cur, ...JSON.parse(await readFile(statusPath, 'utf8')) };
    } catch {}
    mutator(cur);
    if (Array.isArray(cur.log) && cur.log.length > 60) cur.log = cur.log.slice(-60);
    const dayAgo = Date.now() - 24 * 3600 * 1000;
    cur.recentRepairs = patchCompletions.filter(t => t > dayAgo).slice(-5000);
    cur.workers = Object.fromEntries([...patchWorkerStats.entries()]
      .sort((a, b) => b[1].lastSeen - a[1].lastSeen).slice(0, 200));
    const staged = join(dataDir, `patch-status.${randomBytes(6).toString('hex')}.tmp`);
    await writeFile(staged, JSON.stringify(cur, null, 2), 'utf8');
    await rename(staged, statusPath);
    return cur;
  }

  function authenticate(request) {
    const header = request.headers.authorization || '';
    if (!header.startsWith('Bearer ')) return null;
    const supplied = header.slice(7).trim();
    if (!supplied) return null;
    if (expectedDigest && timingSafeEqual(digest(supplied), expectedDigest)) {
      return { kind: 'admin' };
    }
    if (findVolunteer) {
      const row = findVolunteer.get(digestHex(supplied));
      if (row) return { kind: 'volunteer', id: row.id, account: row.account, email: row.email, label: row.label };
    }
    return null;
  }

  function activeWorkers(now = Date.now()) {
    const list = [];
    for (const [key, entry] of heartbeats) {
      if (now - entry.updatedAt > HEARTBEAT_TTL_MS) {
        heartbeats.delete(key);
        continue;
      }
      list.push({ instance: key, ...entry });
    }
    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async function handle(request, response, path) {
    if (!expectedDigest) return json(response, 503, { error: 'Worker API is not configured' });

    if (path === '/api/worker/enroll' && request.method === 'POST') {
      const input = await readJsonBody(request, 4096);
      const nonce = typeof input?.nonce === 'string' ? input.nonce.trim() : '';
      if (!/^[a-f0-9]{32,64}$/.test(nonce)) return json(response, 401, { error: 'Invalid enrollment code' });
      const batchPath = join(narrationWork, `enroll-batch-${nonce}`);
      const batchInfo = await stat(batchPath).catch(() => null);
      if (batchInfo?.isFile()) {
        if (Date.now() - batchInfo.mtimeMs > 20 * 60 * 1000) {
          await unlink(batchPath).catch(() => {});
          return json(response, 401, { error: 'Enrollment code expired or invalid' });
        }
        const customToken = (await readFile(batchPath, 'utf8')).trim();
        return json(response, 200, { token: customToken || token });
      }
      const noncePath = join(narrationWork, `enroll-${nonce}`);
      const info = await stat(noncePath).catch(() => null);
      if (!info?.isFile() || Date.now() - info.mtimeMs > 15 * 60 * 1000) {
        if (info?.isFile()) await unlink(noncePath).catch(() => {});
        return json(response, 401, { error: 'Enrollment code expired or invalid' });
      }
      const customToken = (await readFile(noncePath, 'utf8')).trim();
      await unlink(noncePath);
      return json(response, 200, { token: customToken || token });
    }

    const auth = authenticate(request);
    if (!auth) return json(response, 401, { error: 'Unauthorized' });

    if (path === '/api/worker/reference.wav' && (request.method === 'GET' || request.method === 'HEAD')) {
      const refPath = join(narrationWork, 'narration', 'narrator-reference.wav');
      const info = await stat(refPath).catch(() => null);
      if (!info?.isFile()) return json(response, 404, { error: 'Reference audio not found' });
      const sha = await fileSha256(refPath);
      response.writeHead(200, {
        'Content-Type': 'audio/wav',
        'Content-Length': info.size,
        'Cache-Control': 'no-store',
        'X-Reference-Sha256': sha,
      });
      if (request.method === 'HEAD') return response.end();
      const stream = createReadStream(refPath);
      response.on('close', () => stream.destroy());
      stream.on('error', () => response.destroy());
      return stream.pipe(response);
    }

    if (path === '/api/worker/completed' && request.method === 'GET') {
      const audioDir = join(root, 'audio');
      const names = await readdir(audioDir).catch(() => []);
      const set = new Set(names);
      const completed = [];
      for (const name of names) {
        if (!name.endsWith('.mp3') || name.endsWith('.preview.mp3')) continue;
        const slug = name.slice(0, -4);
        if (slugPattern.test(slug) && set.has(`${slug}.json`)) completed.push(slug);
      }
      completed.sort();
      return json(response, 200, { completed, workers: activeWorkers() });
    }

    if (path === '/api/worker/heartbeat' && request.method === 'POST') {
      const input = await readJsonBody(request, 16384);
      const worker = typeof input?.worker === 'string' ? input.worker.trim().slice(0, 64) : '';
      const rawInstance = typeof input?.instance === 'string' ? input.instance.trim().slice(0, 80) : '';
      const slug = typeof input?.slug === 'string' ? input.slug.trim() : '';
      const done = Number(input?.done);
      const total = Number(input?.total);
      if (!worker || !slugPattern.test(slug) || !Number.isSafeInteger(done) || done < 0 || !Number.isSafeInteger(total) || total < 1) {
        return json(response, 400, { error: 'Invalid heartbeat payload' });
      }
      const ip = String(request.headers['x-forwarded-for'] || request.socket.remoteAddress || '').split(',')[0].trim();
      const key = rawInstance || (auth.kind === 'volunteer' ? `${worker}#v${auth.id}@${ip}` : `${worker}@${ip}`);
      let displayName = worker;
      if (auth.kind === 'volunteer' && auth.email) {
        const handle = auth.email.split('@')[0].slice(0, 24);
        if (!worker.toLowerCase().startsWith(handle.toLowerCase())) {
          displayName = `${handle} · ${worker}`;
        }
      }
      const repairLease = patchLeases.get(slug);
      if (repairLease) {
        // A paragraph-repair worker reporting progress: keep its lease, not a narration job.
        repairLease.expiresAt = Math.max(repairLease.expiresAt, Date.now() + PATCH_LEASE_MS);
        heartbeats.delete(key);
      } else {
        heartbeats.set(key, { worker: displayName, rawWorker: worker, account: auth.email || null, slug, done: Math.min(done, total), total, updatedAt: Date.now() });
      }
      if (auth.kind === 'volunteer') touchVolunteer?.run(Date.now(), auth.id);
      return json(response, 200, { ok: true });
    }

    const audioMatch = /^\/api\/worker\/audio\/([a-z0-9-]+)\.(mp3|json)$/.exec(path);
    if (audioMatch && request.method === 'PUT') {
      const [, slug, ext] = audioMatch;
      const audioDir = join(root, 'audio');
      await mkdir(audioDir, { recursive: true });
      const existingMeta = await stat(join(audioDir, `${slug}.json`)).catch(() => null);
      if (existingMeta?.isFile()) {
        return json(response, 409, { error: 'Sermon audio is already published' });
      }

      if (ext === 'mp3') {
        const expected = String(request.headers['x-audio-sha256'] || '').trim().toLowerCase();
        if (!sha256Pattern.test(expected)) {
          return json(response, 400, { error: 'Missing or invalid X-Audio-Sha256 header' });
        }
        const tempPath = join(audioDir, `${slug}.mp3.upload-${randomBytes(6).toString('hex')}.tmp`);
        const hasher = createHash('sha256');
        let bytes = 0;
        const output = createWriteStream(tempPath);
        try {
          for await (const chunk of request) {
            bytes += chunk.length;
            if (bytes > MAX_AUDIO_BYTES) {
              throw Object.assign(new Error('Audio file exceeds limit'), { status: 413 });
            }
            hasher.update(chunk);
            if (!output.write(chunk)) {
              await new Promise((resolve, reject) => {
                const onDrain = () => { output.off('error', onError); resolve(); };
                const onError = (err) => { output.off('drain', onDrain); reject(err); };
                output.once('drain', onDrain);
                output.once('error', onError);
              });
            }
          }
          await new Promise((resolve, reject) => output.end(error => error ? reject(error) : resolve()));
          const actual = hasher.digest('hex');
          if (actual !== expected) {
            throw Object.assign(new Error('Audio SHA-256 mismatch'), { status: 400 });
          }
          await rename(tempPath, join(audioDir, `${slug}.mp3`));
          return json(response, 200, { ok: true, slug, bytes, sha256: actual });
        } catch (error) {
          output.destroy();
          await unlink(tempPath).catch(() => {});
          throw error;
        }
      }

      const record = await readJsonBody(request, MAX_JSON_BYTES);
      if (!record || record.id !== slug || record.excerpt || !sha256Pattern.test(String(record.audioHash || '')) || !sha256Pattern.test(String(record.sourceHash || ''))) {
        return json(response, 400, { error: 'Invalid sermon audio manifest' });
      }
      const mp3Path = join(audioDir, `${slug}.mp3`);
      const sermonPath = join(root, 'library', 'sermons', `${slug}.json`);
      const [mp3Info, sermonInfo] = await Promise.all([
        stat(mp3Path).catch(() => null),
        stat(sermonPath).catch(() => null),
      ]);
      if (!mp3Info?.isFile()) return json(response, 409, { error: 'Upload MP3 before manifest' });
      if (!sermonInfo?.isFile()) return json(response, 404, { error: 'Sermon text not found on server' });
      const [actualAudioHash, actualSourceHash] = await Promise.all([fileSha256(mp3Path), fileSha256(sermonPath)]);
      if (actualAudioHash !== record.audioHash.toLowerCase()) {
        return json(response, 400, { error: 'Manifest audioHash does not match uploaded MP3' });
      }
      if (actualSourceHash !== record.sourceHash.toLowerCase()) {
        return json(response, 400, { error: 'Manifest sourceHash does not match server sermon text' });
      }
      const tempMeta = join(audioDir, `${slug}.json.upload-${randomBytes(6).toString('hex')}.tmp`);
      await writeFile(tempMeta, JSON.stringify(record, null, 2), 'utf8');
      await rename(tempMeta, join(audioDir, `${slug}.json`));
      if (auth.kind === 'volunteer') creditVolunteer?.run(Date.now(), auth.id);
      for (const [worker, entry] of heartbeats) {
        if (entry.slug === slug) heartbeats.delete(worker);
      }
      return json(response, 200, { ok: true, slug });
    }

    if (path === '/api/worker/patch/queue' && request.method === 'GET') {
      if (!isPatchAuthorized(auth)) return json(response, 403, { error: 'Worker token required for patching' });
      const now = Date.now();
      const q = await readPatchQueue();
      const remaining = q.items.filter(it => {
        const lease = patchLeases.get(it?.slug);
        return it?.slug && !(lease && lease.expiresAt > now);
      }).length;
      return json(response, 200, { remaining, leased: patchLeases.size });
    }

    if (path === '/api/worker/patch/claim' && request.method === 'POST') {
      if (!isPatchAuthorized(auth)) return json(response, 403, { error: 'Worker token required for patching' });
      const input = await readJsonBody(request, 8192).catch(() => ({}));
      let workerName = typeof input?.worker === 'string' && input.worker.trim() ? input.worker.trim().slice(0, 64) : (auth.label || 'colab-patcher');
      if (auth.kind === 'volunteer' && auth.email && !isPatchAdmin(auth)) {
        const handle = auth.email.split('@')[0].slice(0, 24);
        if (!workerName.toLowerCase().startsWith(handle.toLowerCase())) workerName = `${handle} · ${workerName}`.slice(0, 64);
      }
      if (auth.kind === 'volunteer') touchVolunteer?.run(Date.now(), auth.id);
      const now = Date.now();
      for (const [k, lease] of patchLeases) {
        if (lease.expiresAt <= now) patchLeases.delete(k);
      }
      const q = await readPatchQueue();
      const pending = q.items.filter(it => it?.slug && Array.isArray(it.anchors) && it.anchors.length);
      const next = pending.find(it => !patchLeases.has(it.slug));
      if (!next) {
        return json(response, 200, { job: null, remaining: pending.length, leased: patchLeases.size });
      }
      patchLeases.set(next.slug, { worker: workerName, owner: leaseOwner(auth), anchors: [...next.anchors], expiresAt: now + PATCH_LEASE_MS });
      noteWorker(workerName, () => ({ current: next.slug }));
      await updatePatchStatus(st => {
        st.running = true;
        st.finishedAt = null;
        if (!st.total || st.total < pending.length) st.total = pending.length;
        st.current = `${next.slug} (${next.anchors.join(', ')}) via ${workerName}`;
        st.log.push(`[${new Date().toISOString().slice(11, 19)}] Claimed ${next.slug} (${next.anchors.join(', ')}) by ${workerName}`);
      });
      return json(response, 200, {
        job: { slug: next.slug, anchors: next.anchors, backup: q.backup !== false },
        remaining: pending.length,
      });
    }

    if (path === '/api/worker/patch/renew' && request.method === 'POST') {
      if (!isPatchAuthorized(auth)) return json(response, 403, { error: 'Worker token required for patching' });
      const input = await readJsonBody(request, 4096);
      const slug = typeof input?.slug === 'string' ? input.slug.trim() : '';
      if (!slugPattern.test(slug)) return json(response, 400, { error: 'Invalid slug' });
      if (!holdsLease(auth, slug)) {
        return json(response, 409, { error: 'Lease is no longer held by this worker' });
      }
      const lease = patchLeases.get(slug);
      if (!lease) {
        // An admin worker renewing after a restart: give it the lease back.
        patchLeases.set(slug, { worker: auth.label || 'admin worker', owner: leaseOwner(auth), expiresAt: Date.now() + PATCH_LEASE_MS });
      } else {
        lease.expiresAt = Date.now() + PATCH_LEASE_MS;
      }
      if (auth.kind === 'volunteer') touchVolunteer?.run(Date.now(), auth.id);
      return json(response, 200, { ok: true, slug, expiresAt: patchLeases.get(slug).expiresAt });
    }

    if (path === '/api/worker/patch/fail' && request.method === 'POST') {
      if (!isPatchAuthorized(auth)) return json(response, 403, { error: 'Worker token required for patching' });
      const input = await readJsonBody(request, 16384);
      const slug = typeof input?.slug === 'string' ? input.slug.trim() : '';
      const errMsg = typeof input?.error === 'string' ? input.error.slice(0, 300) : 'Unknown patch error';
      if (!slugPattern.test(slug)) return json(response, 400, { error: 'Invalid slug' });
      if (!holdsLease(auth, slug)) return json(response, 409, { error: 'Lease is no longer held by this worker' });
      const failedLease = patchLeases.get(slug);
      if (failedLease) noteWorker(failedLease.worker, row => ({ errors: row.errors + 1, current: null }));
      patchLeases.delete(slug);
      // A community worker's failure only sends the job to the back of the queue so another
      // worker can try it; the job is dropped after three failures, or at once for an admin.
      const failures = (patchFailures.get(slug) || 0) + 1;
      let requeue = false;
      const { items: remainingItems } = await mutatePatchQueue(q => {
        const failedItem = q.items.find(it => it?.slug === slug);
        let items = q.items.filter(it => it?.slug !== slug);
        requeue = Boolean(failedItem) && !isPatchAdmin(auth) && failures < MAX_COMMUNITY_PATCH_FAILURES;
        if (requeue) items = [...items, failedItem];
        return { ...q, items };
      });
      if (requeue) patchFailures.set(slug, failures);
      else patchFailures.delete(slug);
      await updatePatchStatus(st => {
        if (!requeue) st.processed = (st.processed || 0) + 1;
        st.errors = (st.errors || 0) + 1;
        st.log.push(`[${new Date().toISOString().slice(11, 19)}] ${requeue ? `RETRY LATER (${failures}/${MAX_COMMUNITY_PATCH_FAILURES})` : 'ERROR'} ${slug}: ${errMsg}`);
        if (!remainingItems.length && !patchLeases.size) {
          st.running = false;
          st.current = null;
          st.finishedAt = Date.now();
        }
      });
      return json(response, 200, { ok: true, slug });
    }

    const patchAudioMatch = /^\/api\/worker\/patch\/audio\/([a-z0-9-]+)\.(mp3|json)$/.exec(path);
    if (patchAudioMatch && request.method === 'PUT') {
      if (!isPatchAuthorized(auth)) return json(response, 403, { error: 'Worker token required for patching' });
      const [, slug, ext] = patchAudioMatch;
      if (!holdsLease(auth, slug)) return json(response, 409, { error: 'Lease is no longer held by this worker' });
      const audioDir = join(root, 'audio');
      await mkdir(audioDir, { recursive: true });

      if (ext === 'mp3') {
        const expected = String(request.headers['x-audio-sha256'] || '').trim().toLowerCase();
        if (!sha256Pattern.test(expected)) {
          return json(response, 400, { error: 'Missing or invalid X-Audio-Sha256 header' });
        }
        const tempPath = join(audioDir, `${slug}.mp3.patch-${randomBytes(6).toString('hex')}.tmp`);
        const hasher = createHash('sha256');
        let bytes = 0;
        const output = createWriteStream(tempPath);
        try {
          for await (const chunk of request) {
            bytes += chunk.length;
            if (bytes > MAX_AUDIO_BYTES) throw Object.assign(new Error('Audio file exceeds limit'), { status: 413 });
            hasher.update(chunk);
            if (!output.write(chunk)) {
              await new Promise((resolveDrain, rejectDrain) => {
                const onDrain = () => { output.off('error', onError); resolveDrain(); };
                const onError = (err) => { output.off('drain', onDrain); rejectDrain(err); };
                output.once('drain', onDrain);
                output.once('error', onError);
              });
            }
          }
          await new Promise((resolveEnd, rejectEnd) => output.end(error => error ? rejectEnd(error) : resolveEnd()));
          const actual = hasher.digest('hex');
          if (actual !== expected) throw Object.assign(new Error('Audio SHA-256 mismatch'), { status: 400 });
          // Stage only: the live MP3 is replaced together with its manifest once that validates.
          await rename(tempPath, stagedPatchPath(audioDir, slug));
          return json(response, 200, { ok: true, slug, bytes, sha256: actual, staged: true });
        } catch (error) {
          output.destroy();
          await unlink(tempPath).catch(() => {});
          throw error;
        }
      }

      const record = await readJsonBody(request, MAX_JSON_BYTES);
      if (!record || record.id !== slug || record.excerpt || !sha256Pattern.test(String(record.audioHash || '')) || !sha256Pattern.test(String(record.sourceHash || ''))) {
        return json(response, 400, { error: 'Invalid patched sermon manifest' });
      }
      const mp3Path = join(audioDir, `${slug}.mp3`);
      const stagedPath = stagedPatchPath(audioDir, slug);
      const sermonPath = join(root, 'library', 'sermons', `${slug}.json`);
      const [stagedInfo, mp3Info, sermonInfo] = await Promise.all([
        stat(stagedPath).catch(() => null),
        stat(mp3Path).catch(() => null),
        stat(sermonPath).catch(() => null),
      ]);
      // A trusted worker whose MP3 reached a server that published it directly has no staged file.
      const candidate = stagedInfo?.isFile() ? stagedPath : (isPatchAdmin(auth) && mp3Info?.isFile() ? mp3Path : null);
      if (!candidate) return json(response, 409, { error: 'Upload patched MP3 before manifest' });
      if (!sermonInfo?.isFile()) return json(response, 404, { error: 'Sermon text not found on server' });
      const [actualAudioHash, actualSourceHash] = await Promise.all([fileSha256(candidate), fileSha256(sermonPath)]);
      if (actualAudioHash !== record.audioHash.toLowerCase()) {
        return json(response, 400, { error: 'Manifest audioHash does not match uploaded MP3' });
      }
      if (actualSourceHash !== record.sourceHash.toLowerCase()) {
        return json(response, 400, { error: 'Manifest sourceHash does not match server sermon text' });
      }
      if (!isPatchAdmin(auth)) {
        const problem = await checkCommunityPatch(audioDir, slug, record);
        if (problem) {
          await unlink(stagedPath).catch(() => {});
          return json(response, 422, { error: problem });
        }
      }
      if (candidate === stagedPath) {
        const queue = await readPatchQueue();
        if (queue.backup !== false && backupManager) {
          await backupManager.createBackup(slug, 'paragraph-patch').catch(() => {});
        }
        await rename(stagedPath, mp3Path);
      }
      // Record who produced each patch so community repairs can be audited and rolled back.
      record.lastPatch = {
        worker: patchLeases.get(slug)?.worker || null,
        community: !isPatchAdmin(auth),
        at: new Date().toISOString(),
      };
      const tempMeta = join(audioDir, `${slug}.json.patch-${randomBytes(6).toString('hex')}.tmp`);
      await writeFile(tempMeta, JSON.stringify(record, null, 2), 'utf8');
      await rename(tempMeta, join(audioDir, `${slug}.json`));
      patchFailures.delete(slug);
      const handled = patchLeases.get(slug)?.anchors;
      noteWorker(patchLeases.get(slug)?.worker || (isPatchAdmin(auth) ? 'admin worker' : auth.label), row => ({ repaired: row.repaired + 1, current: null }));
      patchCompletions.push(Date.now());
      patchLeases.delete(slug);
      const { items: remainingItems } = await mutatePatchQueue(q => ({ ...q, items: withoutHandled(q.items, slug, handled) }));
      await updatePatchStatus(st => {
        st.processed = (st.processed || 0) + 1;
        st.patched = (st.patched || 0) + 1;
        const patchedAnchors = Array.isArray(record.paragraphsPatched) ? record.paragraphsPatched.join(', ') : '';
        st.log.push(`[${new Date().toISOString().slice(11, 19)}] Patched ${slug}${patchedAnchors ? ` (${patchedAnchors})` : ''}`);
        if (!remainingItems.length && !patchLeases.size) {
          st.running = false;
          st.current = null;
          st.finishedAt = Date.now();
        }
      });
      return json(response, 200, { ok: true, slug, remaining: remainingItems.length });
    }

    return json(response, 404, { error: 'Not found' });
  }

  return { handle, activeWorkers, mutatePatchQueue, patchProgress };
}
