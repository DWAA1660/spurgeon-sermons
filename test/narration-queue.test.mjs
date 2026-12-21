import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createNarrationQueue } from '../narration-queue.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');

test('signed-in workers share leases and upload recordings for private review', async t => {
  const data = await mkdtemp(join(tmpdir(), 'spurgeon-narration-test-'));
  const root = join(data, 'public');
  const reference = join(data, 'reference.wav');
  const source = id => JSON.stringify({ id, blocks: [{ id: 'p1', text: 'Example.', type: 'paragraph' }] });
  const items = ['first', 'second', 'third', 'already-recorded'];
  await mkdir(join(root, 'library', 'sermons'), { recursive: true });
  await mkdir(join(root, 'audio'));
  await writeFile(reference, 'synthetic reference');
  await writeFile(join(root, 'library', 'catalog.json'), JSON.stringify({ items: items.map(id => ({ id })) }));
  for (const id of items) await writeFile(join(root, 'library', 'sermons', `${id}.json`), source(id));
  for (const suffix of ['mp3', 'json']) await writeFile(join(root, 'audio', `already-recorded.${suffix}`), 'original');
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE account(id INTEGER PRIMARY KEY); INSERT INTO account VALUES(1),(2);');
  function json(res, status, value) {
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
  }
  async function body(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks).toString());
  }
  const queue = createNarrationQueue({ db, root, data, reference, origin: 'https://example.test', json, body });
  const server = createServer(async (req, res) => {
    const session = /^session=([12])$/.exec(req.headers.cookie || '');
    try { await queue.handle(req, res, req.url, session && { id: Number(session[1]) }); }
    catch (error) { json(res, error.status || 500, { error: error.message }); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.close(); db.close(); await rm(data, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}/api/narration/`;
  const account = id => ({ Cookie: `session=${id}` });
  const authorize = code => ({ Authorization: `Bearer ${code}` });
  const request = (path, method, headers, body) => fetch(base + path, { method, headers, body });
  const post = async (path, headers, value = {}) => {
    const res = await request(path, 'POST', { ...headers, 'Content-Type': 'application/json' }, JSON.stringify(value));
    return { status: res.status, ...(await res.json()) };
  };
  assert.equal((await request('notebook', 'GET')).status, 401);
  assert.equal((await request('admin/status', 'GET')).status, 401);
  assert.equal((await request('admin/status', 'GET', account(1))).status, 403);
  db.prepare('INSERT INTO narration_admin VALUES (2)').run();
  const notebook = await request('notebook', 'GET', account(1));
  assert.equal(notebook.status, 200);
  assert.match(notebook.headers.get('content-disposition'), /spurgeon-account-linked-worker\.ipynb/);
  const notebookText = await notebook.text();
  assert.match(notebookText, /https:\/\/example\.test/);
  assert.doesNotMatch(notebookText, /nw_[a-f0-9]{64}/);
  assert.doesNotMatch(notebookText, /git clone|\/content\/spurgeon-sermons\/scripts\/narrate\.py/);
  assert.match(notebookText, /launcher\.py/);
  assert.match(notebookText, /updates itself/);
  assert.equal((await post('code', {})).status, 401);
  const a = authorize((await post('code', account(1))).code);
  const b = authorize((await post('code', account(2))).code);
  const worker = '1'.repeat(32);
  const [first, second] = await Promise.all([
    post('claim', a, { worker }), post('claim', a, { worker: '2'.repeat(32) }),
  ]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.notEqual(first.job.slug, second.job.slug);
  assert.deepEqual((await post('claim', a, { worker })).job, first.job);
  const { slug, lease, sourceHash, referenceHash } = first.job;
  const auth = { ...a, 'X-Narration-Lease': lease };
  assert.equal((await post(`jobs/${slug}/heartbeat`, { ...b, 'X-Narration-Lease': lease })).status, 409);
  assert.equal((await post(`jobs/${slug}/heartbeat`, auth, { phase: 'rendering', segmentsDone: 6, segmentsTotal: 12 })).status, 200);
  db.prepare('UPDATE narration_job SET heartbeat_at = ? WHERE slug = ?').run(Date.now() - 4 * 60000, slug);
  const monitor = () => request('admin/status', 'GET', account(2)).then(response => response.json());
  const stalled = (await monitor()).rows.find(row => row.slug === slug);
  assert.equal(stalled.state, 'stalled');
  assert.equal(stalled.segmentsDone, 6);
  assert.equal(stalled.segmentsTotal, 12);
  assert.equal(stalled.lease, undefined);
  assert.equal((await post(`jobs/${slug}/heartbeat`, auth)).status, 200);

  const mp3 = Buffer.from('ID3fakeMP3data');
  const put = async (offset, bytes) => {
    const res = await request(`jobs/${slug}/audio`, 'PUT', {
      ...auth, 'Content-Type': 'audio/mpeg', 'X-Narration-Offset': String(offset), 'X-Narration-Size': String(mp3.length),
    }, bytes);
    return { status: res.status, ...(await res.json()) };
  };
  assert.equal((await put(6, mp3.subarray(6))).status, 409);
  assert.equal((await put(0, mp3.subarray(0, 6))).received, 6);
  assert.equal((await put(0, mp3.subarray(0, 6))).received, 6);
  assert.equal((await post(`jobs/${slug}/complete`, auth)).status, 409);
  assert.equal((await put(6, mp3.subarray(6))).received, mp3.length);
  const record = {
    id: slug, model: 'Qwen/Qwen3-TTS-12Hz-1.7B-Base', excerpt: false, sourceHash, referenceHash,
    edition: 'e'.repeat(20), seconds: 1.2, audioHash: hash(mp3), bytes: mp3.length,
    paragraphs: [{ anchor: 'p1', seconds: 0 }],
  };
  assert.equal((await post(`jobs/${slug}/complete`, auth, { ...record, sourceHash: 'a'.repeat(64) })).status, 400);
  assert.equal((await post(`jobs/${slug}/complete`, auth, record)).submitted, true);
  assert.equal((await post(`jobs/${slug}/complete`, auth, record)).submitted, true);
  const reviewed = (await monitor()).rows.find(row => row.slug === slug);
  assert.equal(reviewed.state, 'review');
  assert.equal(reviewed.bytes, mp3.length);
  assert.deepEqual(await readdir(join(root, 'audio')), ['already-recorded.json', 'already-recorded.mp3']);
  const staged = db.prepare('SELECT upload, manifest FROM narration_job WHERE slug = ?').get(slug);
  assert.deepEqual(await readFile(join(data, 'narration-staging', `${staged.upload}.mp3`)), mp3);
  assert.equal(JSON.parse(staged.manifest).draft, true);

  assert.equal((await post('revoke', account(1))).status, 200);
  assert.equal((await post('claim', a, { worker })).status, 401);
  assert.equal((await post('claim', b, { worker })).job.slug, second.job.slug);
  db.prepare('UPDATE narration_job SET lease_until = 0 WHERE slug = ?').run(second.job.slug);
  const reassigned = await post('claim', b, { worker: '3'.repeat(32) });
  assert.equal(reassigned.job.slug, second.job.slug);
  assert.notEqual(reassigned.job.lease, second.job.lease);
});
