import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpegStatic from 'ffmpeg-static';

const SAMPLE_RATE = 24000;
const FRAME_MS = 20;
const FADE_MS = 25;

function resolveFfmpeg() {
  if (ffmpegStatic && existsSync(ffmpegStatic)) return ffmpegStatic;
  if (ffmpegStatic) {
    const installScript = join(dirname(ffmpegStatic), 'install.js');
    if (existsSync(installScript)) {
      spawnSync(process.execPath, [installScript], { stdio: 'ignore', timeout: 120000 });
      if (existsSync(ffmpegStatic)) return ffmpegStatic;
    }
  }
  return 'ffmpeg';
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function decodeMp3(ffmpeg, mp3Path) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, [
      '-hide_banner', '-loglevel', 'error',
      '-i', mp3Path,
      '-ac', '1', '-ar', String(SAMPLE_RATE),
      '-f', 'f32le', 'pipe:1',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    const errChunks = [];
    child.stdout.on('data', d => chunks.push(d));
    child.stderr.on('data', d => errChunks.push(d));
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) {
        return reject(new Error(`ffmpeg decode failed (${code}): ${Buffer.concat(errChunks).toString('utf8').trim()}`));
      }
      const buf = Buffer.concat(chunks);
      const count = Math.floor(buf.byteLength / 4);
      const samples = new Float32Array(count);
      for (let i = 0; i < count; i++) samples[i] = buf.readFloatLE(i * 4);
      resolve(samples);
    });
  });
}

function encodeMp3(ffmpeg, samples, destPath, title, credit) {
  const staged = destPath.replace(/\.mp3$/i, '.tmp.mp3');
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'f32le', '-ar', String(SAMPLE_RATE), '-ac', '1', '-i', 'pipe:0',
      '-ar', String(SAMPLE_RATE), '-codec:a', 'libmp3lame', '-b:a', '96k',
      '-metadata', `title=${title}`,
      '-metadata', 'artist=Charles Haddon Spurgeon',
      '-metadata', "album=Spurgeon's Sermons",
      '-metadata', `comment=${credit}`,
      staged,
    ], { stdio: ['pipe', 'ignore', 'pipe'] });
    const errChunks = [];
    child.stderr.on('data', d => errChunks.push(d));
    child.on('error', reject);
    child.stdin.on('error', () => {});
    child.on('close', async code => {
      if (code !== 0) {
        await unlink(staged).catch(() => {});
        return reject(new Error(`ffmpeg encode failed (${code}): ${Buffer.concat(errChunks).toString('utf8').trim()}`));
      }
      try {
        await rename(staged, destPath);
        resolve();
      } catch (err) {
        await unlink(staged).catch(() => {});
        reject(err);
      }
    });
    const raw = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
    child.stdin.end(raw);
  });
}

export function detectSilences(samples, thresholdDb = -38.0, minGap = 2.0) {
  const hop = Math.round(SAMPLE_RATE * FRAME_MS / 1000);
  const nFrames = Math.floor(samples.length / hop);
  if (nFrames === 0) return [];
  const silent = new Uint8Array(nFrames);
  const threshLin = 10 ** (thresholdDb / 10); // mean square threshold
  for (let f = 0; f < nFrames; f++) {
    let sumSq = 0;
    const base = f * hop;
    for (let j = 0; j < hop; j++) {
      const v = samples[base + j];
      sumSq += v * v;
    }
    if ((sumSq / hop) + 1e-12 < threshLin) silent[f] = 1;
  }
  // Bridge isolated 1-frame (20ms) clicks inside long silence runs
  for (let f = 1; f < nFrames - 1; f++) {
    if (!silent[f] && silent[f - 1] && silent[f + 1]) silent[f] = 1;
  }
  const gaps = [];
  let inRun = false;
  let startIdx = 0;
  const frameSec = FRAME_MS / 1000;
  for (let f = 0; f < nFrames; f++) {
    if (silent[f] && !inRun) {
      inRun = true;
      startIdx = f;
    } else if (!silent[f] && inRun) {
      inRun = false;
      const dur = (f - startIdx) * frameSec;
      if (dur >= minGap) gaps.push({ start: startIdx * frameSec, end: f * frameSec, duration: dur });
    }
  }
  if (inRun) {
    const dur = (nFrames - startIdx) * frameSec;
    if (dur >= minGap) gaps.push({ start: startIdx * frameSec, end: samples.length / SAMPLE_RATE, duration: dur });
  }
  return gaps;
}

