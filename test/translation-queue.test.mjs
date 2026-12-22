import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createLibrarySearch } from '../library-search.mjs';
import { createNarrationQueue } from '../narration-queue.mjs';
import { createTranslationQueue, interfaceSlug } from '../translation-queue.mjs';
import { languageByCode, languages, scriptPattern, segmentProblem } from '../languages.mjs';

const python = ['python3', 'python'].find(name => { try { execFileSync(name, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } });
const sentence = 'The Lord is our refuge, and he that trusts in him shall never be put to shame before his enemies. ';
const spanish = 'El Señor es nuestro refugio, y el que confía en él jamás será avergonzado delante de sus enemigos. ';

async function site(t, sermons) {
  const data = await mkdtemp(join(tmpdir(), 'spurgeon-translation-test-'));
  const root = join(data, 'public');
  await mkdir(join(root, 'library', 'sermons'), { recursive: true });
  await writeFile(join(root, 'library', 'catalog.json'), JSON.stringify({ items: sermons.map(({ id }) => ({ id })) }));
  for (const sermon of sermons) await writeFile(join(root, 'library', 'sermons', `${sermon.id}.json`), JSON.stringify(sermon));
  const db = new DatabaseSync(':memory:');
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE account(id INTEGER PRIMARY KEY, email TEXT); INSERT INTO account VALUES(1,'one@example.test'),(2,'two@example.test');");
  const json = (res, status, value, headers = {}) => res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(value));
  const body = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return JSON.parse(Buffer.concat(chunks).toString()); };
  const grants = createNarrationQueue({ db, root, data, reference: join(data, 'none.wav'), origin: 'https://example.test', json, body });
  db.prepare('INSERT INTO narration_admin VALUES (2)').run();
  const queue = createTranslationQueue({ db, root, data, origin: 'https://example.test', json, body, grants });
  const server = createServer(async (req, res) => {
    const session = /^session=([12])$/.exec(req.headers.cookie || '');
    const url = new URL(req.url, 'http://localhost');
    try { await queue.handle(req, res, url.pathname, session && { id: Number(session[1]) }, url); }
    catch (error) { json(res, error.status || 500, { error: error.message }); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.close(); server.closeAllConnections(); db.close(); await rm(data, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { as, code, send } = {}) => {
    const response = await fetch(`${origin}/api/translation/${path}`, {
      method: send ? 'POST' : 'GET', body: send && JSON.stringify(send),
      headers: { ...(as ? { Cookie: `session=${as}` } : {}), ...(code ? { Authorization: `Bearer ${code}` } : {}), ...(send ? { 'Content-Type': 'application/json' } : {}) },
    });
    return { status: response.status, ...(await response.json()) };
  };
  return { call, data, db, origin, queue, root };
}

const sermon = (id, paragraphs = 3) => ({
  id, title: `Sermon ${id}`, scripture: 'John 3:16',
  blocks: Array.from({ length: paragraphs }, (_, index) => ({ id: `p${index}`, type: 'paragraph', text: sentence.repeat(index + 1).trim() })),
});
const translate = ({ id, text }) => id === 'title' ? 'Un sermón' : id === 'scripture' ? 'Juan 3:16' : spanish.repeat(Math.max(1, Math.round(text.length / sentence.length))).trim();
const answer = job => Object.fromEntries(job.segments.map(segment => [segment.id, segment.role === 'interface' ? segment.text : translate(segment)]));

test('translations are leased once, checked, reviewed and published', async t => {
  const { call, data, db, queue, root } = await site(t, [sermon('first'), sermon('second')]);
  assert.equal((await call('code', { send: {} })).status, 401);
  assert.equal((await call('claim', { send: {}, code: `nw_${'0'.repeat(64)}` })).status, 401);
  const { code } = await call('code', { as: 1, send: {} });
  const claims = await Promise.all([1, 2, 3, 4].map(() => call('claim', { code, send: { languages: ['spa'] } })));
  assert.deepEqual(claims.map(reply => reply.jobs[0]?.slug), [interfaceSlug, 'first', 'second', undefined]);
  assert.equal(claims[1].language.english, 'Spanish');
  assert.equal((await call('claim', { code, send: { languages: ['eng'] } })).status, 400);

  const [job] = claims[1].jobs;
  const finish = (segments, lease = job.lease) => call('jobs/spa/first/complete', { code, send: { lease, model: 'test/model', segments } });
  const good = answer(job);
  assert.equal((await finish(good, 'wrong')).status, 409);
  assert.equal((await finish({ ...good, p2: '' })).status, 422);
  assert.equal((await finish({ ...good, p2: job.segments.at(-1).text })).status, 422, 'untranslated English is refused');
  assert.equal((await finish({ ...good, extra: 'x' })).status, 422);
  const { p1, ...partial } = good;
  assert.equal((await finish(partial)).status, 422);
  assert.deepEqual(await finish(good), { status: 200, state: 'review' });
  assert.equal((await finish(good)).status, 409, 'a finished job cannot be sent twice');
  await assert.rejects(access(join(root, 'library', 'texts', 'spa', 'first.json')));
  assert.deepEqual((await call('titles/spa')).titles, {});

  // A lapsed lease returns to the queue; a job that keeps failing is set aside.
  db.prepare("UPDATE translation_job SET lease_until = 1 WHERE slug = 'second'").run();
  assert.deepEqual((await call('heartbeat', { code, send: { leases: [claims[2].jobs[0].lease] } })).held, []);
  for (let round = 0; round < 3; round++) {
    const { jobs: [again] } = await call('claim', { code, send: { languages: ['spa'] } });
    assert.equal(again.slug, 'second');
    assert.equal((await call('jobs/spa/second/release', { code, send: { lease: again.lease, reason: 'p1: length' } })).status, 200);
  }
  assert.equal((await call('claim', { code, send: { languages: ['spa'] } })).jobs.length, 0);

  assert.equal((await call('admin/status')).status, 401);
  assert.equal((await call('admin/status', { as: 1 })).status, 403);
  const status = await call('admin/status', { as: 2 });
  assert.equal(status.contributors[0].review, 1);
  assert.equal(status.failed[0].slug, 'second');
  assert.equal((await call('admin/sample?account=1', { as: 2 })).blocks[0].text, good.p0);
  assert.equal((await call('admin/trust', { as: 1, send: { account: 1 } })).status, 403);
  assert.equal((await call('admin/trust', { as: 2, send: { account: 1 } })).published, 1);
  const edition = JSON.parse(await readFile(join(root, 'library', 'texts', 'spa', 'first.json'), 'utf8'));
  assert.equal(edition.language, 'spa');
  assert.equal(edition.method, 'machine');
  assert.deepEqual(edition.blocks.map(block => block.id), ['p0', 'p1', 'p2']);
  assert.deepEqual((await call('titles/spa')).titles.first, ['Un sermón', 'Juan 3:16', null]);
  assert.equal((await call('languages')).languages.find(entry => entry.code === 'spa').sermons, 1);

  // Stored files are enough to rebuild the index after a restore, and are searchable in their language.
  db.exec('DELETE FROM translation_job');
  await queue.adopt();
  assert.equal((await call('titles/spa')).titles.first[0], 'Un sermón');
  const search = createLibrarySearch(data, root, 'spa');
  assert.deepEqual(await search('jamas sera avergonzado'), ['first']);
  await mkdir(join(root, 'library', 'texts', 'cmn'));
  await writeFile(join(root, 'library', 'texts', 'cmn', 'first.json'), JSON.stringify({ id: 'first', title: '神的不变', blocks: [{ text: '耶和华是我们的避难所，信靠他的人必不羞愧。' }] }));
  const chinese = createLibrarySearch(data, root, 'cmn');
  assert.deepEqual([await chinese('避难所'), await chinese('信靠'), await chinese('摩西')], [['first'], ['first'], []]);
  search.close();
  chinese.close();
});

test('the checks accept every language and catch common model failures', () => {
  const spa = languageByCode.get('spa');
  const long = sentence.repeat(3);
  assert.equal(segmentProblem(spa, long, spanish.repeat(3)), null);
  assert.equal(segmentProblem(spa, long, spanish), 'length');
  assert.equal(segmentProblem(spa, long, 'Bendito sea Dios. '.repeat(16)), 'repetition');
  assert.equal(segmentProblem(spa, '{a} of {b} sermons', '{b} sermones, {a} terminados'), null);
  assert.equal(segmentProblem(spa, '{a} of {b} sermons', '{a} sermones'), 'placeholder');
  assert.equal(segmentProblem(spa, 'Amen.', '<<p4>> Amén.'), 'markup');
  assert.equal(segmentProblem(languageByCode.get('rus'), long, spanish.repeat(3)), 'script');
  for (const { script } of languages) assert.doesNotThrow(() => scriptPattern(script));
  assert.equal(new Set(languages.map(language => language.code)).size, languages.length);
});

test('a background code is for administrators, outlives the ordinary code and can be revoked', async t => {
  const { call } = await site(t, [sermon('one', 2), sermon('two', 2)]);
  assert.equal((await call('background', { send: {} })).status, 401);
  assert.equal((await call('background', { as: 1, send: {} })).status, 403);
  const { code, expires } = await call('background', { as: 2, send: {} });
  assert.ok(expires > Date.now() + 360 * 86400000);
  const first = await call('claim', { code, send: { languages: ['spa'] } });
  assert.equal(first.jobs.length, 1);
  await call('code', { as: 2, send: {} });
  const second = await call('claim', { code, send: { languages: ['spa'] } });
  assert.equal(second.jobs.length, 1, 'a new ordinary code leaves it alone');
  assert.notEqual(second.jobs[0].slug, first.jobs[0].slug, 'its leases count as live');
  await call('background', { as: 2, send: { revoke: true } });
  assert.equal((await call('claim', { code, send: {} })).status, 401);
});

test('a worker without an account is limited and its work always waits for review', async t => {
  const { call, db, root } = await site(t, [sermon('one', 2), sermon('two', 2), sermon('three', 2)]);
  const [first, second] = ['an_' + 'a'.repeat(64), 'an_' + 'b'.repeat(64)];
  const claim = code => call('claim', { code, send: { languages: ['spa'], limit: 12 } });
  assert.equal((await call('claim', { code: 'an_short', send: {} })).status, 401);
  const [a, b] = [await claim(first), await claim(second)];
  assert.deepEqual([a, b].map(reply => reply.jobs.map(job => job.slug)), [['one'], ['two']], 'one sermon each, and never the interface');
  const finish = (code, job) => call(`jobs/spa/${job.slug}/complete`, { code, send: { lease: job.lease, model: 'test/model', segments: answer(job) } });
  assert.equal((await finish(second, a.jobs[0])).status, 409, 'another worker cannot finish it');
  assert.equal((await finish(first, a.jobs[0])).state, 'review');
  await assert.rejects(access(join(root, 'library', 'texts', 'spa', 'one.json')));
  // Failing keeps the sermon away from anonymous workers only.
  const fail = (code, job) => call(`jobs/spa/${job.slug}/release`, { code, send: { lease: job.lease, reason: 'bad' } });
  await fail(second, b.jobs[0]);
  await fail(second, (await claim(second)).jobs[0]);
  assert.equal((await claim(second)).jobs[0].slug, 'three');
  assert.equal(db.prepare("SELECT failures FROM translation_job WHERE slug = 'two'").get().failures, 0);
  const { code } = await call('code', { as: 1, send: {} });
  assert.ok((await claim(code)).jobs.some(job => job.slug === 'two'));
  const status = await call('admin/status', { as: 2 });
  assert.deepEqual([status.contributors[0].id, status.contributors[0].review, status.contributors[0].trusted], [0, 1, false]);
  assert.equal((await call('admin/sample?account=0', { as: 2 })).slug, 'one');
  assert.deepEqual(await call('admin/trust', { as: 2, send: { account: 0 } }), { status: 200, trusted: false, published: 1 });
  await access(join(root, 'library', 'texts', 'spa', 'one.json'));
});

test('the GPU worker translates a sermon end to end', { skip: !python && 'Python is not installed' }, async t => {
  const long = sermon('long', 6);
  long.blocks[2].text = sentence.repeat(60).trim();
  const { call, data, origin, root } = await site(t, [long]);
  await copyFile(new URL('../colab/launcher.py', import.meta.url), join(data, 'launcher.py')); // It keeps its files beside itself.
  // A stand-in for the model server. It drops a paragraph now and then, and answers one in English.
  let requests = 0;
  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { messages } = JSON.parse(raw);
    requests++;
    const parts = messages[1].content.split(/<<([a-z]+\d*(?:~\d+)?)>>\n/).slice(1);
    let content = '<think>\n\n</think>\n';
    for (let i = 0; i < parts.length; i += 2) {
      const [id, text] = [parts[i], parts[i + 1].trim()];
      if (requests === 2 && i === 0) continue;
      if (/interface/.test(messages[0].content)) content += `<<${id}>>\n${text.replace(/(\{[a-z]\})|[a-z]+/gi, (word, hole) => hole || [...word].reverse().join(''))}\n`;
      else content += `<<${id}>>\n${requests === 3 ? text : translate({ id, text })}\n`;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => { model.close(); model.closeAllConnections(); });
  const { code } = await call('code', { as: 2, send: {} });
  const worker = spawn(python, ['-B', '-u', join(data, 'launcher.py'), origin, 'translation', '--languages', 'spa',
    '--endpoint', `http://127.0.0.1:${model.address().port}/v1`, '--model', 'test-model', '--limit', '2'], { env: { ...process.env, PYTHONUTF8: '1' } });
  let output = '';
  worker.stdout.on('data', chunk => { output += chunk; });
  worker.stderr.on('data', chunk => { output += chunk; });
  worker.stdin.end(`${code}\n`);
  await once(worker, 'close');
  assert.match(output, /Finished 2 sermons/, output);
  assert.doesNotMatch(output, new RegExp(code));
  const edition = JSON.parse(await readFile(join(root, 'library', 'texts', 'spa', 'long.json'), 'utf8'));
  assert.equal(edition.model, 'test-model');
  assert.equal(edition.blocks.length, 6);
  assert.ok(edition.blocks[2].text.startsWith('El Señor es') && edition.blocks[2].text.length > 5000);
  const strings = JSON.parse(await readFile(join(root, 'library', 'texts', 'spa', `${interfaceSlug}.json`), 'utf8')).strings;
  assert.equal(Object.keys(strings).length, JSON.parse(await readFile(new URL('../public/i18n/source.json', import.meta.url), 'utf8')).length);
});
