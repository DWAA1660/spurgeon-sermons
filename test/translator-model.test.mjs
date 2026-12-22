import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const python = ['python3', 'python'].find(name => { try { execFileSync(name, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } });

// Fails in the way vLLM does, with the cause far above the end of the log, unless it gets the safe settings.
const vllm = `
import http.server, os, sys
if "PYTHONPATH" in os.environ or "OMP_NUM_THREADS" in os.environ:
    sys.exit("the notebook's settings reached vLLM")
if "TRITON_ATTN" not in sys.argv:
    engine = "(EngineCore pid=4242) ERROR 12-21 17:20:01 [core.py:1808] "
    print("INFO 12-21 17:19:00 [launcher.py:1] starting")
    print(engine + "EngineCore failed to start.")
    print(engine + "Traceback (most recent call last):")
    print(engine + '  File "kernel.py", line 7, in load')
    print(engine + "RuntimeError: CUDA error: the provided PTX was compiled with an unsupported toolchain.")
    print("\\n".join(f'(APIServer pid=4000)   File "entry.py", line {n}, in run' for n in range(80)))
    print("(APIServer pid=4000) RuntimeError: Engine core initialization failed. See root cause above. Failed core proc(s): {}")
    sys.exit(1)
class Health(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
    def log_message(self, *_):
        pass
http.server.HTTPServer(("127.0.0.1", int(sys.argv[sys.argv.index("--port") + 1])), Health).serve_forever()
`;

const driver = `
import json, os, signal, subprocess, sys, time
sys.path.insert(0, sys.argv[1])
import translator
translator.gpus = lambda: [(0, sys.argv[3], float(sys.argv[2]))]
translator.used = lambda index: 0
pause = time.sleep
translator.time.sleep = lambda seconds: pause(min(seconds, 0.2))
port = 8100
started = []
popen = subprocess.Popen
def record(*args, **options):
    started.append(popen(*args, **options))
    return started[-1]
translator.subprocess.Popen = record
os.environ.update(PYTHONPATH="/env/python", OMP_NUM_THREADS="2")
try:
    if sys.argv[4] == "outdated":
        translator.serve(sys.executable, 0, lambda: True)
    model, jobs, requests = translator.serve(sys.executable, 0)
    first = len(started)
    started[-1].kill()
    started[-1].wait()
    again, _, _ = translator.serve(sys.executable, 0)
    print("RESULT" + json.dumps({"model": model.label, "again": again.label, "first": first, "second": len(started) - first, "jobs": jobs}))
finally:
    for process in started:
        process.kill()
`;

test('a model that does not start is explained and replaced by a safer way to run it', { skip: !python && 'Python is not installed' }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'spurgeon-model-test-'));
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const server = join(folder, 'vllm', 'entrypoints', 'openai');
  await mkdir(server, { recursive: true });
  await writeFile(join(server, 'api_server.py'), vllm);
  await writeFile(join(folder, 'driver.py'), driver);
  const run = (gpu, version) => spawnSync(python, ['-B', 'driver.py', fileURLToPath(new URL('../colab', import.meta.url)), '95.6', gpu, version], { cwd: folder, encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' }, timeout: 60000 });
  const outdated = run('Test GPU', 'outdated');
  assert.equal(outdated.status, 75, 'a newer worker is worth more than another attempt');
  assert.doesNotMatch(outdated.stdout, /attempt 2/);
  const output = run('Test GPU', 'current').stdout;
  assert.match(output, /unsupported toolchain/);
  assert.doesNotMatch(output, /See root cause above/);
  assert.match(output, /attempt 2 of 5/);
  const result = JSON.parse(output.split('RESULT')[1]);
  assert.deepEqual(result, { model: 'Qwen/Qwen3.8-27B-FP8', again: 'Qwen/Qwen3.8-27B-FP8', first: 2, second: 1, jobs: 6 });
  await rm(join(folder, 'server-0.json'), { force: true });
  const blackwell = run('NVIDIA RTX PRO 6000 Blackwell Server Edition', 'current').stdout;
  assert.equal(JSON.parse(blackwell.split('RESULT')[1]).first, 1, 'a Blackwell card starts at the first attempt');
});