function classifyTargetPause(gap, totalSec, paraTimes, targetGap, targetParaGap, maxEdgeSilence) {
  if (gap.start <= 0.15 || gap.end >= totalSec - 0.15) return maxEdgeSilence;
  for (const pt of paraTimes) {
    if (pt >= gap.start - 0.35 && pt <= gap.end + 0.35) return targetParaGap;
  }
  return targetGap;
}

function findSilentParagraphs(meta, gaps, blockWords = null) {
  const paras = meta.paragraphs || [];
  const total = Number(meta.seconds || 0);
  const flagged = [];
  for (let i = 0; i < paras.length; i++) {
    const pStart = Number(paras[i].seconds);
    const pEnd = i + 1 < paras.length ? Number(paras[i + 1].seconds) : total;
    const pDur = pEnd - pStart;
    if (pDur < 2.5) continue;
    let covered = 0;
    for (const g of gaps) {
      const ov = Math.min(pEnd, g.end) - Math.max(pStart, g.start);
      if (ov > 0) covered += ov;
    }
    const active = Math.max(0, pDur - covered);
    const ratio = covered / pDur;
    const words = blockWords ? (blockWords.get(paras[i].anchor) || 0) : 0;
    const effWpm = words >= 4 ? (words / Math.max(0.1, active)) * 60 : 0;
    const isSilent = ratio >= 0.85 && active < 0.5;
    const isTruncated = !isSilent && covered >= 4.0 && ((ratio >= 0.65 && active < 1.8) || (words >= 4 && effWpm > 360));
    if (isSilent || isTruncated) {
      flagged.push({
        anchor: paras[i].anchor,
        kind: isSilent ? 'silent' : 'truncated',
        start: Math.round(pStart * 100) / 100,
        duration: Math.round(pDur * 100) / 100,
        silentSeconds: Math.round(covered * 100) / 100,
        activeSeconds: Math.round(active * 100) / 100,
      });
    }
  }
  return flagged;
}

