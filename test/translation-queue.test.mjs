import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { startGemma } from '../gemma.mjs';
import { createLibrarySearch } from '../library-search.mjs';
import { createNarrationQueue } from '../narration-queue.mjs';
import { createTranslationQueue, interfaceSlug } from '../translation-queue.mjs';
import { cleanSermon, segmentsHash, segmentsOf } from '../text-clean.mjs';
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
    assert.equal((await call('jobs/spa/second/release', { code, send: { lease: again.lease, reason: 'p1: length', rejected: { id: 'p1', text: 'Corto' } } })).status, 200);
  }
  assert.equal((await call('claim', { code, send: { languages: ['spa'] } })).jobs.length, 0);

  assert.equal((await call('admin/status')).status, 401);
  assert.equal((await call('admin/status', { as: 1 })).status, 403);
  const status = await call('admin/status', { as: 2 });
  assert.equal(status.contributors[0].review, 1);
  assert.equal(status.failed[0].slug, 'second');
  assert.deepEqual(status.failed[0].rejected, { id: 'p1', text: 'Corto' });
  assert.equal((await call('admin/sample?account=1', { as: 2 })).blocks[0].text, good.p0);
  assert.equal((await call('admin/trust', { as: 1, send: { account: 1 } })).status, 403);
  assert.equal((await call('admin/trust', { as: 2, send: { account: 1 } })).published, 1);
  const edition = JSON.parse(await readFile(join(root, 'library', 'texts', 'spa', 'first.json'), 'utf8'));
  assert.equal(edition.language, 'spa');
  assert.equal(edition.method, 'machine');
  assert.deepEqual(edition.blocks.map(block => block.id), ['p0', 'p1', 'p2']);
  assert.deepEqual((await call('titles/spa')).titles.first, ['Un sermón', 'Juan 3:16', null]);
  assert.equal((await call('languages')).languages.find(entry => entry.code === 'spa').sermons, 1);

  // Anyone can see the leaderboard, but no address.
  const { status: open, ...board } = await call('leaderboard');
  assert.equal(open, 200);
  assert.deepEqual(board, { contributors: [{ rank: 1, name: 'o•••', sermons: 1, you: false }], withoutAccount: 0 });
  assert.equal((await call('leaderboard', { as: 1 })).contributors[0].you, true);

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

// The site and the worker must agree, or a worker sends what the site refuses.
const checked = [
  ['deu', 'The blood which you have despised till now will wash away your every sin. Only cast yourselves on Him.', 'Das Blut, das ihr bislang verachtet habt, wird eure every Sünde wegspülen. Nur werft euch auf ihn.', 'untranslated'],
  ['deu', 'It will wash away your every sin.', 'Es wird jede eurer Sünden wegspülen.\n\nevery = jeder', 'notes'],
  ['deu', 'God. [See Sermon #3068, Volume 53—UNTOLD DEPTHS AND HEIGHTS.] You', 'Gott. [Siehe Predigt #3068, Band 53 — UNTOLD DEPTHS AND HEIGHTS.] Sie', null],
  ['deu', 'WHAT IS THE CHIEF END OF MAN AND THE GLORY THAT WAS HIS FROM THE FIRST DAY?', 'WHAT IS THE CHIEF END OF MAN AND THE GLORY THAT WAS HIS FROM THE FIRST DAY?', 'untranslated'],
  ['ind', 'Never! Never! Never! Never! Never!', 'Tidak pernah! '.repeat(5), null],
  ['fra', 'They seemed to ring: “Sell Him! Sell Him! Sell Him! Sell Him! Sell Him!”', `Ils semblaient sonner : « ${'Vendez-Le ! '.repeat(5)}»`, null],
  ['por', 'This must be done to a turn, and so on, and so on, and so on, and so on.', `Isto deve ficar no ponto${', e assim por diante'.repeat(4)}.`, null],
  ['spa', 'No heart! No heart! No heart! No heart!', '¡Sin corazón! '.repeat(12), 'repetition'],
  ['spa', 'He had no heart at all.', '¡Sin corazón! '.repeat(5), 'repetition'],
  ['cmn', 'Published by PASSMORE & ALABASTER, Paternoster Row, and may be had of all Booksellers.', '由 PASSMORE & ALABASTER 出版，地址：Paternoster Row，各书店均有售。', null],
  ['cmn', 'BY C. H. SPURGEON, AT THE METROPOLITAN TABERNACLE, NEWINGTON.', 'C. H. SPURGEON 于纽因顿大都会会幕教堂。', null],
  ['cmn', 'BY C. H. SPURGEON, AT THE METROPOLITAN TABERNACLE, NEWINGTON.', 'BY C. H. SPURGEON, AT THE METROPOLITAN TABERNACLE, NEWINGTON.', 'script'],
  ['cmn', sentence, `耶和华是我们的避难所。${sentence}`, 'script'],
  ['deu', 'III. And now WHAT IS, WHAT SHOULD BE, THE INFLUENCE OF THIS DOCTRINE UPON MEN?', 'III. Und nun: WAS IST und WAS SOLLTE DER EINFLUSS DIESER LEHRE AUF DIE MENSCHEN SEIN?', null],
  ['deu', sentence, sentence, 'untranslated'],
  ['por', 'Do you see it?', '你们看见了吗？', 'script'],
  ['rus', 'He is in Christ.', 'Он в المسيх.', 'script'],
  ['kor', 'He is less than nothing.', '그분은 무(無)보다 못합니다.', null],
  ['kor', 'These people despised religion.', '这些人들은 종교를 경멸하였습니다.', 'script'],
  ['jpn', 'The Lord is my light.', '主はわたしの光です。', null],
  ['ell', 'God is love.', 'Ο Θεός είναι αγάπη.', null],
  ['cmn', 'The Greek word pneuma is translated breath.', '“πνεῦμα”这个希腊词被翻译为“气息”。', null],
  ['cmn', sentence, '。', 'length'],
  ['spa', sentence, 'El Señor es fiel.', 'length'],
  ['spa', 'The Greek word is λόγος.', 'La palabra griega es λόγος.', null],
  ['ron', 'All Judea was devastated.', 'Tot Județul a fost devastat.', 'biblical-name'],
  ['ron', 'All Judea was devastated.', 'Toată Iudeea a fost pustiită.', null],
  ['ron', 'The people of Judaea.', 'Poporul Județului.', 'biblical-name'],
  ['ron', 'The people of Judaea.', 'Poporul Iudeei.', null],
  ['ron', 'Judea is not a county.', 'Iudeea nu este un județ.', null],
  ['ron', 'O Lord, I will praise You.', 'Domnule, Te voi lăuda.', 'biblical-address'],
  ['ron', 'O Lord, I will praise You.', 'Doamne, Te voi lăuda.', null],
];

