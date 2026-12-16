import { open, readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

async function tail(path) {
  const file = await open(path).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (!file) return '';
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.min(size, 16384));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString('utf8', 0, bytesRead);
  } finally { await file.close(); }
}

async function entries(path, options) {
  return readdir(path, options).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error));
}

async function fileInfo(path) {
  return stat(path).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
}

function workerRunning(pid) {
  if (!Number.isSafeInteger(pid) || pid < 2) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

async function segmentFiles(directory, total) {
  const folders = (await entries(directory, { withFileTypes: true })).filter(entry => entry.isDirectory() && /^[a-f0-9]{20}$/.test(entry.name));
  const dated = await Promise.all(folders.map(async entry => ({ path: join(directory, entry.name), info: await fileInfo(join(directory, entry.name)) })));
  const newest = dated.filter(entry => entry.info).sort((a, b) => b.info.mtimeMs - a.info.mtimeMs)[0];
  if (!newest) return [];
  const files = (await entries(newest.path)).filter(name => /^\d{5}\.wav$/.test(name) && Number(name.slice(0, 5)) <= total);
  const clips = await Promise.all(files.map(async file => ({ index: Number(file.slice(0, 5)), info: await fileInfo(join(newest.path, file)) })));
  return clips.filter(clip => clip.info?.size > 44).sort((a, b) => a.index - b.index);
}

function recentPace(clips) {
  const recent = clips.slice(-11);
  const times = recent.flatMap((clip, index) => {
    const previous = recent[index - 1];
    if (!previous || clip.index !== previous.index + 1) return [];
    const seconds = (clip.info.mtimeMs - previous.info.mtimeMs) / 1000;
    return seconds > 0 && seconds <= 600 ? [seconds] : [];
  }).sort((a, b) => a - b);
  if (times.length < 3) return null;
  const middle = Math.floor(times.length / 2);
  return times.length % 2 ? times[middle] : (times[middle - 1] + times[middle]) / 2;
}

export async function narrationStatus(root, work, now = Date.now(), remoteWorkers = []) {
  const pidPath = join(work, 'narration-full.pid');
  const [catalog, audio, pidFile, pidInfo, log] = await Promise.all([
    readFile(join(root, 'library', 'catalog.json'), 'utf8').then(JSON.parse),
    entries(join(root, 'audio'), { withFileTypes: true }),
    readFile(pidPath, 'utf8').catch(error => error.code === 'ENOENT' ? '' : Promise.reject(error)),
    fileInfo(pidPath),
    tail(join(work, 'narration-catalog.log')),
  ]);
  const sermons = catalog.items.filter(item => !item.linkOnly && !['guest contribution', 'proceedings'].includes(item.kind));
  const files = new Set(audio.filter(entry => entry.isFile()).map(entry => entry.name));
  const remaining = sermons.filter(item => !files.has(`${item.id}.mp3`) || !files.has(`${item.id}.json`));
  const running = workerRunning(Number(pidFile.trim()));
  const byId = new Map(sermons.map(item => [item.id, item]));
  const activeRemote = remoteWorkers.map(entry => {
    const item = byId.get(entry.slug);
    return {
      worker: entry.worker,
      slug: entry.slug,
      title: item?.title ?? entry.slug,
      volume: item?.volume ?? null,
      done: entry.done,
      total: entry.total,
    };
  });
  const anyRunning = running || activeRemote.length > 0;
  const status = {
    total: sermons.length,
    done: sermons.length - remaining.length,
    state: remaining.length === 0 ? 'complete' : anyRunning ? 'running' : pidInfo ? 'stopped' : 'idle',
    elapsedSeconds: running && pidInfo ? Math.max(0, Math.round((now - pidInfo.mtimeMs) / 1000)) : null,
    current: null,
    paceSecondsPerSegment: null,
    estimatedSecondsRemaining: null,
    ...(activeRemote.length ? { workers: activeRemote } : {}),
  };
  if (!running) {
    if (activeRemote.length) {
      const lead = activeRemote[0];
      status.current = { title: lead.title, volume: lead.volume, done: lead.done, total: lead.total };
    }
    return status;
  }
  const match = [...log.matchAll(/^([a-z0-9-]+): segment (\d+)[^\d\r\n]+(\d+) of (\d+)\s*$/gm)].at(-1);
  const item = match && remaining.find(entry => entry.id === match[1]);
  if (!item) return status;
  const totalSegments = Number(match[4]);
  if (totalSegments < 1) return status;
  const clips = await segmentFiles(join(work, 'narration', item.id), totalSegments);
  status.current = { title: item.title, volume: item.volume, done: clips.length, total: totalSegments };
  const pace = recentPace(clips);
  if (!pace || now - clips.at(-1).info.mtimeMs > 600000) return status;
  status.paceSecondsPerSegment = Math.round(pace);
  const words = remaining.map(entry => Number(entry.words)).filter(count => count > 0);
  const currentWords = Number(item.words);
  if (currentWords > 0 && words.length) {
    const averageWords = words.reduce((sum, count) => sum + count, 0) / words.length;
    const wordsLeft = averageWords * remaining.length - currentWords * clips.length / totalSegments;
    status.estimatedSecondsRemaining = Math.round(Math.max(0, wordsLeft) * pace * totalSegments / currentWords);
  }
  return status;
}
