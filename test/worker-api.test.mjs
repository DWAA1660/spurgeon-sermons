import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkerApi } from '../worker-api.mjs';
import { narrationStatus } from '../narration-status.mjs';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

test('worker API enforces auth, verifies hashes, publishes audio, and tracks heartbeats', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'spurgeon-worker-'));
  const root = join(dir, 'public');
  const work = join(dir, '.work');
  await mkdir(join(root, 'library', 'sermons'), { recursive: true });
  await mkdir(join(root, 'audio'), { recursive: true });
  await mkdir(join(work, 'narration'), { recursive: true });

  const catalog = { items: [{ id: 'test-sermon', title: 'Test Sermon', volume: 1, kind: 'sermon', words: 1200 }] };
  const sermonText = Buffer.from(JSON.stringify({ id: 'test-sermon', title: 'Test Sermon', blocks: [] }));
  const refWav = Buffer.from('RIFF....WAVEfmt test-reference-wav');
  const mp3Bytes = Buffer.from('ID3fake-mp3-audio-payload');

  await writeFile(join(root, 'library', 'catalog.json'), JSON.stringify(catalog));
  await writeFile(join(root, 'library', 'sermons', 'test-sermon.json'), sermonText);
  await writeFile(join(work, 'narration', 'narrator-reference.wav'), refWav);

  const token = 'test-secret-worker-token-12345';
  const workerApi = createWorkerApi({ root, narrationWork: work, token });
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://localhost').pathname;
      if (path === '/api/narration-status') {
        const payload = await narrationStatus(root, work, Date.now(), workerApi.activeWorkers());
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(payload));
      }
      await workerApi.handle(req, res, path);
    } catch (error) {
      res.writeHead(error.status || 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { Authorization: `Bearer ${token}` };

  try {
    // Rejects missing / wrong auth
    assert.equal((await fetch(`${base}/api/worker/completed`)).status, 401);
    assert.equal((await fetch(`${base}/api/worker/completed`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);

    // Serves reference.wav with checksum header
    const refRes = await fetch(`${base}/api/worker/reference.wav`, { headers: auth });
    assert.equal(refRes.status, 200);
    assert.equal(refRes.headers.get('x-reference-sha256'), sha256(refWav));
    assert.deepEqual(Buffer.from(await refRes.arrayBuffer()), refWav);

    // Heartbeat shows up in narration-status
    const hbRes = await fetch(`${base}/api/worker/heartbeat`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ worker: 'DC2022', slug: 'test-sermon', done: 4, total: 20 }),
    });
    assert.equal(hbRes.status, 200);
    const statusRunning = await (await fetch(`${base}/api/narration-status`)).json();
    assert.equal(statusRunning.state, 'running');
    assert.equal(statusRunning.current.title, 'Test Sermon');
    assert.equal(statusRunning.current.done, 4);
    assert.equal(statusRunning.workers[0].worker, 'DC2022');

    // Rejects MP3 with wrong SHA-256
    const badMp3 = await fetch(`${base}/api/worker/audio/test-sermon.mp3`, {
      method: 'PUT',
      headers: { ...auth, 'Content-Type': 'audio/mpeg', 'X-Audio-Sha256': '0'.repeat(64) },
      body: mp3Bytes,
    });
    assert.equal(badMp3.status, 400);

    // Accepts valid MP3
    const goodMp3 = await fetch(`${base}/api/worker/audio/test-sermon.mp3`, {
      method: 'PUT',
      headers: { ...auth, 'Content-Type': 'audio/mpeg', 'X-Audio-Sha256': sha256(mp3Bytes) },
      body: mp3Bytes,
    });
    assert.equal(goodMp3.status, 200);

    // Rejects manifest with wrong sourceHash
    const badMeta = await fetch(`${base}/api/worker/audio/test-sermon.json`, {
      method: 'PUT',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'test-sermon', audioHash: sha256(mp3Bytes), sourceHash: 'f'.repeat(64), excerpt: false }),
    });
    assert.equal(badMeta.status, 400);

    // Accepts valid manifest and publishes sermon
    const goodMeta = await fetch(`${base}/api/worker/audio/test-sermon.json`, {
      method: 'PUT',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'test-sermon', audioHash: sha256(mp3Bytes), sourceHash: sha256(sermonText), excerpt: false, draft: true }),
    });
    assert.equal(goodMeta.status, 200);

    const completed = await (await fetch(`${base}/api/worker/completed`, { headers: auth })).json();
    assert.deepEqual(completed.completed, ['test-sermon']);
    assert.equal(completed.workers.length, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('community volunteers can patch only leased sermons, uploads are staged and sanity-checked', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'spurgeon-patch-'));
  const root = join(dir, 'public');
  const work = join(dir, '.work');
  const data = join(dir, 'data');
  await mkdir(join(root, 'library', 'sermons'), { recursive: true });
  await mkdir(join(root, 'audio'), { recursive: true });
  await mkdir(work, { recursive: true });
  await mkdir(data, { recursive: true });

  const sermonText = Buffer.from(JSON.stringify({ id: 'patch-me', title: 'Patch Me', blocks: [] }));
  const liveMp3 = Buffer.from('ID3live-original-audio');
  const paragraphs = [{ anchor: 'p1', seconds: 0 }, { anchor: 'p2', seconds: 30 }];
  const liveMeta = { id: 'patch-me', seconds: 600, referenceHash: 'r'.repeat(64), audioHash: sha256(liveMp3), sourceHash: sha256(sermonText), paragraphs };
  await writeFile(join(root, 'library', 'sermons', 'patch-me.json'), sermonText);
  await writeFile(join(root, 'audio', 'patch-me.mp3'), liveMp3);
  await writeFile(join(root, 'audio', 'patch-me.json'), JSON.stringify(liveMeta));
  await writeFile(join(data, 'patch-request.json'), JSON.stringify({ backup: true, items: [{ slug: 'patch-me', anchors: ['p2'] }] }));

  const tokens = { 'vol-alice-token': { id: 1, account: 1, email: 'alice@example.com', label: 'alice-pc' }, 'vol-bob-token': { id: 2, account: 2, email: 'bob@example.com', label: 'bob-pc' } };
  const byHash = new Map(Object.entries(tokens).map(([t, row]) => [sha256(t), row]));
  const db = { prepare: sql => ({ get: hash => (sql.startsWith('SELECT') ? byHash.get(hash) : undefined), run: () => {} }) };
  const backups = [];
  const backupManager = { createBackup: async (slug, reason) => { backups.push([slug, reason]); } };
  const workerApi = createWorkerApi({ root, narrationWork: work, token: 'admin-token-xyz', db, dataDir: data, backupManager, isAdminEmail: () => false });
  const server = createServer(async (req, res) => {
    try {
      await workerApi.handle(req, res, new URL(req.url, 'http://localhost').pathname);
    } catch (error) {
      res.writeHead(error.status || 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = token => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });
  const post = (path, token, body) => fetch(`${base}${path}`, { method: 'POST', headers: as(token), body: JSON.stringify(body) });
  const putMp3 = (token, bytes) => fetch(`${base}/api/worker/patch/audio/patch-me.mp3`, { method: 'PUT', headers: { ...as(token), 'Content-Type': 'audio/mpeg', 'X-Audio-Sha256': sha256(bytes) }, body: bytes });
  const putMeta = (token, meta) => fetch(`${base}/api/worker/patch/audio/patch-me.json`, { method: 'PUT', headers: as(token), body: JSON.stringify(meta) });
  const { readFile } = await import('node:fs/promises');

  try {
    // Alice claims the job; Bob cannot upload, renew, or fail it.
    const claim = await (await post('/api/worker/patch/claim', 'vol-alice-token', { worker: 'laptop' })).json();
    assert.deepEqual(claim.job.anchors, ['p2']);
    const patched = Buffer.from('ID3patched-audio');
    assert.equal((await putMp3('vol-bob-token', patched)).status, 409);
    assert.equal((await post('/api/worker/patch/renew', 'vol-bob-token', { slug: 'patch-me' })).status, 409);
    assert.equal((await post('/api/worker/patch/fail', 'vol-bob-token', { slug: 'patch-me', error: 'x' })).status, 409);
    assert.equal((await post('/api/worker/patch/renew', 'vol-alice-token', { slug: 'patch-me' })).status, 200);
    // Progress heartbeats from a repair worker keep its lease but are not listed as narration jobs.
    assert.equal((await post('/api/worker/heartbeat', 'vol-alice-token', { worker: 'laptop', slug: 'patch-me', done: 1, total: 2 })).status, 200);
    assert.equal(workerApi.activeWorkers().length, 0);

    // Alice's MP3 is staged, not live, until the manifest validates.
    assert.equal((await putMp3('vol-alice-token', patched)).status, 200);
    assert.deepEqual(await readFile(join(root, 'audio', 'patch-me.mp3')), liveMp3);

    // A manifest that drops a paragraph or wildly changes length is refused and nothing goes live.
    const bad = await putMeta('vol-alice-token', { ...liveMeta, audioHash: sha256(patched), paragraphs: [paragraphs[0]] });
    assert.equal(bad.status, 422);
    assert.deepEqual(await readFile(join(root, 'audio', 'patch-me.mp3')), liveMp3);

    // A failure from a community worker sends the job back to the queue instead of dropping it.
    assert.equal((await post('/api/worker/patch/fail', 'vol-alice-token', { slug: 'patch-me', error: 'gate failed' })).status, 200);
    const queued = JSON.parse(await readFile(join(data, 'patch-request.json'), 'utf8'));
    assert.deepEqual(queued.items.map(it => it.slug), ['patch-me']);

    // Bob now claims it and completes a valid patch: backup taken, files swapped, queue emptied.
    const claimBob = await (await post('/api/worker/patch/claim', 'vol-bob-token', { worker: 'desktop' })).json();
    assert.equal(claimBob.job.slug, 'patch-me');
    assert.equal((await putMp3('vol-bob-token', patched)).status, 200);
    const ok = await putMeta('vol-bob-token', { ...liveMeta, audioHash: sha256(patched), seconds: 602, paragraphs: [paragraphs[0], { anchor: 'p2', seconds: 32 }], paragraphsPatched: ['p2'] });
    assert.equal(ok.status, 200);
    assert.deepEqual(await readFile(join(root, 'audio', 'patch-me.mp3')), patched);
    const meta = JSON.parse(await readFile(join(root, 'audio', 'patch-me.json'), 'utf8'));
    assert.equal(meta.lastPatch.community, true);
    assert.match(meta.lastPatch.worker, /^bob · desktop$/);
    assert.deepEqual(backups, [['patch-me', 'paragraph-patch']]);
    const after = JSON.parse(await readFile(join(data, 'patch-request.json'), 'utf8'));
    assert.equal(after.items.length, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('patch queue survives many simultaneous completions while the admin queues more', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'spurgeon-patch-many-'));
  const root = join(dir, 'public');
  const data = join(dir, 'data');
  await mkdir(join(root, 'library', 'sermons'), { recursive: true });
  await mkdir(join(root, 'audio'), { recursive: true });
  await mkdir(join(dir, '.work'), { recursive: true });
  await mkdir(data, { recursive: true });
  const slugs = Array.from({ length: 30 }, (_, i) => `sermon-${i}`);
  const sermon = slug => Buffer.from(JSON.stringify({ id: slug, blocks: [] }));
  for (const slug of slugs) {
    await writeFile(join(root, 'library', 'sermons', `${slug}.json`), sermon(slug));
    await writeFile(join(root, 'audio', `${slug}.mp3`), Buffer.from(`ID3old-${slug}`));
  }
  // sermon-0 gets an extra anchor queued while its first repair is in flight.
  await writeFile(join(data, 'patch-request.json'), JSON.stringify({ backup: false, items: slugs.map(slug => ({ slug, anchors: ['p2'] })) }));
  const workerApi = createWorkerApi({ root, narrationWork: join(dir, '.work'), token: 'admin-token-many', dataDir: data });
  const server = createServer(async (req, res) => {
    try {
      await workerApi.handle(req, res, new URL(req.url, 'http://localhost').pathname);
    } catch (error) {
      res.writeHead(error.status || 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: 'Bearer admin-token-many', 'Content-Type': 'application/json' };
  const { readFile } = await import('node:fs/promises');
  try {
    // An admin worker renewing a job the server no longer remembers (after a restart) gets it back.
    const renewLost = await fetch(`${base}/api/worker/patch/renew`, { method: 'POST', headers, body: JSON.stringify({ slug: 'sermon-29' }) });
    assert.equal(renewLost.status, 200);
    assert.ok((await renewLost.json()).expiresAt > Date.now());
    const claims = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      fetch(`${base}/api/worker/patch/claim`, { method: 'POST', headers, body: JSON.stringify({ worker: `w${i}` }) }).then(r => r.json())));
    const claimed = claims.map(c => c.job.slug);
    assert.equal(new Set(claimed).size, 20, 'no job is handed to two workers');

    const finish = async slug => {
      const mp3 = Buffer.from(`ID3new-${slug}`);
      const put = await fetch(`${base}/api/worker/patch/audio/${slug}.mp3`, { method: 'PUT', headers: { ...headers, 'Content-Type': 'audio/mpeg', 'X-Audio-Sha256': sha256(mp3) }, body: mp3 });
      assert.equal(put.status, 200);
      const meta = { id: slug, audioHash: sha256(mp3), sourceHash: sha256(sermon(slug)), paragraphs: [], paragraphsPatched: ['p2'] };
      const res = await fetch(`${base}/api/worker/patch/audio/${slug}.json`, { method: 'PUT', headers, body: JSON.stringify(meta) });
      assert.equal(res.status, 200);
    };
    const adminAdds = [
      workerApi.mutatePatchQueue(q => ({ ...q, items: [...q.items.map(it => it.slug === 'sermon-0' ? { ...it, anchors: ['p2', 'p9'] } : it)] })),
      workerApi.mutatePatchQueue(q => ({ ...q, items: [...q.items, { slug: 'new-a', anchors: ['p1'] }, { slug: 'new-b', anchors: ['p1'] }] })),
    ];
    await Promise.all([...claimed.map(finish), ...adminAdds]);

    const queue = JSON.parse(await readFile(join(data, 'patch-request.json'), 'utf8'));
    const left = Object.fromEntries(queue.items.map(it => [it.slug, it.anchors]));
    const progress = await workerApi.patchProgress();
    assert.equal(progress.remainingSermons, queue.items.length);
    assert.deepEqual(progress.inProgress.map(j => j.slug), ['sermon-29']); // the job renewed above
    assert.equal(progress.repairedLastHour, claimed.length);
    assert.equal(progress.workers.reduce((n, w) => n + w.repaired, 0), claimed.length);
    assert.ok(progress.etaHours > 0);
    // Every claimed sermon now has paragraphsPatched; sermon-0 still has p9 queued if it was claimed.
    assert.equal(progress.overall.finishedSermons, claimed.filter(s => s !== 'sermon-0').length);
    assert.equal(progress.overall.repairedParagraphs, claimed.length);
    assert.equal(progress.overall.totalSermons, progress.overall.finishedSermons + queue.items.length);
    const unclaimed = slugs.filter(s => !claimed.includes(s));
    for (const slug of unclaimed) assert.deepEqual(left[slug], ['p2']);
    for (const slug of claimed.filter(s => s !== 'sermon-0')) assert.equal(left[slug], undefined, `${slug} finished`);
    assert.deepEqual(left['sermon-0'], claimed.includes('sermon-0') ? ['p9'] : ['p2', 'p9']);
    assert.deepEqual(left['new-a'], ['p1']);
    assert.deepEqual(left['new-b'], ['p1']);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
