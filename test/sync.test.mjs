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

test('account activity converges, syncs incrementally and keeps conflicting private notes', async t => {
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

  async function post(path, payload, auth) {
    const header = auth?.startsWith('Bearer ') ? { Authorization: auth } : auth ? { Cookie: auth } : {};
    const response = await fetch(`${origin}/api/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...header },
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
  assert.equal((await post('signup', credentials)).status, 409);
  assert.equal((await post('login', { ...credentials, password: 'wrong password' })).status, 401);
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
  assert.equal(result.data.full, true);
  const rows = result.data.entries;
  assert.equal(rows.length, 3);
  assert.equal(rows.find(row => row.key === key).value.text, 'Second device edit');
  assert.equal(rows.find(row => row.value?.conflict).value.text, 'First device edit');
  assert.equal(rows.find(row => row.key.endsWith('/favorite')).value, false);
  assert.deepEqual((await post('sync', { operations: [] }, outsider.cookie)).data.entries, []);

  // Incremental sync returns only rows written after the cursor (less the five-second overlap).
  await new Promise(done => setTimeout(done, 5200));
  const listen = { key: 'preach-the-gospel/listen', value: { seconds: 61, edition: 'e1', duration: 1800 }, version: randomUUID(), changed: Date.now() };
  const delta = await post('sync', { operations: [listen], since: result.data.cursor + 5000 }, first.cookie);
  assert.equal(delta.status, 200);
  assert.equal(delta.data.full, false);
  assert.deepEqual(delta.data.entries.map(row => row.key), ['preach-the-gospel/listen']);

  // Queue and settings records are validated.
  const queue = { key: 'account/queue', value: ['preach-the-gospel', 'the-comforter'], version: randomUUID(), changed: Date.now() };
  assert.equal((await post('sync', { operations: [queue] }, first.cookie)).status, 200);
  assert.equal((await post('sync', { operations: [{ ...queue, version: randomUUID(), value: ['Bad Slug'] }] }, first.cookie)).status, 400);
  assert.equal((await post('sync', { operations: [{ ...queue, key: 'preach-the-gospel/queue', version: randomUUID() }] }, first.cookie)).status, 400);

  // The native app signs in with a bearer token instead of a cookie.
  const native = await post('login', { ...credentials, client: 'native' });
  assert.match(native.data.token, /^[a-f0-9]{64}$/);
  const bearer = `Bearer ${native.data.token}`;
  assert.equal((await post('sync', { operations: [] }, bearer)).data.entries.length, 5);

  // Changing the password signs out every other session.
  assert.equal((await post('change-password', { password: 'incorrect password', newPassword: 'whatever else' }, bearer)).status, 403);
  const changed = await post('change-password', { password: credentials.password, newPassword: 'a newer test password', client: 'native' }, bearer);
  assert.equal(changed.status, 200);
  assert.equal((await post('sync', { operations: [] }, first.cookie)).status, 401);
  assert.equal((await post('sync', { operations: [] }, bearer)).status, 401);
  assert.equal((await post('sync', { operations: [] }, `Bearer ${changed.data.token}`)).status, 200);
  credentials.password = 'a newer test password';
  const relogin = await post('login', credentials);
  assert.equal(relogin.status, 200);

  assert.equal((await post('delete-account', { password: 'incorrect password' }, relogin.cookie)).status, 403);
  assert.equal((await post('delete-account', { password: credentials.password }, relogin.cookie)).status, 200);
  assert.equal((await post('sync', { operations: [] }, relogin.cookie)).status, 401);
  const recreated = await post('signup', credentials);
  assert.equal(recreated.status, 200);
  assert.deepEqual((await post('sync', { operations: [] }, recreated.cookie)).data.entries, []);
  assert.equal((await post('sync', { operations: [] }, outsider.cookie)).status, 200);
});