test('refrains, names and German words are not mistaken for failures', () => {
  for (const [code, english, translated, expected] of checked) assert.equal(segmentProblem(languageByCode.get(code), english, translated), expected, `${code}: ${translated}`);
});

test('the worker makes the same checks, and translates a scrap with its sentence', { skip: !python }, () => {
  const script = `
import json, sys, threading
sys.path.insert(0, sys.argv[1])
import translator as t
data = json.load(sys.stdin)
class Model:
    chunk = 2200
    seen = []
    def ask(self, system, user, *rest, **more):
        self.seen.append(user)
        return data["reply"]
def run(reply, code, segments):
    data["reply"] = reply
    worker = t.Worker(None, Model(), [], 1, 2, 1)
    return worker.translate({"title": "T", "segments": segments}, {**data["languages"][code]}, threading.Event())
segments = [{"id": "p1", "text": "We have had so little of"}, {"id": "p2", "text": "it!"}, {"id": "p3", "text": "Amen."}]
out = {"checks": [t.problem(data["languages"][c], e, x) for c, e, x, _ in data["cases"]],
       "fra": run("<<p1>>\\nNous en avons eu si peu !\\n<<p3>>\\nAmen.", "fra", segments),
       "cmn": run("<<p1>>\\n我们所得的实在太少了！\\n<<p3>>\\n阿们。", "cmn", segments),
       "asked": "it!" in Model.seen[0] and "<<p2>>" not in Model.seen[0],
       "whole": t.join_scraps([{"id": "p1", "text": "Is it here?”"}, {"id": "p2", "text": "and the answer is—"}])[1],
       "capitals": [t.join_scraps([{"id": "p1", "text": a}, {"id": "p2", "text": b}])[1] == {"p2": "p1"} for a, b in data["pairs"]]}
Model.seen.clear()
try: run("<<p1>>\\n", "fra", segments[:1])
except ValueError as error: out["rejected"] = error.rejected["id"]
Model.seen.clear()
try: run("<<p3>>\\n阿们。", "fra", segments[2:])
except ValueError: pass
out["hints"] = [text.count("refused because it was not written in French") for text in Model.seen if "<<p3>>" in text]
print(json.dumps(out))`;
  const pairs = [['will I trust in', 'Him.”'], ['it is the very', 'Word of God.'], ['the communion of the blood of', 'Christ?”'], ['Then it is,', '“Give me Christ or else I die;'], ['since the precept came', 'With a convincing power and light,'], ['It is finished.', 'Amen.']];
  const input = JSON.stringify({ cases: checked, pairs, languages: Object.fromEntries(languages.map(language => [language.code, language])) });
  const out = JSON.parse(execFileSync(python, ['-c', script, fileURLToPath(new URL('../colab', import.meta.url))], { input, encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' } }));
  assert.deepEqual(out.checks, checked.map(entry => entry[3]));
  assert.deepEqual(out.fra, { p1: 'Nous en avons eu si', p2: 'peu !', p3: 'Amen.' });
  assert.deepEqual(out.cmn, { p1: '我们所得的实在太', p2: '少了！', p3: '阿们。' });
  assert.equal(out.asked, true);
  assert.deepEqual(out.whole, {});
  assert.equal(out.rejected, 'p1');
  assert.deepEqual(out.capitals, [true, true, true, false, false, false]);
  assert.deepEqual(out.hints, [0, 1, 1, 1, 1], 'the model is told why its answer was refused');
});

test('Romanian drafts are edited against the original English before submission', { skip: !python && 'Python is not installed' }, () => {
  const script = `
import json, sys, threading
sys.path.insert(0, sys.argv[1])
import translator as t
class Model:
    calls = []
    def ask(self, system, user, *args):
        self.calls.append((system, user))
        if len(self.calls) == 1:
            return "<<p1>>\\nTe-ai îngrijorat pe mine și mă îmbraci cu milă."
        return "<<p1>>\\nTe-ai mâniat pe mine și mă mângâi."
model = Model()
language = json.load(sys.stdin)
result = t.translate_chunk(model, language, "A New Song for New Hearts",
    [("p1", "You were angry with me, and You comfort me.")], "", threading.Event())
class Slips:
    """Drafts both paragraphs well, and spoils the second one whenever it proofreads."""
    def __init__(self, spoil): self.spoil, self.asked = spoil, []
    def ask(self, system, user, *args):
        names = [name for name in ("p1", "p2") if f"<<{name}>>" in user]
        if "Romanian draft" not in user: return "\\n".join(f"<<{name}>>\\nDomnul este bun." for name in names)
        self.asked.append(names)
        return "\\n".join(f"<<{name}>>\\n" + ("主" if name in self.spoil else "English: The Lord is good.\\nRomanian draft: Bun este Domnul.") for name in names)
def slips(*spoil):
    model = Slips(spoil)
    try: return [t.translate_chunk(model, language, "T", [("p1", "The Lord is good."), ("p2", "The Lord is good.")], "", threading.Event()), model.asked]
    except ValueError as error: return [str(error), model.asked]
print(json.dumps({"result": result, "calls": model.calls, "one": slips("p2"), "both": slips("p1", "p2")}))
`;
  const out = JSON.parse(execFileSync(python, ['-c', script, fileURLToPath(new URL('../colab', import.meta.url))], {
    input: JSON.stringify(languageByCode.get('ron')), encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
  }));
  assert.deepEqual(out.result, { p1: 'Te-ai mâniat pe mine și mă mângâi.' });
  assert.equal(out.calls.length, 2);
  assert.match(out.calls[0][0], /Iudeea/);
  assert.match(out.calls[1][1], /\[p1\] You were angry with me/);
  assert.match(out.calls[1][1], /Romanian draft to correct:\n\n<<p1>>\nTe-ai îngrijorat/);
  assert.deepEqual(out.one, [{ p1: 'Bun este Domnul.', p2: 'Domnul este bun.' }, [['p1', 'p2'], ['p2'], ['p2']]], 'one paragraph does not cost the sermon');
  assert.match(out.both[0], /proofreading/);
});

test('a word with letters of another alphabet is asked for by itself, and the sentence proofread', { skip: !python && 'Python is not installed' }, () => {
  const script = `
import json, sys, threading
sys.path.insert(0, sys.argv[1])
import translator as t
languages = json.load(sys.stdin)
class Gemma:
    """Writes the same wrong letters every time, unless it is asked for the word alone."""
    def __init__(self, slip, words, fixed): self.slip, self.words, self.fixed, self.seen = slip, words, fixed, []
    def ask(self, system, user, *rest, **more):
        self.seen.append(user)
        return self.fixed if "Proofread" in user else self.words if "five different" in user else f"<<p1>>\\n{self.slip}"
def run(code, english, *replies):
    model = Gemma(*replies)
    try: return [t.translate_chunk(model, languages[code], "T", [("p1", english)], "", threading.Event())["p1"], model.seen]
    except ValueError: return [None, model.seen]
stone = "I have raised my Ebenezer in Your name, for You have helped me until this day."
slip = "Я воздвиг мой Е벤езер во имя Твое, ибо Ты помогал мне до сего дня."
good = "Я воздвиг мой Авен-Езер во имя Твое, ибо Ты помогал мне до сего дня."
king = "It would have stood if he had knocked away Joab and Abishai."
print(json.dumps({"rus": run("rus", stone, slip, "1. Е벤езер\\n2. Авен-Езер", good), "worse": run("rus", stone, slip, "Авен-Езер", slip)[0], "none": run("rus", stone, slip, "Е벤езер", good)[0],
    "short": run("rus", stone, slip, "Авен-Езер", "Авен-Езер")[0],
    "cmn": [text for text in run("cmn", king, "他若除去约押和亚比शै，国度仍会稳固。", "亚比筛", "他若除去约押和亚比筛，国度仍会稳固。")[1] if "Proofread" in text],
    "marks": t.with_gaps("Latin", "from that moment", "sich vonนั้น Augenblick an")}))`;
  const out = JSON.parse(execFileSync(python, ['-c', script, fileURLToPath(new URL('../colab', import.meta.url))], { input: JSON.stringify(Object.fromEntries(['rus', 'cmn'].map(code => [code, languageByCode.get(code)]))), encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' } }));
  const [text, seen] = out.rus;
  assert.equal(text, 'Я воздвиг мой Авен-Езер во имя Твое, ибо Ты помогал мне до сего дня.');
  assert.match(seen[0], /Ebenezer is Авен-Езер/, 'the usual spelling of the name is given from the start');
  const alone = seen.find(user => user.includes('five different'));
  assert.ok(alone.includes('мой ___ во имя') && !/\p{Script=Hangul}/u.test(alone), 'the wrong letters are not shown again');
  assert.deepEqual([out.worse, out.none, out.short], [null, null, null], 'nothing is accepted that still fails or lost its text');
  assert.ok(out.cmn[0].includes('约押和亚比筛，'), 'what stands beside the gap is not doubled');
  assert.equal(out.marks, 'sich ___ Augenblick an');
});

test('an account always has the same worker code until it is replaced', async t => {
  const { call, db } = await site(t, Array.from({ length: 40 }, (_, index) => sermon(`s${index}`, 1)));
  assert.equal((await call('code', { send: {} })).status, 401);
  const show = async as => (await call('code', { as, send: {} })).code;
  const claim = (code, limit) => call('claim', { code, send: { languages: ['spa'], limit } });
  const code = await show(1);
  assert.match(code, /^nw_[a-f0-9]{64}$/);
  const job = (await claim(code, 2)).jobs.find(entry => entry.slug !== interfaceSlug);
  assert.equal(await show(1), code);
  assert.equal((await call('heartbeat', { code, send: { leases: [job.lease] } })).held.length, 1, 'showing it again leaves the worker alone');
  assert.equal((await call(`jobs/spa/${job.slug}/complete`, { code, send: { lease: job.lease, model: 'test/model', segments: answer(job) } })).state, 'review');
  // A code from before, which the account may still use somewhere, counts towards the same limit.
  const earlier = `nw_${'e'.repeat(64)}`;
  db.prepare('INSERT INTO background_grant VALUES (1, ?, ?)').run(createHash('sha256').update(earlier).digest('hex'), Date.now() + 1e7);
  // Its other computers are busy with most of what one account may hold.
  const busy = db.prepare("INSERT INTO translation_job (lang, slug, state, owner, grant, lease, lease_until) VALUES ('fra', ?, 'leased', 1, ?, ?, ?)");
  for (let index = 0; index < 487; index++) busy.run(`busy-${index}`, createHash('sha256').update(earlier).digest('hex'), `busy-${index}`, Date.now() + 1e6);
  const replies = [];
  for (let round = 0; round < 4; round++) replies.push(await claim(round % 2 ? code : earlier, 5));
  assert.deepEqual(replies.map(reply => [reply.status, reply.jobs.length]), [[200, 5], [200, 5], [200, 2], [200, 0]], 'two codes share one limit, and a worker at the limit waits');
  assert.ok(replies.at(-1).remaining > 0, 'it is not told that everything is finished');
  assert.match(replies.at(-1).reason, /already holds 500 sermons/);
  const other = await show(2);
  assert.notEqual(other, code);
  assert.ok((await claim(other, 1)).jobs.length, 'another account is not held back');
  const { code: next } = await call('code', { as: 1, send: { replace: true } });
  assert.notEqual(next, code);
  assert.equal(await show(1), next);
  for (const old of [code, earlier]) assert.equal((await claim(old, 1)).status, 401);
  assert.equal((await claim(other, 1)).status, 200);
  assert.ok((await claim(next, 1)).jobs.length, 'the leases of the old codes no longer count');
});

test('revisions of whole sermons leave most workers to new sermons', async t => {
  const long = Array.from({ length: 14 }, (_, index) => sermon(`long${String(index).padStart(2, '0')}`, 15));
  const { call, data, db, queue, root } = await site(t, [...long, sermon('new1'), sermon('new2')]);
  const folder = join(root, 'library', 'texts', 'spa');
  await mkdir(folder, { recursive: true });
  for (const entry of long) {
    const source = cleanSermon(entry);
    const text = answer({ segments: segmentsOf(source) });
    await writeFile(join(folder, `${entry.id}.json`), JSON.stringify({ id: entry.id, language: 'spa', sourceHash: segmentsHash(segmentsOf(source)), model: 'old/model', title: text.title, scripture: text.scripture, subtitle: null,
      blocks: source.blocks.map(block => ({ ...block, text: entry.id === 'long05' && block.id !== 'p1' ? text[block.id] : '因为' })) }));
  }
  await queue.adopt();
  assert.equal(await queue.inspect({ pause: 0 }), 14);
  assert.equal((await call('languages')).languages.find(entry => entry.code === 'spa').improving, 13);
  const { code } = await call('code', { as: 2, send: {} });
  const order = [];
  for (let turn = 0; turn < 17; turn++) order.push((await call('claim', { code, send: { languages: ['spa'] } })).jobs[0]?.slug);
  assert.equal(order[0], 'long05', 'a small repair comes first');
  assert.deepEqual(order.slice(1, 13), long.map(({ id }) => id).filter(id => id !== 'long05').slice(0, 12), 'twelve revisions at once');
  assert.deepEqual(order.slice(13, 16), [interfaceSlug, 'new1', 'new2'], 'then new sermons');
  assert.equal(order[16], 'long13', 'with nothing new left, revisions take every worker');
  const person = (await call('admin/status', { as: 2 })).contributors.find(({ id }) => id === 2);
  assert.equal(person.active, 17, 'repairs count as in progress');
  assert.equal(db.prepare('SELECT count(*) AS count FROM translation_repair').get().count, 14);

  // Romanian revisions that failed under the faulty worker get new tries when the site starts; later failures do not.
  const add = db.prepare("INSERT INTO translation_repair (lang, slug, ids, failures, reason, changed) VALUES (?, ?, '[]', 3, 'bad', ?)");
  for (const [lang, slug, day] of [['ron', 'old', 25], ['ron', 'late', 27], ['spa', 'old', 25]]) add.run(lang, slug, Date.UTC(2026, 11, day));
  createTranslationQueue({ db, root, data, origin: 'https://example.test', grants: {} });
  assert.deepEqual(db.prepare("SELECT lang, slug FROM translation_repair WHERE failures = 0 AND slug IN ('old', 'late')").all().map(row => ({ ...row })), [{ lang: 'ron', slug: 'old' }]);
});

test('bad paragraphs of published sermons are done again while they stay online', async t => {
  const first = sermon('first', 5);
  first.blocks[2].text = 'We have had so little of';
  first.blocks[3].text = 'it!';
  const { call, db, queue, root } = await site(t, [first, sermon('second')]);
  const path = join(root, 'library', 'texts', 'spa', 'first.json');
  const read = async () => JSON.parse(await readFile(path, 'utf8'));
  const segments = segmentsOf(cleanSermon(first));
  const store = async (id, change = {}, more = {}) => {
    const source = cleanSermon(id === 'first' ? first : sermon(id));
    const text = answer({ segments: segmentsOf(source) });
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(join(path, '..', `${id}.json`), JSON.stringify({ id, language: 'spa', sourceHash: segmentsHash(segmentsOf(source)), model: 'old/model', title: text.title, scripture: text.scripture, subtitle: null,
      blocks: source.blocks.map(block => ({ ...block, text: change[block.id] ?? text[block.id] })), ...more }));
  };
  await store('first', { p1: `${spanish}因为 ${spanish}`.trim(), p3: '¡它!' });
  await store('second', {}, { scripture: null });
  await queue.adopt();
  assert.equal(await queue.inspect({ pause: 0 }), 1);
  assert.equal(await queue.inspect({ pause: 0 }), 0, 'each translation is compared once');
  const { code: admin } = await call('code', { as: 2, send: {} });
  const { code: stranger } = await call('code', { as: 1, send: {} });
  const claim = code => call('claim', { code, send: { languages: ['spa'] } });
  assert.equal((await claim(stranger)).jobs[0].slug, interfaceSlug, 'repairs go to approved contributors only');
  const reply = await claim(admin);
  const [job] = reply.jobs;
  assert.deepEqual([job.slug, job.repair, job.segments.map(({ id }) => id), reply.language.code], ['first', true, ['p1', 'p2', 'p3'], 'spa'], 'a scrap comes with its sentence');
  assert.deepEqual((await claim(admin)).jobs, [], 'nobody else gets it meanwhile');
  const send = (operation, more, code = admin) => call(`jobs/spa/first/${operation}`, { code, send: { lease: job.lease, model: 'new/model', ...more } });
  assert.deepEqual((await call('heartbeat', { code: admin, send: { leases: [job.lease] } })).held, [job.lease]);
  const good = { p1: spanish.repeat(2).trim(), p2: 'Hemos tenido tan', p3: 'poco!' };
  assert.equal((await send('complete', { segments: { ...good, p1: '因为' } })).status, 422);
  assert.equal((await send('complete', { segments: { ...good, p4: spanish } })).status, 422, 'only what was asked for');
  assert.equal((await send('complete', { segments: good }, stranger)).status, 409);
  assert.match((await read()).blocks[1].text, /因为/, 'the sermon stays online as it was');
  assert.equal((await send('complete', { segments: good })).state, 'published');
  const after = await read();
  assert.deepEqual(after.blocks.map(block => block.text).slice(1, 4), Object.values(good));
  assert.equal(after.blocks[4].text, answer({ segments }).p4);
  assert.deepEqual([after.model, after.repaired.model, after.repaired.segments], ['old/model', 'new/model', ['p1', 'p2', 'p3']]);
  assert.equal(db.prepare('SELECT count(*) AS count FROM translation_repair').get().count, 0);
  assert.equal(db.prepare("SELECT count(*) AS count FROM translation_job WHERE state = 'published'").get().count, 2);
  // One that keeps failing is set aside, and its old text stays online.
  await store('second', { p1: '因为' });
  db.exec("UPDATE translation_job SET checked = NULL WHERE slug = 'second'");
  assert.equal(await queue.inspect({ pause: 0 }), 1);
  for (let round = 0; round < 3; round++) {
    const [again] = (await claim(admin)).jobs;
    assert.equal(again.slug, 'second');
    await call('jobs/spa/second/release', { code: admin, send: { lease: again.lease, reason: 'bad', rejected: { id: 'p1', text: 'x' } } });
    assert.deepEqual((await claim(admin)).jobs, [], 'not again at once');
    db.exec('UPDATE translation_repair SET changed = 0');
  }
  const status = await call('admin/status', { as: 2 });
  assert.deepEqual(status.failed.map(({ slug, repair, rejected }) => [slug, repair, rejected.id]), [['second', 1, 'p1']]);
  assert.equal(status.repairs[0].failed, 1);
  assert.equal((await claim(admin)).remaining, 0);
  assert.equal((await call('admin/retry', { as: 2, send: {} })).retried, 1);
  assert.equal((await claim(admin)).jobs[0].slug, 'second');
});

test('older Romanian machine editions receive a complete revision once', async t => {
  const original = sermon('a-new-song-for-new-hearts');
  const { call, db, queue, root } = await site(t, [original]);
  const source = cleanSermon(original);
  const segments = segmentsOf(source);
  const translated = 'Domnul este adăpostul nostru, iar cel ce se încrede în El nu va fi dat de rușine înaintea vrăjmașilor săi. ';
  const result = Object.fromEntries(segments.map(({ id, text }) => [id, id === 'title' ? 'O predică' : id === 'scripture' ? 'Ioan 3:16' : translated.repeat(Math.max(1, Math.round(text.length / sentence.length))).trim()]));
  const folder = join(root, 'library', 'texts', 'ron');
  const path = join(folder, original.id + '.json');
  await mkdir(folder, { recursive: true });
  await writeFile(path, JSON.stringify({ id: original.id, language: 'ron', method: 'machine', sourceHash: segmentsHash(segments), title: result.title, scripture: result.scripture, model: 'old/model', blocks: source.blocks.map(block => ({ ...block, text: result[block.id] })) }));
  await queue.adopt();
  assert.equal(await queue.inspect({ pause: 0 }), 1);
  const { code } = await call('code', { as: 2, send: {} });
  assert.equal((await call('claim', { code, send: { languages: ['ron'] } })).jobs[0].slug, interfaceSlug, 'an older worker is not given work that the site would refuse');
  const { jobs: [job] } = await call('claim', { code, send: { languages: ['ron'], romanianRevision: 1 } });
  assert.equal(job.slug, original.id);
  assert.equal(job.repair, true);
  assert.deepEqual(job.segments, segments);
  const send = { lease: job.lease, model: 'new/model', segments: result };
  assert.equal((await call(`jobs/ron/${job.slug}/complete`, { code, send })).status, 409);
  assert.equal((await call(`jobs/ron/${job.slug}/complete`, { code, send: { ...send, romanianRevision: 1 } })).state, 'published');
  assert.equal(JSON.parse(await readFile(path, 'utf8')).romanianRevision, 1);
  db.exec("UPDATE translation_job SET checked = NULL");
  assert.equal(await queue.inspect({ pause: 0 }), 0);
});

test('sermons that failed come after the others, also when they are tried again', async t => {
  const { call } = await site(t, ['one', 'two', 'three'].map(name => sermon(name, 1)));
  const { code } = await call('code', { as: 1, send: {} });
  const next = async () => (await call('claim', { code, send: { languages: ['spa'] } })).jobs[0];
  const release = (job, reason) => call(`jobs/spa/${job.slug}/release`, { code, send: { lease: job.lease, reason } });
  const first = await next();
  assert.equal(first.slug, interfaceSlug);
  const one = await next();
  assert.equal(one.slug, 'one');
  await release(one, 'bad');
  const others = [await next(), await next()];
  assert.deepEqual(others.map(job => job.slug), ['two', 'three']);
  for (let round = 0; round < 2; round++) {
    const again = await next();
    assert.equal(again.slug, 'one');
    await release(again, 'bad');
  }
  assert.equal(await next(), undefined, 'set aside');
  assert.equal((await call('admin/retry', { as: 2, send: {} })).retried, 1);
  await release(others[1]);
  assert.deepEqual([(await next()).slug, (await next()).slug], ['three', 'one']);
});

test('difficult sermons do not stop a worker, but a broken model does', { skip: !python && 'Python is not installed' }, () => {
  const script = `
import json, sys
sys.path.insert(0, sys.argv[1])
import translator as t
language = json.load(sys.stdin)
class Site:
    def __init__(self): self.claims = 0
    def post(self, path, payload):
        if path != "claim": return {}
        self.claims += 1
        return {"remaining": 1, "language": language, "jobs": [{"lang": "fra", "slug": "s", "title": "T", "lease": str(self.claims),
            "segments": [{"id": "p1", "text": "Amen."}, {"id": "p2", "text": "Hallelujah."}]}]}
class Model:
    chunk, label = 1000, "test"
    def __init__(self, reply): self.reply, self.seen = reply, []
    def ask(self, system, user, *rest, **more):
        self.seen.append("for context only" in user)
        return self.reply
def claims(reply):
    site = Site()
    worker = t.Worker(site, Model(reply), [], 1, 1, 40)
    wait = worker.stopping.wait
    worker.stopping.wait = lambda seconds=None: wait(0 if seconds == 10 else seconds)
    return [worker.run(), site.claims]
model = Model("<<p2>>\\n")
try: t.translate_chunk(model, language, "T", [("p2", "Hallelujah.")], "Amen.", t.threading.Event())
except ValueError: pass
print("\\n" + json.dumps([claims("<<p1>>\\nAmen."), claims("<<p1>>\\n"), model.seen]))`;
  const out = execFileSync(python, ['-c', script, fileURLToPath(new URL('../colab', import.meta.url))], { input: JSON.stringify(languageByCode.get('fra')), encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' } });
  assert.deepEqual(JSON.parse(out.trim().split('\n').at(-1)), [[1, 24], [1, 6], [true, true, true, false, false]]);
});

test('a long paragraph with a stray word is finished a few sentences at a time', { skip: !python && 'Python is not installed' }, () => {
  const script = `
import http.server, json, sys, threading
sys.path.insert(0, sys.argv[1])
import translator as t
language = json.load(sys.stdin)
sentence = "He will freely forgive you every sin and every wrong that you have done, number %d. "
english = "".join(sentence % n for n in range(12)).strip()
seen, strict = [], [False]
class Server(http.server.BaseHTTPRequestHandler):
    def log_message(self, *rest): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/tokenize":
            return self.reply(200, {"tokens": [ord(char) for char in body["prompt"]]})
        user, bias = body["messages"][1]["content"], body.get("logit_bias")
        if bias and strict[0]: return self.reply(400, {"error": "unknown setting"})
        text = user.split("<<p1>>\\n")[1].split("\\n\\n")[0]
        seen.append([len(text), sorted(bias or {}), body["repetition_penalty"], "每一个" in user])
        # Slips in long texts, and in the sentences with 5 unless the word is blocked.
        slip = len(text) > 600 or "number 5" in text and not bias and not strict[0]
        self.reply(200, {"choices": [{"message": {"content": "<<p1>>\\n" + ("Er vergibt euch eure每一个 Sünde. " if slip else "") + text.replace("He will freely forgive you every sin and every wrong that you have done, number", "Er wird euch jede Schuld und alles Unrecht gerne und ganz vergeben, Nummer")}}]})
    def reply(self, status, value):
        data = json.dumps(value).encode()
        self.send_response(status); self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Server)
threading.Thread(target=server.serve_forever, daemon=True).start()
model = t.Model(f"http://127.0.0.1:{server.server_port}/v1", "m", "m", True)
def run():
    seen.clear()
    return t.translate_chunk(model, language, "T", [("p1", english)], "", threading.Event())["p1"]
first = run(); calls = list(seen)
class Leaves:
    banned = []
    def ask(self, system, user, *rest, banned=()):
        self.banned.append(list(banned))
        return "<<p1>>\\nDas Blut wird jede eurer Sünden ganz und gar wegspülen, werft euch nur auf ihn." if banned else "<<p1>>\\nDas Blut wird eure every Sünde ganz und gar wegspülen, werft euch nur auf ihn."
t.translate_chunk(Leaves(), language, "T", [("p1", "The blood will wash away your every sin. Only cast yourselves on Him.")], "", threading.Event())
strict[0] = True
print(json.dumps({"numbers": [n for n in range(12) if f"Nummer {n}." in first], "clean": "每" not in first, "calls": calls, "strict": "每" not in run(), "left": Leaves.banned, "forms": model.tokens(["a"])}))`;
  const out = JSON.parse(execFileSync(python, ['-c', script, fileURLToPath(new URL('../colab', import.meta.url))], { input: JSON.stringify(languageByCode.get('deu')), encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' } }));
  assert.deepEqual(out.numbers, Array.from({ length: 12 }, (_, index) => index), 'nothing is lost or repeated');
  assert.equal(out.clean, true);
  assert.deepEqual(out.calls[0].slice(1), [[], 1.03, false]);
  const blocked = [...'每一个'].map(char => String(char.codePointAt(0))).sort();
  assert.deepEqual(out.calls[1].slice(1), [blocked, 1, true], 'the stray word is named and blocked');
  assert.ok(out.calls.length > 3 && out.calls.slice(2).every(([length]) => length <= 400));
  assert.deepEqual(out.left, [[], ['every']], 'an English word is blocked as well');
  assert.deepEqual(out.forms, [32, 97]);
  assert.equal(out.strict, true, 'a server without the setting still works');
});

test('codes made before an account had one lasting code still work', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE account(id INTEGER PRIMARY KEY, email TEXT); INSERT INTO account VALUES(1,'one@example.test'),(2,'two@example.test');");
  for (const table of ['narration_grant', 'background_grant']) db.exec(`CREATE TABLE ${table} (
    account INTEGER PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE, digest TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL)`);
  const code = `nw_${'c'.repeat(64)}`;
  const lapsed = `nw_${'f'.repeat(64)}`;
  const background = `nw_${'d'.repeat(64)}`;
  const add = (table, value, account = 1, time = 1e6) => db.prepare(`INSERT INTO ${table} VALUES (?, ?, ?)`).run(account, createHash('sha256').update(value).digest('hex'), Date.now() + time);
  add('narration_grant', code);
  add('background_grant', background);
  add('narration_grant', lapsed, 2, -1e6);
  const open = () => createNarrationQueue({ db, root: '.', data: '.', reference: '', origin: '', json() {}, body() {} });
  const as = value => ({ headers: { authorization: `Bearer ${value}` } });
  const lasting = open().issue({ id: 1 }).code;
  const grants = open(); // A second start changes nothing.
  assert.equal(grants.issue({ id: 1 }).code, lasting);
  for (const value of [code, lasting]) assert.equal(grants.authorize(as(value)).account, 1);
  assert.equal(grants.authorize(as(background), true).account, 1);
  assert.equal(grants.authorize(as(lapsed)).account, 2, 'its 48 hours no longer matter');
  for (const table of ['narration_grant', 'background_grant']) assert.equal(db.prepare(`SELECT min(expires) AS first FROM ${table}`).get().first, Number.MAX_SAFE_INTEGER);
  grants.revoke(2);
  open();
  assert.throws(() => grants.authorize(as(lapsed)), { status: 401 }, 'a replaced code stays dead');
  assert.equal(db.prepare('SELECT count(*) AS count FROM narration_grant').get().count, 2);
  db.prepare('DELETE FROM account WHERE id = 1').run();
  assert.throws(() => grants.authorize(as(code)), { status: 401 });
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
  assert.equal((await claim(second)).jobs[0].slug, 'three', 'the others come first');
  const again = (await claim(second)).jobs[0];
  assert.equal(again.slug, 'two');
  await fail(second, again);
  assert.deepEqual((await claim(second)).jobs, []);
  assert.equal(db.prepare("SELECT failures FROM translation_job WHERE slug = 'two'").get().failures, 0);
  const { code } = await call('code', { as: 1, send: {} });
  assert.ok((await claim(code)).jobs.some(job => job.slug === 'two'));
  const status = await call('admin/status', { as: 2 });
  assert.deepEqual([status.contributors[0].id, status.contributors[0].review, status.contributors[0].trusted], [0, 1, false]);
  assert.equal((await call('admin/sample?account=0', { as: 2 })).slug, 'one');
  assert.deepEqual(await call('admin/trust', { as: 2, send: { account: 0 } }), { status: 200, trusted: false, published: 1 });
  await access(join(root, 'library', 'texts', 'spa', 'one.json'));
});

test('the Gemma API worker keeps to the free limits and does not blame a sermon for them', { skip: !python && 'Python is not installed' }, async t => {
  const long = sermon('long', 6);
  long.blocks[2].text = sentence.repeat(60).trim();
  const { call, data, db, origin, root } = await site(t, [long]);
  await copyFile(new URL('../colab/launcher.py', import.meta.url), join(data, 'launcher.py'));
  let requests = 0;
  const google = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const reply = (status, value) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (req.headers['x-goog-api-key'] !== 'test-key') return reply(400, { error: { code: 400, message: 'API key not valid.' } });
    if (req.method === 'GET') return reply(200, { name: 'models/gemma-4-26b-a4b-it' });
    assert.equal(req.url, '/v1beta/models/gemma-4-26b-a4b-it:generateContent');
    const { contents, systemInstruction, generationConfig } = JSON.parse(raw);
    assert.equal(generationConfig.thinkingConfig.thinkingLevel, 'minimal');
    if (++requests === 1) return reply(429, { error: { code: 429, message: 'Slow down', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '0.5s' }] } });
    if (requests === 2) return reply(503, { error: { code: 503, message: 'Overloaded' } });
    const parts = contents[0].parts[0].text.split(/<<([a-z]+\d*(?:~\d+)?)>>\n/).slice(1);
    let text = '';
    for (let i = 0; i < parts.length; i += 2) {
      const [id, english] = [parts[i], parts[i + 1].trim()];
      text += `<<${id}>>\n${/interface/.test(systemInstruction.parts[0].text) ? english.replace(/(\{[a-z]\})|[a-z]+/gi, (word, hole) => hole || [...word].reverse().join('')) : translate({ id, text: english })}\n`;
    }
    reply(200, { candidates: [{ content: { parts: [{ text: 'Let me think.', thought: true }, { text }] } }] });
  }).listen(0, '127.0.0.1');
  await once(google, 'listening');
  t.after(() => { google.close(); google.closeAllConnections(); });
  const { code } = await call('code', { as: 2, send: {} });
  const run = async (key, ...more) => {
    const worker = spawn(python, ['-B', '-u', '-c', `
import runpy, sys, time
sleep = time.sleep
time.sleep = lambda seconds: sleep(min(seconds, 0.6))
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")`, fileURLToPath(new URL('../colab/translator.py', import.meta.url)), origin, '--gemini', '--languages', 'spa',
      '--endpoint', `http://127.0.0.1:${google.address().port}/v1beta`, '--limit', '2', ...more], { env: { ...process.env, PYTHONUTF8: '1', GEMINI_API_KEY: key } });
    let output = '';
    for (const stream of [worker.stdout, worker.stderr]) stream.on('data', chunk => { output += chunk; });
    worker.stdin.end(`${code}\n`);
    const [status] = await once(worker, 'close');
    return { status, output };
  };
  const wrong = await run('wrong-key');
  assert.equal(wrong.status, 77, wrong.output);
  assert.match(wrong.output, /API key not valid/);
  assert.doesNotMatch(wrong.output, /wrong-key/);
  assert.match((await run('test-key', '--jobs', '0')).output, /--jobs: must be 1 or more/);
  const { output } = await run('test-key', '--jobs', '1', '--requests', '5');
  assert.match(output, /1 sermons and 5 requests at once/, output);
  assert.match(output, /Google asked to slow down/, output);
  assert.match(output, /Waiting for Google, not for the site: Overloaded \(503\)/, output);
  assert.match(output, /Finished 2 sermons/, output);
  const edition = JSON.parse(await readFile(join(root, 'library', 'texts', 'spa', 'long.json'), 'utf8'));
  assert.equal(edition.model, 'google/gemma-4-26b-a4b-it');
  assert.ok(edition.blocks[2].text.startsWith('El Señor es') && edition.blocks[2].text.length > 5000);
  assert.equal(db.prepare('SELECT max(failures) AS failures FROM translation_job').get().failures, 0);
});

test('the site runs Gemma itself, and its work waits for review on its own line', { skip: !python && 'Python is not installed' }, async t => {
  const { call, data, db, origin, queue, root } = await site(t, [sermon('one'), sermon('two')]);
  const google = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const reply = (status, value) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (req.headers['x-goog-api-key'] !== 'test-key') return reply(400, { error: { code: 400, message: 'API key not valid.' } });
    if (req.method === 'GET') return reply(200, {});
    const parts = JSON.parse(raw).contents[0].parts[0].text.split(/<<([a-z]+\d*(?:~\d+)?)>>\n/).slice(1);
    let text = '';
    for (let i = 0; i < parts.length; i += 2) text += `<<${parts[i]}>>\n${translate({ id: parts[i], text: parts[i + 1].trim() })}\n`;
    reply(200, { candidates: [{ content: { parts: [{ text }] } }] });
  }).listen(0, '127.0.0.1');
  await once(google, 'listening');
  t.after(() => { google.close(); google.closeAllConnections(); });
  const run = async (key, last, name = python) => {
    let output = '';
    let stop;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(output)), 30000);
      stop = startGemma({ site: origin, data, key, python: name, identify: queue.adoptWorker, options: ['--languages', 'spa', '--limit', '1', '--endpoint', `http://127.0.0.1:${google.address().port}/v1beta`],
        log: line => { output += `${line}\n`; if (last.test(line)) { clearTimeout(timer); resolve(); } } });
    });
    stop();
    return output;
  };
  const wrong = await run('wrong-key', /Correct the problem/);
  assert.match(wrong, /Gemma: Gemma cannot be used: API key not valid/);
  assert.doesNotMatch(wrong, /wrong-key/);
  assert.match(await run('test-key', /cannot run here/, 'no-such-python'), /Python is not installed/);
  const output = await run('test-key', /the worker ended \(0\)/);
  assert.match(output, /sent for review/, output);
  assert.doesNotMatch(output, /test-key|an_[a-f0-9]{8}/);
  assert.deepEqual({ ...db.prepare("SELECT state, owner, model FROM translation_job WHERE slug = 'one'").get() }, { state: 'review', owner: null, model: 'google/gemma-4-26b-a4b-it' });
  await access(join(data, 'gemma', 'launcher.py'));
  // Another computer without an account has a line of its own, even if it names the same model.
  const code = 'an_' + 'c'.repeat(64);
  const [job] = (await call('claim', { code, send: { languages: ['spa'] } })).jobs;
  await call(`jobs/spa/${job.slug}/complete`, { code, send: { lease: job.lease, model: 'google/gemma-4-26b-a4b-it', segments: answer(job) } });
  const lines = async () => Object.fromEntries((await call('admin/status', { as: 2 })).contributors.map(line => [line.id, [line.email, line.review, line.published]]));
  assert.deepEqual(await lines(), { 0: ['Computers without an account', 1, 0], '-1': ['Gemma on this site', 1, 0] });
  assert.equal((await call('admin/sample?account=-1', { as: 2 })).slug, 'one');
  assert.equal((await call('admin/trust', { as: 2, send: { account: -1 } })).published, 1);
  assert.deepEqual(await lines(), { 0: ['Computers without an account', 1, 0], '-1': ['Gemma on this site', 0, 1] });
  await access(join(root, 'library', 'texts', 'spa', 'one.json'));
  assert.equal((await call('admin/reject', { as: 2, send: { account: 0 } })).rejected, 1);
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

test('existing translations of a sermon with a wrong passage are corrected once', async t => {
  const rock = { id: 'god-alone-the-salvation-of-his-people', title: 'God Alone', scripture: 'Psalms 92:2', blocks: [{ id: 'p1', type: 'paragraph', text: '"He only is my rock and my salvation."—Psalm 92:2.' }, { id: 'p2', type: 'paragraph', text: sentence }] };
  const baptism = { id: 'christian-baptism', title: 'Christian Baptism', scripture: 'Joel 2:12', blocks: [{ id: 'p1', type: 'paragraph', text: '"Buried with Him in Baptism." Colossians 2:12.' }] };
  const { call, queue, root } = await site(t, [rock, baptism, sermon('other')]);
  const folder = join(root, 'library', 'texts', 'spa');
  await mkdir(folder, { recursive: true });
  const store = (source, scripture, blocks) => writeFile(join(folder, `${source.id}.json`), JSON.stringify({
    id: source.id, language: 'spa', title: 'Título', scripture, model: 'test', sourceHash: segmentsHash(segmentsOf(cleanSermon(source, { corrected: false }))),
    blocks: blocks.map((text, index) => ({ id: `p${index + 1}`, text })),
  }));
  await store(rock, 'Salmos 92:2', ['«Él solo es mi roca.»—Salmo 92:2.', 'Texto.']);
  await store(baptism, 'Joel 2:12', ['«Sepultados con Él.» Colosenses 2:12.']);
  await queue.adopt();
  await queue.adopt();
  const read = async id => JSON.parse(await readFile(join(folder, `${id}.json`), 'utf8'));
  const { titles } = await call('titles/spa');
  assert.equal(titles[rock.id][1], 'Salmos 62:2');
  assert.equal((await read(rock.id)).blocks[0].text, '«Él solo es mi roca.»—Salmo 62:2.');
  assert.equal((await read(rock.id)).sourceHash, segmentsHash(segmentsOf(cleanSermon(rock))));
  assert.equal(titles[baptism.id][1], null, 'a wrong book falls back to the corrected English reference');
  assert.equal((await read(baptism.id)).blocks[0].text, '«Sepultados con Él.» Colosenses 2:12.');
});
