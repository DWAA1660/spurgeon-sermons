import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { workerFiles } from '../worker-files.mjs';

const python = ['python3', 'python'].find(name => { try { execFileSync(name, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } });
const code = `nw_${'a'.repeat(64)}`;
const source = name => fileURLToPath(new URL(`../${name}`, import.meta.url));

// Runs the real launcher against a site whose worker files change while it works.
async function harness(t, kind, entry, names, reply) {
  const data = await mkdtemp(join(tmpdir(), 'spurgeon-update-test-'));
  const [site, home] = [join(data, 'site'), join(data, 'home')];
  await mkdir(site); await mkdir(home);
  await copyFile(source('colab/launcher.py'), join(site, 'launcher.py'));
  await copyFile(source('colab/launcher.py'), join(home, 'launcher.py'));
  const bundle = workerFiles(entry, Object.fromEntries(names.map(name => [name, pathToFileURL(join(site, name))])));
  const claims = [];
  const server = createServer(async (req, res) => {
    const route = req.url.replace(`/api/${kind}/`, '');
    if (req.headers.authorization !== `Bearer ${code}`) return res.writeHead(401).end('{"error":"expired"}');
    if (await bundle.handle(req, res, route)) return;
    let raw = ''; for await (const chunk of req) raw += chunk.toString('latin1');
    const input = req.headers['content-type'] === 'application/json' ? JSON.parse(raw) : raw;
    let answer;
    if (route === 'claim') {
      const update = await bundle.update(input.version);
      if (!update) claims.push(input);
      answer = update ? { update, jobs: [], job: null } : await reply(route, input, claims.length);
    } else answer = await reply(route, input, claims.length);
    if (Buffer.isBuffer(answer)) return res.end(answer);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer ?? { ok: true }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.close(); server.closeAllConnections(); await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  const start = (args, script = join(home, 'launcher.py'), env = {}) => {
    const child = spawn(python, ['-B', '-u', script, `http://127.0.0.1:${server.address().port}`, ...args], { cwd: home, env: { ...process.env, PYTHONUTF8: '1', SPURGEON_POLL: '0.3', ...env } });
    t.after(() => child.kill());
    const run = { output: '', status: null };
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { run.output += chunk; });
    child.stdin.end(`${code}\n`);
    run.closed = once(child, 'close').then(([status]) => { run.status = status; return status; });
    return run;
  };
  const publish = (name, content) => writeFile(join(site, name), content);
  return { claims, home, publish, site, start };
}

// A worker as small as possible: it claims, says which version it is and marks the sermon as done.
const worker = (label, before = '') => `
import json, os, sys, time, urllib.request
from pathlib import Path
code = sys.stdin.readline().strip()
print("start ${label}", flush=True)
${before}
while True:
    request = urllib.request.Request(sys.argv[1] + "/api/translation/claim", method="POST", data=json.dumps({"version": os.environ["SPURGEON_VERSION"], "label": "${label}"}).encode(), headers={"Authorization": "Bearer " + code, "Content-Type": "application/json"})
    reply = json.load(urllib.request.urlopen(request))
    if reply.get("update"): sys.exit(75)
    if reply.get("finished"): sys.exit(0)
    Path(os.environ["SPURGEON_PROOF"]).touch()
    time.sleep(0.1)
`;

test('a running worker changes to new versions, survives broken ones and never needs its code again', { skip: !python && 'Python is not installed' }, async t => {
  let finished = false;
  const site = await harness(t, 'translation', 'translator.py', ['launcher.py', 'translator.py'], () => ({ jobs: [], finished }));
  const until = async (what, check) => { for (let i = 0; i < 200; i++) { if (check()) return; await new Promise(done => setTimeout(done, 100)); } assert.fail(`${what}\n${run.output}`); };
  const last = () => site.claims.at(-1)?.label;
  await site.publish('translator.py', worker('one'));
  const run = site.start(['translation', '--endpoint', 'http://127.0.0.1:1', '--languages', '']);
  await until('the first version works', () => last() === 'one');
  await site.publish('translator.py', worker('two'));
  await until('the second version takes over', () => last() === 'two');
  await site.publish('translator.py', worker('crash', 'raise RuntimeError("bad release")'));
  await until('a crash goes back to the version that worked', () => /start crash[\s\S]*start two/.test(run.output));
  await until('the old version goes on working', () => last() === 'two');
  await site.publish('translator.py', 'def broken(:\n');
  await until('a file that does not parse is refused', () => /is damaged/.test(run.output));
  await until('work goes on', () => last() === 'two');
  await site.publish('translator.py', worker('three'));
  await until('the fix arrives', () => last() === 'three');
  finished = true;
  assert.equal(await run.closed, 0, run.output);
  assert.doesNotMatch(run.output, new RegExp(code));
});

test('the launcher replaces itself and asks to be started again', { skip: !python && 'Python is not installed' }, async t => {
  const site = await harness(t, 'translation', 'translator.py', ['launcher.py', 'translator.py'], () => ({ jobs: [] }));
  await site.publish('translator.py', worker('one'));
  const run = site.start(['translation', '--endpoint', 'http://127.0.0.1:1']);
  while (!site.claims.length && run.status === null) await new Promise(done => setTimeout(done, 50));
  const changed = `${await readFile(join(site.site, 'launcher.py'), 'utf8')}\n# newer\n`;
  await site.publish('launcher.py', changed);
  assert.equal(await run.closed, 75, run.output);
  assert.equal(await readFile(join(site.home, 'launcher.py'), 'utf8'), changed);
});

test('an expired code ends the worker instead of retrying', { skip: !python && 'Python is not installed' }, async t => {
  const site = await harness(t, 'translation', 'translator.py', ['launcher.py', 'translator.py'], () => ({}));
  const child = spawn(python, ['-B', join(site.home, 'launcher.py'), 'http://127.0.0.1:9', 'translation'], { cwd: site.home });
  child.stdin.end('not a code\n');
  assert.equal((await once(child, 'close'))[0], 77);
});

// The narration worker itself, with stand-ins for the GPU packages.
test('the narration worker submits a recording, updates between sermons and upgrades an old notebook', { skip: !python && 'Python is not installed' }, async t => {
  const calls = [];
  let site, updated = false;
  const reply = async (route, input, count) => {
    calls.push(route);
    if (route === 'reference') return Buffer.from('voice');
    if (route !== 'claim') return { ok: true };
    if (count === 2) assert.ok(updated, 'the second sermon is only given to the new version');
    if (count > 2) return { job: null, remaining: 0 };
    updated = true;
    await site.publish('renderer.py', `${renderer}\nprint("renderer two", flush=True)\n`);
    return { job: { slug: `sermon-${count}`, lease: 'l', sourceHash: 'h', referenceHash: 'h' }, remaining: 1 };
  };
  const renderer = `
from pathlib import Path
REFERENCE = ""
def file_hash(path): return "h"
class model:
    def __init__(self, device): pass
    def create_voice_clone_prompt(self, **_): return None
def assemble(narrator, prompt, source, cache, reference, batch, check, progress):
    folder = cache / source.stem; folder.mkdir(exist_ok=True)
    (folder / "x.mp3").write_bytes(b"ID3data"); (folder / "x.json").write_text("{}")
    return folder / "x.json"
`;
  site = await harness(t, 'narration', 'worker.py', ['launcher.py', 'worker.py', 'renderer.py'], reply);
  await copyFile(source('colab/worker.py'), join(site.site, 'worker.py'));
  await copyFile(source('colab/worker.py'), join(site.home, 'worker.py'));
  await site.publish('renderer.py', renderer);
  await writeFile(join(site.home, 'renderer.py'), renderer);
  const stubs = join(site.home, 'stubs');
  await mkdir(stubs);
  await writeFile(join(stubs, 'torch.py'), 'class cuda:\n    is_available = staticmethod(lambda: True)\n    get_device_name = staticmethod(lambda i: "Test GPU")\n    get_device_properties = staticmethod(lambda i: type("P", (), {"total_memory": 16 * 2**30}))\n');
  await writeFile(join(stubs, 'requests.py'), `
import json as j, urllib.error, urllib.request
class RequestException(Exception): pass
class ConnectionError(RequestException): pass
class Timeout(RequestException): pass
class HTTPError(RequestException): pass
class Response:
    def __init__(self, status, content): self.status_code, self.content = status, content
    def json(self): return j.loads(self.content)
    def raise_for_status(self):
        if self.status_code >= 400:
            error = HTTPError(self.status_code); error.response = self; raise error
def request(method, url, headers=None, json=None, data=None, timeout=None):
    headers = dict(headers or {})
    if json is not None: data = j.dumps(json).encode(); headers["Content-Type"] = "application/json"
    try:
        with urllib.request.urlopen(urllib.request.Request(url, method=method, headers=headers, data=data)) as r: return Response(r.status, r.read())
    except urllib.error.HTTPError as e: return Response(e.code, e.read())
def get(url, timeout=None): return Response(200, b"{}")
`);
  // Pretend that pip has already run, and that there is one GPU.
  const packages = /^NARRATION = (.*)$/m.exec(await readFile(source('colab/launcher.py'), 'utf8'))[1];
  await writeFile(join(site.home, 'installed-narration'), JSON.parse(packages).join(' '));
  const run = site.start(['--gpu', '0'], join(site.home, 'worker.py'), { PYTHONPATH: stubs, SPURGEON_GPUS: '0' });
  assert.equal(await run.closed, 0, run.output);
  assert.match(run.output, /Submitted sermon-1 for review[\s\S]*Updating the worker[\s\S]*renderer two[\s\S]*Submitted sermon-2 for review/);
  assert.equal(calls.filter(route => route.endsWith('/complete')).length, 2);
});
