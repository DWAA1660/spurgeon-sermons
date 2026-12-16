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
