import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));

test('account activity converges and keeps conflicting private notes', async t => {
  const data = await mkdtemp(join(tmpdir(), 'spurgeon-tests-'));
  const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, PORT: '0', HOST: '127.0.0.1', SPURGEON_DATA_DIR: data } });
  t.after(() => server.kill());
  const lines = createInterface({ input: server.stdout });
  let origin;
  for await (const line of lines) {
    origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (origin) break;
  }
  assert.ok(origin);

  async function post(path, payload, cookie) {
    const response = await fetch(`${origin}/api/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(payload)
    });
    return { status: response.status, cookie: response.headers.get('Set-Cookie')?.split(';')[0], data: await response.json() };
  }

  const credentials = { email: 'reader@example.test', password: 'a long test password' };
  const first = await post('signup', credentials);
  const second = await post('login', credentials);
  const outsider = await post('signup', { ...credentials, email: 'another@example.test' });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(outsider.status, 200);
  assert.equal((await post('sync', { operations: [] })).status, 401);

  const key = `preach-the-gospel/note/${randomUUID()}`;
  const start = Date.now() - 10000;
  const draft = text => ({ text, anchor: 'p4', seconds: null });
  const initial = { key, value: draft('First draft'), version: randomUUID(), changed: start };
  const editA = { key, base: initial.version, value: draft('First device edit'), version: randomUUID(), changed: start + 2 };
  const editB = { key, base: initial.version, value: draft('Second device edit'), version: randomUUID(), changed: start + 3 };
  const favorite = { key: 'preach-the-gospel/favorite', value: true, version: randomUUID(), changed: start };
  const removed = { ...favorite, value: false, version: randomUUID(), changed: start + 1 };

  await post('sync', { operations: [initial, favorite] }, first.cookie);
  await post('sync', { operations: [editB, removed] }, second.cookie);
  const result = await post('sync', { operations: [editA, editA, favorite] }, first.cookie);
  assert.equal(result.status, 200);
  const rows = result.data.entries;
  assert.equal(rows.length, 3);
  assert.equal(rows.find(row => row.key === key).value.text, 'Second device edit');
  assert.equal(rows.find(row => row.value?.conflict).value.text, 'First device edit');
  assert.equal(rows.find(row => row.key.endsWith('/favorite')).value, false);
  assert.deepEqual((await post('sync', { operations: [] }, outsider.cookie)).data.entries, []);

  assert.equal((await post('delete-account', { password: 'incorrect password' }, second.cookie)).status, 403);
  assert.equal((await post('delete-account', { password: credentials.password }, second.cookie)).status, 200);
  assert.equal((await post('sync', { operations: [] }, first.cookie)).status, 401);
  const recreated = await post('signup', credentials);
  assert.equal(recreated.status, 200);
  assert.deepEqual((await post('sync', { operations: [] }, recreated.cookie)).data.entries, []);
  assert.equal((await post('sync', { operations: [] }, outsider.cookie)).status, 200);
});
