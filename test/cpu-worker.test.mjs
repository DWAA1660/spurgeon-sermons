import assert from 'node:assert/strict';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const python = ['python3', 'python'].find(name => { try { execFileSync(name, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } });
const skip = !python && 'Python is not installed';
const colab = fileURLToPath(new URL('../colab', import.meta.url));
async function folder(t) {
  const path = await mkdtemp(join(tmpdir(), 'spurgeon-cpu-test-'));
  t.after(() => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return path;
}

// Stands in for llama-server. It refuses Qwen4 when the test says so.
const server = `
import http.server, os, sys
if "OMP_NUM_THREADS" in os.environ: sys.exit("the launcher's settings reached llama.cpp")
if os.environ.get("REFUSE") and "Qwen4" in " ".join(sys.argv):
    print("error loading model: not enough memory"); sys.exit(1)
class Health(http.server.BaseHTTPRequestHandler):
    def do_GET(self): self.send_response(200); self.end_headers()
    def log_message(self, *_): pass
http.server.HTTPServer(("127.0.0.1", int(sys.argv[sys.argv.index("--port") + 1])), Health).serve_forever()
`;
const driver = `
import json, os, socket, subprocess, sys, time
sys.path.insert(0, sys.argv[1])
import translator
with socket.socket() as free:
    free.bind(("127.0.0.1", 0)); translator.CPU_PORT = free.getsockname()[1]
translator.free_memory = lambda: float(sys.argv[2])
translator.shutil.disk_usage = lambda path: type("Disk", (), {"free": float(sys.argv[3]) * 1e9})
fetched = []
translator.fetch = lambda url, path, size, digest: fetched.append(url)
translator.llama = lambda: "llama-server"
translator.time.sleep = (lambda pause: lambda seconds: pause(min(seconds, 0.2)))(time.sleep)
started, popen = [], subprocess.Popen
def start(command, **options):
    started.append(popen([sys.executable, "server.py", *command[1:]], **options))
    return started[-1]
translator.subprocess.Popen = start
translator.running = lambda pid: any(process.pid == pid and process.poll() is None for process in started)
os.environ["OMP_NUM_THREADS"] = "2"
try:
    model, jobs, requests = translator.serve_cpu()
    again, _, _ = translator.serve_cpu()
    print("RESULT" + json.dumps({"model": model.label, "same": again.label == model.label, "started": len(started), "jobs": jobs, "requests": requests, "files": len(fetched)}))
finally:
    for process in started: process.kill()
`;

test('a processor gets the best model that fits its memory and disk', { skip }, async t => {
  const run = async (memory, disk, env = {}) => {
    const home = await folder(t);
    await writeFile(join(home, 'server.py'), server);
    await writeFile(join(home, 'driver.py'), driver);
    const child = spawn(python, ['-B', 'driver.py', colab, memory, disk], { cwd: home, env: { ...process.env, PYTHONUTF8: '1', ...env } });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    const [status] = await once(child, 'close');
    return { status, output, result: output.includes('RESULT') ? JSON.parse(output.split('RESULT')[1]) : null };
  };
  const qwen = 'unsloth/Qwen4-35B-A3B-GGUF:UD-IQ4_XS', gemma = 'unsloth/gemma-4-12B-it-qat-GGUF:UD-Q4_K_XL';
  const [large, small, full, refused, none] = await Promise.all([run('28', '100'), run('12', '100'), run('28', '20'), run('28', '100', { REFUSE: '1' }), run('5', '100')]);
  assert.deepEqual(large.result, { model: qwen, same: true, started: 1, jobs: 1, requests: 1, files: 2 }, large.output);
  assert.equal(small.result?.model, gemma, small.output);
  assert.equal(full.result?.model, gemma, 'a disk that is too full for the better model');
  assert.equal(refused.result?.model, gemma, refused.output);
  assert.match(refused.output, /did not start[\s\S]*not enough memory/);
  assert.equal(none.status, 77, none.output);
  assert.match(none.output, /needs 8 GB of free memory/);
});

test('a model download goes on after a lost connection and is checked', { skip }, async t => {
  const home = await folder(t), content = randomBytes(3_000_000), ranges = [];
  const digest = createHash('sha256').update(content).digest('hex');
  const site = createServer((req, res) => {
    const start = Number(/bytes=(\d+)-/.exec(req.headers.range || '')?.[1] || 0);
    ranges.push(start);
    res.writeHead(start ? 206 : 200, { 'Content-Length': content.length - start });
    if (ranges.length === 1) { res.write(content.subarray(0, 1_500_000), () => setTimeout(() => res.destroy(), 50)); return; }
    // The second part arrives damaged, so everything is fetched once more.
    const rest = Buffer.from(content.subarray(start));
    if (ranges.length === 2) rest[10] ^= 1;
    res.end(rest);
  }).listen(0, '127.0.0.1');
  await once(site, 'listening');
  t.after(() => { site.close(); site.closeAllConnections(); });
  const child = spawn(python, ['-B', '-c', `
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import translator
translator.time.sleep = lambda seconds: None
translator.fetch(sys.argv[2], Path("models/model.gguf"), int(sys.argv[3]), sys.argv[4])
`, colab, `http://127.0.0.1:${site.address().port}/model`, String(content.length), digest], { cwd: home, env: { ...process.env, PYTHONUTF8: '1' } });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
  assert.equal((await once(child, 'close'))[0], 0, output);
  assert.deepEqual(await readFile(join(home, 'models', 'model.gguf')), content);
  assert.equal(ranges.length, 3, output);
  assert.ok(ranges[0] === 0 && ranges[1] > 0 && ranges[2] === 0, String(ranges));
});

test('a model that repeats itself is stopped early and asked again', { skip }, async t => {
  const home = await folder(t), asked = [];
  let stopped = 0;
  const english = ['The Lord is our refuge and he shall never put to shame those who trust in him.', 'Let us therefore come boldly, and find mercy and grace in every time of need.'];
  const spanish = ['El Señor es nuestro refugio y nunca avergonzará a los que confían en él.', 'Acerquémonos, pues, con confianza, y hallemos misericordia y gracia en todo tiempo de necesidad.'];
  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { stream, messages } = JSON.parse(raw);
    assert.equal(stream, true);
    asked.push([...messages[1].content.matchAll(/<<(p\d)>>/g)].map(match => match[1]).join());
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = content => res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
    if (asked.length > 1) { send(`<<p2>>\n${spanish[1]}\n`); return res.end('data: [DONE]\n\n'); }
    send(`<<p1>>\n${spanish[0]}\n<<p2>>\n`);
    // Without end, as the real one did.
    const timer = setInterval(() => send('y hallemos misericordia y gracia, '), 2);
    res.on('close', () => { stopped++; clearInterval(timer); });
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => { model.close(); model.closeAllConnections(); });
  const child = spawn(python, ['-B', '-c', `
import json, sys, threading
sys.path.insert(0, sys.argv[1])
import translator
model = translator.Model(sys.argv[2], "m", "m", True, watch=True)
language = {"english": "Spanish", "name": "Español", "native": "Español", "script": "Latin", "code": "spa", "note": "", "notes": "", "style": ""}
translator.SYSTEM = "Translate."
print("RESULT" + json.dumps(translator.translate_chunk(model, language, "Refuge", list(zip(["p1", "p2"], json.loads(sys.argv[3]))), "", threading.Event())))
assert not translator.runaway("Holy, holy, holy, Lord God Almighty. " * 4 + "He shall reign for ever and ever, and of his kingdom there shall be no end. " * 3, 10000)
`, colab, `http://127.0.0.1:${model.address().port}/v1`, JSON.stringify(english)], { cwd: home, env: { ...process.env, PYTHONUTF8: '1' } });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
  assert.equal((await once(child, 'close'))[0], 0, output);
  assert.deepEqual(JSON.parse(output.split('RESULT')[1]), { p1: spanish[0], p2: spanish[1] }, output);
  assert.deepEqual(asked, ['p1,p2', 'p2'], 'the finished part is kept');
  assert.equal(stopped, 1);
  assert.match(output, /got stuck after \d{3} characters/);
});

test('the start scripts parse and refuse a wrong code', async t => {
  const home = await folder(t);
  await mkdir(join(home, 'colab'));
  const read = async name => (await readFile(join(colab, name), 'utf8')).replaceAll('\r', '').replaceAll('__SITE__', 'http://127.0.0.1:9');
  const [ps1, sh, py] = await Promise.all(['translate.ps1', 'translate.sh', 'translate.py'].map(read));
  assert.match(ps1, /^[\x00-\x7f]*$/, 'Windows PowerShell reads a download as Latin-1');
  if (python) {
    await writeFile(join(home, 'translate.py'), py);
    const wrong = spawnSync(python, ['-B', join(home, 'translate.py')], { encoding: 'utf8', env: { ...process.env, SPURGEON_CODE: 'nw_wrong' } });
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /not a worker code/);
  }
  if (process.platform === 'win32') {
    await writeFile(join(home, 'translate.ps1'), ps1);
    const run = spawnSync('powershell', ['-NoProfile', '-Command', `& ([scriptblock]::Create((Get-Content -Raw '${join(home, 'translate.ps1')}'))) -Code nw_wrong -Folder '${home}'`], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /not a worker code/);
  } else {
    const run = spawnSync('sh', ['-s', '--', 'nw_wrong', `folder=${home}`], { encoding: 'utf8', input: sh });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /not a worker code/);
  }
});

