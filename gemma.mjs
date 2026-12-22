// Runs the translation worker beside the site, with Gemma on Google's free servers instead of a GPU.
//
// It is an ordinary worker without an account: limited, and everything it translates waits for review.
// It starts when GEMINI_API_KEY is set on the public site. SPURGEON_GEMMA=0 keeps it off.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const update = 75; // The launcher replaced itself and wants to be started again.
const giveUp = 77; // Trying again cannot help, for example because Google refused the key.
const launcher = new URL('./colab/launcher.py', import.meta.url);

export function startGemma({ site, data, key, python = process.platform === 'win32' ? 'python' : 'python3', options = [], identify = () => {}, retry = 30 * 60 * 1000, log = console.log }) {
  const folder = join(data, 'gemma');
  let child, timer, stopped = false;
  const say = text => log(`Gemma: ${text}`);
  const again = delay => { if (!stopped) timer = setTimeout(run, delay).unref(); };

  async function run() {
    try {
      // The launcher keeps its files beside itself.
      await mkdir(folder, { recursive: true });
      await copyFile(launcher, join(folder, 'launcher.py'));
    } catch (error) {
      say(`could not prepare the worker (${error.message}).`);
      return again(retry);
    }
    if (stopped) return;
    // Only what Python needs, so the site's other settings stay out of the worker.
    const { PATH, Path, HOME, TMPDIR, TEMP, SystemRoot, SPURGEON_POLL } = process.env;
    const env = Object.fromEntries(Object.entries({ PATH: PATH ?? Path, HOME, TMPDIR, TEMP, SystemRoot, SPURGEON_POLL, PYTHONUTF8: '1', GEMINI_API_KEY: key }).filter(([, value]) => value !== undefined));
    child = spawn(python, ['-u', join(folder, 'launcher.py'), site, 'translation', '--gemini', ...options], { cwd: folder, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    for (const stream of [child.stdout, child.stderr]) {
      let rest = '';
      stream.setEncoding('utf8').on('data', chunk => {
        const lines = (rest + chunk).split(/\r?\n/);
        rest = lines.pop();
        for (const line of lines) if (line.trim()) say(line);
      });
    }
    child.stdin.on('error', () => {}); // It ended at once; its status says why.
    // A new identity each time, so sermons left behind by a restart do not count against this one.
    const identity = `an_${randomBytes(32).toString('hex')}`;
    identify(identity);
    child.stdin.end(`${identity}\n`);
    let missing = false;
    child.on('error', error => { missing = true; say(`the worker cannot run here (${error.code === 'ENOENT' ? 'Python is not installed' : error.message}).`); });
    child.on('close', status => {
      if (stopped || missing) return;
      if (status === giveUp) return say('stopped. Correct the problem above and restart the site.');
      if (status !== update) say(`the worker ended (${status}). It starts again in ${Math.round(retry / 60000)} minutes.`);
      again(status === update ? 1000 : retry);
    });
  }

  const stop = () => { stopped = true; clearTimeout(timer); child?.kill(); };
  process.once('exit', stop);
  run();
  return stop;
}