export function patchWaveform(samples, gaps, paraTimes, targetGap = 0.55, targetParaGap = 0.70, maxEdgeSilence = 0.15) {
  const totalSec = samples.length / SAMPLE_RATE;
  const fadeLen = Math.round(SAMPLE_RATE * FADE_MS / 1000);
  const outChunks = [];
  const edits = [];
  let cursor = 0;
  let totalOutLen = 0;

  for (const gap of gaps) {
    const target = classifyTargetPause(gap, totalSec, paraTimes, targetGap, targetParaGap, maxEdgeSilence);
    if (gap.duration <= target + 0.15) continue;
    const sIdx = Math.max(cursor, Math.round(gap.start * SAMPLE_RATE));
    const eIdx = Math.min(samples.length, Math.round(gap.end * SAMPLE_RATE));
    if (eIdx <= sIdx) continue;

    if (sIdx > cursor) {
      const seg = samples.slice(cursor, sIdx);
      const fl = Math.min(fadeLen, seg.length);
      if (fl > 1) {
        for (let i = 0; i < fl; i++) {
          seg[seg.length - fl + i] *= 0.5 * (1 + Math.cos(Math.PI * i / (fl - 1)));
        }
      }
      outChunks.push(seg);
      totalOutLen += seg.length;
    }

    const pauseSamples = Math.round(target * SAMPLE_RATE);
    if (pauseSamples > 0) {
      outChunks.push(new Float32Array(pauseSamples));
      totalOutLen += pauseSamples;
    }

    const removed = ((eIdx - sIdx) - pauseSamples) / SAMPLE_RATE;
    edits.push({ start: sIdx / SAMPLE_RATE, end: eIdx / SAMPLE_RATE, removed });
    cursor = eIdx;

    if (cursor < samples.length) {
      const fl = Math.min(fadeLen, samples.length - cursor);
      if (fl > 1) {
        for (let i = 0; i < fl; i++) {
          samples[cursor + i] *= 0.5 * (1 - Math.cos(Math.PI * i / (fl - 1)));
        }
      }
    }
  }

  if (!edits.length) return { samples, edits: [] };

  if (cursor < samples.length) {
    const tail = samples.subarray(cursor);
    outChunks.push(tail);
    totalOutLen += tail.length;
  }

  const out = new Float32Array(totalOutLen);
  let offset = 0;
  for (const c of outChunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return { samples: out, edits };
}

export function shiftTimestamp(t, edits) {
  let shift = 0;
  for (const e of edits) {
    if (t >= e.end) {
      shift += e.removed;
    } else if (t > e.start) {
      const kept = (e.end - e.start) - e.removed;
      shift += Math.max(0, (t - e.start) - kept);
      break;
    } else {
      break;
    }
  }
  return Math.max(0, Math.round((t - shift) * 1000) / 1000);
}

export async function processSermonFile({
  slug, audioDir, libraryDir, ffmpeg,
  thresholdDb = -38.0, minGap = 2.0,
  targetGap = 0.55, targetParaGap = 0.70, maxEdgeSilence = 0.15,
  apply = false, force = false, onBeforeModify = null,
}) {
  const mp3Path = join(audioDir, `${slug}.mp3`);
  const jsonPath = join(audioDir, `${slug}.json`);
  if (!existsSync(mp3Path) || !existsSync(jsonPath)) {
    return { slug, status: 'missing' };
  }
  const meta = JSON.parse(await readFile(jsonPath, 'utf8'));
  if (apply && !force && meta.gapsRepaired) {
    return { slug, status: 'already_repaired', maxGap: 0, gapCount: 0, silentParagraphs: [] };
  }

  let title = slug;
  let blockWords = null;
  if (libraryDir) {
    try {
      const sermonData = JSON.parse(await readFile(join(libraryDir, 'sermons', `${slug}.json`), 'utf8'));
      if (sermonData.title) title = sermonData.title;
      if (Array.isArray(sermonData.blocks)) {
        blockWords = new Map(sermonData.blocks.map(b => [b.id, String(b.text || '').trim().split(/\s+/).filter(Boolean).length]));
      }
    } catch {}
  }

  const samples = await decodeMp3(ffmpeg, mp3Path);
  const origSec = samples.length / SAMPLE_RATE;
  const gaps = detectSilences(samples, thresholdDb, minGap);
  const silentParagraphs = findSilentParagraphs(meta, gaps, blockWords);
  const maxGap = gaps.reduce((m, g) => Math.max(m, g.duration), 0);
  const totalGapSeconds = gaps.reduce((s, g) => s + g.duration, 0);

  const result = {
    slug,
    status: gaps.length ? 'needs_repair' : 'clean',
    origSeconds: Math.round(origSec * 100) / 100,
    gapCount: gaps.length,
    maxGap: Math.round(maxGap * 100) / 100,
    totalGapSeconds: Math.round(totalGapSeconds * 100) / 100,
    silentParagraphs,
  };

  if (!gaps.length || !apply) return result;

  const paraTimes = (meta.paragraphs || []).map(p => Number(p.seconds));
  const { samples: patched, edits } = patchWaveform(samples, gaps, paraTimes, targetGap, targetParaGap, maxEdgeSilence);
  if (!edits.length) {
    result.status = 'clean';
    return result;
  }

  const credit = meta.credit || "AI narration inspired by accounts of Spurgeon's preaching. CC0 1.0 Universal.";
  if (typeof onBeforeModify === 'function') {
    await onBeforeModify(slug, 'gap-repair');
  }
  await encodeMp3(ffmpeg, patched, mp3Path, title, credit);

  const newSec = Math.round((patched.length / SAMPLE_RATE) * 1000) / 1000;
  const removedTotal = Math.round(edits.reduce((s, e) => s + e.removed, 0) * 1000) / 1000;
  const newParas = [];
  let prevT = -1;
  for (const p of meta.paragraphs || []) {
    let nt = shiftTimestamp(Number(p.seconds), edits);
    if (nt < prevT) nt = prevT;
    nt = Math.min(nt, newSec);
    prevT = nt;
    newParas.push({ anchor: p.anchor, seconds: nt });
  }

  const mp3Buf = await readFile(mp3Path);
  const info = await stat(mp3Path);
  meta.seconds = newSec;
  meta.bytes = info.size;
  meta.audioHash = sha256Buffer(mp3Buf);
  meta.paragraphs = newParas;
  meta.gapsRepaired = {
    gapsFixed: edits.length,
    secondsRemoved: removedTotal,
    minGapThreshold: minGap,
    repairedAt: new Date().toISOString(),
  };

  const stagedJson = jsonPath.replace(/\.json$/i, '.tmp.json');
  await writeFile(stagedJson, JSON.stringify(meta, null, 2), 'utf8');
  await rename(stagedJson, jsonPath);

  result.status = 'repaired';
  result.newSeconds = newSec;
  result.secondsRemoved = removedTotal;
  result.gapsFixed = edits.length;
  return result;
}

export function createGapRepairManager({ audioDir, libraryDir, onBeforeModify = null }) {
  let ffmpeg = null;
  let state = {
    running: false,
    mode: null,
    cancelRequested: false,
    minGap: 2.0,
    startedAt: null,
    finishedAt: null,
    total: 0,
    processed: 0,
    clean: 0,
    needsRepair: 0,
    repaired: 0,
    alreadyRepaired: 0,
    errors: 0,
    totalGaps: 0,
    secondsRemoved: 0,
    currentSlug: null,
    topAffected: [],
    affected: [],
    silentParagraphSermons: [],
    recentLog: [],
    lastError: null,
  };

  function log(msg) {
    state.recentLog.push(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
    if (state.recentLog.length > 30) state.recentLog.shift();
  }

  function status() {
    return {
      ...state,
      topAffected: state.topAffected.slice(0, 20),
      silentParagraphSermons: state.silentParagraphSermons.slice(0, 30),
      recentLog: state.recentLog.slice(-20),
    };
  }

  function cancel() {
    if (!state.running) return false;
    state.cancelRequested = true;
    log('Cancel requested; finishing in-flight sermons...');
    return true;
  }

  async function start({ mode = 'scan', minGap = 2.0, force = false, slugs = null, concurrency = 4, backup = true } = {}) {
    if (state.running) {
      throw new Error('A gap scan or repair job is already running.');
    }
    if (!ffmpeg || (ffmpeg !== 'ffmpeg' && !existsSync(ffmpeg))) {
      ffmpeg = resolveFfmpeg();
    }
    const cleanMode = mode === 'apply' ? 'apply' : 'scan';
    const safeMinGap = Math.max(1.2, Math.min(10.0, Number(minGap) || 2.0));
    const safeConcurrency = Math.max(1, Math.min(8, Number(concurrency) || 4));

    let list;
    if (Array.isArray(slugs) && slugs.length) {
      list = slugs.map(s => String(s).trim().replace(/\.(mp3|json)$/i, '')).filter(s => /^[a-z0-9-]+$/.test(s));
    } else {
      const files = await readdir(audioDir).catch(() => []);
      list = files
        .filter(f => f.endsWith('.mp3') && !f.endsWith('.preview.mp3') && !f.endsWith('.tmp.mp3'))
        .map(f => f.slice(0, -4))
        .sort();
    }

    state = {
      running: true,
      mode: cleanMode,
      cancelRequested: false,
      minGap: safeMinGap,
      startedAt: Date.now(),
      finishedAt: null,
      total: list.length,
      processed: 0,
      clean: 0,
      needsRepair: 0,
      repaired: 0,
      alreadyRepaired: 0,
      errors: 0,
      totalGaps: 0,
      secondsRemoved: 0,
      currentSlug: null,
      topAffected: [],
      affected: [],
      silentParagraphSermons: [],
      recentLog: [],
      lastError: null,
    };

    log(`Started ${cleanMode === 'apply' ? 'REPAIR' : 'SCAN'} on ${list.length} sermons (minGap=${safeMinGap}s, concurrency=${safeConcurrency})`);

    let nextIdx = 0;
    const workers = Array.from({ length: Math.min(safeConcurrency, Math.max(1, list.length)) }, async () => {
      while (nextIdx < list.length && !state.cancelRequested) {
        const slug = list[nextIdx++];
        state.currentSlug = slug;
        try {
          const res = await processSermonFile({
            slug, audioDir, libraryDir, ffmpeg,
            minGap: safeMinGap,
            apply: cleanMode === 'apply',
            force: Boolean(force),
            onBeforeModify: backup ? onBeforeModify : null,
          });
          state.processed++;
          if (res.status === 'clean') state.clean++;
          else if (res.status === 'already_repaired') state.alreadyRepaired++;
          else if (res.status === 'needs_repair') {
            state.needsRepair++;
            state.totalGaps += res.gapCount || 0;
          } else if (res.status === 'repaired') {
            state.repaired++;
            state.totalGaps += res.gapsFixed || 0;
            state.secondsRemoved = Math.round((state.secondsRemoved + (res.secondsRemoved || 0)) * 100) / 100;
            log(`Fixed ${slug}: ${res.gapsFixed} gap(s), -${res.secondsRemoved.toFixed(1)}s (max was ${res.maxGap}s)`);
          }
          if ((res.maxGap || 0) >= safeMinGap) {
            // Every flagged sermon, so a long scan can be followed up in full (top 25 below is for display).
            state.affected.push({ slug, maxGap: res.maxGap, gapCount: res.gapCount });
            state.topAffected.push({
              slug,
              status: res.status,
              gapCount: res.gapCount,
              maxGap: res.maxGap,
              totalGapSeconds: res.totalGapSeconds,
              secondsRemoved: res.secondsRemoved || 0,
            });
            state.topAffected.sort((a, b) => b.maxGap - a.maxGap);
            if (state.topAffected.length > 25) state.topAffected.length = 25;
          }
          if (res.silentParagraphs?.length) {
            state.silentParagraphSermons.push({
              slug,
              paragraphs: res.silentParagraphs,
            });
          }
        } catch (err) {
          state.processed++;
          state.errors++;
          state.lastError = `${slug}: ${err.message}`;
          log(`ERROR ${slug}: ${err.message}`);
        }
      }
    });

    Promise.all(workers).finally(() => {
      state.running = false;
      state.currentSlug = null;
      state.finishedAt = Date.now();
      const dur = ((state.finishedAt - state.startedAt) / 1000).toFixed(1);
      log(state.cancelRequested
        ? `Cancelled after ${state.processed}/${state.total} sermons (${dur}s)`
        : `Finished ${state.processed}/${state.total} sermons in ${dur}s (${cleanMode === 'apply' ? `${state.repaired} repaired, -${state.secondsRemoved.toFixed(1)}s` : `${state.needsRepair} need repair`})`);
    });

    return status();
  }

  return { status, start, cancel };
}