test('the start script passes a Google key to the worker only, and never shows it', { skip }, async t => {
  const home = await folder(t);
  const key = 'test-key-' + 'k'.repeat(30);
  const seen = [];
  const web = createServer((req, res) => {
    seen.push(req.url + JSON.stringify(req.headers));
    // Stands in for launcher.py.
    res.end(`import os, sys
print("OPTIONS", " ".join(sys.argv[2:]), "KEY", os.environ.get("GEMINI_API_KEY") == "${key}", "CODE", "SPURGEON_CODE" in os.environ, sys.stdin.readline()[:3], os.path.basename(os.getcwd()))`);
  }).listen(0, '127.0.0.1');
  await once(web, 'listening');
  t.after(() => web.close());
  await writeFile(join(home, 'translate.py'), (await readFile(join(colab, 'translate.py'), 'utf8'))
    .replaceAll('__SITE__', `http://127.0.0.1:${web.address().port}`)
    .replace('8097', '0')); // Any free port, in case a real worker is running on this computer.
  const run = async (options, env) => {
    const child = spawn(python, ['-B', join(home, 'translate.py'), ...options], { env: { ...process.env, SPURGEON_CODE: `an_${'a'.repeat(64)}`, PYTHONUTF8: '1', ...env } });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    child.stdin.end();
    return { status: (await once(child, 'close'))[0], output };
  };
  const good = await run(['--gemini', '--languages=spa'], { GEMINI_API_KEY: ` ${key} ` });
  assert.equal(good.status, 0, good.output);
  assert.match(good.output, /OPTIONS translation --gemini --languages spa KEY True CODE False an_ gemma/);
  assert.doesNotMatch(good.output + seen.join(), /test-key/);
  assert.match((await run(['--gemini'], { GEMINI_API_KEY: 'short' })).output, /not a Google key/);
  assert.match((await run(['--gemini', '--background'], { GEMINI_API_KEY: key })).output, /does not run in the background/);
});
