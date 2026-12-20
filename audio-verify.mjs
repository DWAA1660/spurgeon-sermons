import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join, resolve, sep } from 'node:path';
import ffmpegStatic from 'ffmpeg-static';
import { detectSilences } from './gap-repair.mjs';

const SAMPLE_RATE = 24000;
const slugPattern = /^[a-z0-9-]+$/;
const backupIdPattern = /^[a-zA-Z0-9._-]+$/;
const HEADER_LINE_RE = /^(?:\(?no\.\s*\d+|a sermon(?:\s|$)|delivered by\b|at the metropolitan tabernacle\b|by (?:the )?(?:rev(?:erend)?\.?\s+)?c\s*\.\s*h\s*\.\s*spurgeon\b)/i;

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

function sha256File(path) {
  return new Promise((resolveHash, reject) => {
    const hasher = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', chunk => hasher.update(chunk));
    stream.on('end', () => resolveHash(hasher.digest('hex')));
    stream.on('error', reject);
  });
}

function spokenText(text) {
  let out = String(text || '').replace(/\bC\s*\.\s*H\s*\./g, 'C H');
  const titles = { Rev: 'Reverend', Dr: 'Doctor', Mr: 'Mister', Mrs: 'Missus' };
  out = out.replace(/\b(Rev|Dr|Mr|Mrs)\.(?=\s+[A-Z])/g, (_, t) => titles[t]);
  return out.replace(/\b(\d+):(\d+)\b/g, 'chapter $1, verse $2');
}

function expectedBlocks(sermon) {
  const blocks = Array.isArray(sermon?.blocks) ? sermon.blocks : [];
  const out = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const text = String(b?.text || '');
    if (i >= 5 || text.length > 240 || !HEADER_LINE_RE.test(text)) {
      out.push({
        id: b.id,
        type: b.type || 'paragraph',
        text,
        spoken: spokenText(text),
      });
    }
  }
  return out;
}

function decodeMp3(ffmpeg, mp3Path) {
  return new Promise((resolveAudio, reject) => {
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
      resolveAudio(samples);
    });
  });
}

function safeTimestampId(reason = 'manual') {
  const cleanReason = String(reason || 'manual').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'manual';
  const iso = new Date().toISOString().replace(/[-:.]/g, '');
  return `${iso}-${cleanReason}`;
}

async function writeJsonAtomic(filePath, payload) {
  const staged = `${filePath}.tmp`;
  await writeFile(staged, JSON.stringify(payload, null, 2), 'utf8');
  await rename(staged, filePath);
}

export async function sendAudioWithRange(request, response, filePath, contentType = 'audio/mpeg') {
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile()) {
    response.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify({ error: 'Audio file not found' }));
    return;
  }
  const total = info.size;
  const range = request.headers.range;
  const commonHeaders = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  };
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (match) {
      let start = match[1] ? Number(match[1]) : 0;
      let end = match[2] ? Number(match[2]) : total - 1;
      if (!match[1] && match[2]) {
        start = Math.max(0, total - Number(match[2]));
        end = total - 1;
      }
      if (start >= total || end >= total || start > end) {
        response.writeHead(416, { ...commonHeaders, 'Content-Range': `bytes */${total}` });
        response.end();
        return;
      }
      response.writeHead(206, {
        ...commonHeaders,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': end - start + 1,
      });
      if (request.method === 'HEAD') return response.end();
      const stream = createReadStream(filePath, { start, end });
      response.on('close', () => stream.destroy());
      stream.on('error', () => response.destroy());
      stream.pipe(response);
      return;
    }
  }
  response.writeHead(200, { ...commonHeaders, 'Content-Length': total });
  if (request.method === 'HEAD') return response.end();
  const stream = createReadStream(filePath);
  response.on('close', () => stream.destroy());
  stream.on('error', () => response.destroy());
  stream.pipe(response);
}

export function createBackupManager({ audioDir, dataDir }) {
  const backupRoot = resolve(dataDir, 'audio-backups');
  mkdirSync(backupRoot, { recursive: true });

  function safeBackupDir(slug, backupId) {
    if (!slugPattern.test(slug) || !backupIdPattern.test(backupId)) {
      throw new Error('Invalid slug or backup id');
    }
    const target = resolve(backupRoot, slug, backupId);
    if (!target.startsWith(`${backupRoot}${sep}`)) {
      throw new Error('Invalid backup path');
    }
    return target;
  }

  async function createBackup(slug, reason = 'manual') {
    if (!slugPattern.test(slug)) throw new Error('Invalid sermon slug');
    const mp3Path = join(audioDir, `${slug}.mp3`);
    const jsonPath = join(audioDir, `${slug}.json`);
    const [mp3Stat, jsonStat] = await Promise.all([
      stat(mp3Path).catch(() => null),
      stat(jsonPath).catch(() => null),
    ]);
    if (!mp3Stat?.isFile() || !jsonStat?.isFile()) {
      throw new Error(`Missing MP3 or JSON for ${slug}`);
    }
    const meta = JSON.parse(await readFile(jsonPath, 'utf8'));
    const backupId = safeTimestampId(reason);
    const dest = safeBackupDir(slug, backupId);
    await mkdir(dest, { recursive: true });
    await copyFile(mp3Path, join(dest, `${slug}.mp3`));
    await copyFile(jsonPath, join(dest, `${slug}.json`));
    const audioHash = meta.audioHash || await sha256File(mp3Path);
    const info = {
      id: backupId,
      slug,
      reason: String(reason || 'manual'),
      createdAt: Date.now(),
      bytes: mp3Stat.size,
      seconds: Number(meta.seconds || 0),
      audioHash,
    };
    await writeJsonAtomic(join(dest, 'meta.json'), info);
    return info;
  }

  async function listBackups(slugFilter = null) {
    if (slugFilter && !slugPattern.test(slugFilter)) {
      return { backups: [], totalCount: 0, totalBytes: 0 };
    }
    const slugs = slugFilter
      ? [slugFilter]
      : (await readdir(backupRoot).catch(() => [])).filter(s => slugPattern.test(s));
    const backups = [];
    let totalBytes = 0;
    for (const slug of slugs) {
      const slugDir = join(backupRoot, slug);
      const ids = (await readdir(slugDir).catch(() => [])).filter(id => backupIdPattern.test(id));
      for (const id of ids) {
        const dir = join(slugDir, id);
        const mp3Stat = await stat(join(dir, `${slug}.mp3`)).catch(() => null);
        if (!mp3Stat?.isFile()) continue;
        let info = null;
        try {
          info = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'));
        } catch {}
        totalBytes += mp3Stat.size;
        backups.push({
          id,
          slug,
          reason: info?.reason || 'backup',
          createdAt: info?.createdAt || Math.round(mp3Stat.mtimeMs),
          bytes: info?.bytes || mp3Stat.size,
          seconds: Number(info?.seconds || 0),
          audioHash: info?.audioHash || null,
        });
      }
    }
    backups.sort((a, b) => b.createdAt - a.createdAt);
    return { backups, totalCount: backups.length, totalBytes };
  }

  async function restoreBackup(slug, backupId, { safetyBackup = true } = {}) {
    const dir = safeBackupDir(slug, backupId);
    const srcMp3 = join(dir, `${slug}.mp3`);
    const srcJson = join(dir, `${slug}.json`);
    const [mp3Info, jsonInfo] = await Promise.all([
      stat(srcMp3).catch(() => null),
      stat(srcJson).catch(() => null),
    ]);
    if (!mp3Info?.isFile() || !jsonInfo?.isFile()) {
      throw new Error(`Backup ${backupId} for ${slug} is missing files`);
    }
    let createdSafety = null;
    if (safetyBackup) {
      const curMp3 = join(audioDir, `${slug}.mp3`);
      const curJson = join(audioDir, `${slug}.json`);
      const curExists = existsSync(curMp3) && existsSync(curJson);
      if (curExists) {
        const [curHash, bakHash] = await Promise.all([sha256File(curMp3), sha256File(srcMp3)]);
        if (curHash !== bakHash) {
          createdSafety = await createBackup(slug, 'pre-restore');
        }
      }
    }
    await mkdir(audioDir, { recursive: true });
    const stagedMp3 = join(audioDir, `${slug}.mp3.restore.tmp`);
    const stagedJson = join(audioDir, `${slug}.json.restore.tmp`);
    await copyFile(srcMp3, stagedMp3);
    await copyFile(srcJson, stagedJson);
    await rename(stagedMp3, join(audioDir, `${slug}.mp3`));
    await rename(stagedJson, join(audioDir, `${slug}.json`));
    return { ok: true, slug, restoredId: backupId, safetyBackup: createdSafety };
  }

  async function deleteBackup(slug, backupId) {
    const dir = safeBackupDir(slug, backupId);
    await rm(dir, { recursive: true, force: true });
    const slugDir = join(backupRoot, slug);
    const remaining = await readdir(slugDir).catch(() => []);
    if (!remaining.length) await rm(slugDir, { recursive: true, force: true }).catch(() => {});
    return { ok: true, slug, deletedId: backupId };
  }

  async function pruneBackups(keepPerSermon = 1) {
    const keep = Math.max(0, Math.min(20, Number(keepPerSermon) || 0));
    const { backups } = await listBackups();
    const bySlug = new Map();
    for (const b of backups) {
      if (!bySlug.has(b.slug)) bySlug.set(b.slug, []);
      bySlug.get(b.slug).push(b);
    }
    let deleted = 0;
    let bytesFreed = 0;
    for (const [slug, list] of bySlug) {
      list.sort((a, b) => b.createdAt - a.createdAt);
      for (const item of list.slice(keep)) {
        await deleteBackup(slug, item.id);
        deleted++;
        bytesFreed += item.bytes || 0;
      }
    }
    return { ok: true, deleted, bytesFreed, keptPerSermon: keep };
  }

  function getBackupAudioPath(slug, backupId) {
    return join(safeBackupDir(slug, backupId), `${slug}.mp3`);
  }

  return {
    backupRoot,
    createBackup,
    listBackups,
    restoreBackup,
    deleteBackup,
    pruneBackups,
    getBackupAudioPath,
  };
}

export async function tier1VerifySermon({
  slug, audioDir, libraryDir, ffmpeg,
  thresholdDb = -38.0, minGap = 2.0,
  minWpm = 95.0, maxWpm = 225.0,
  checkHashes = true,
}) {
  const mp3Path = join(audioDir, `${slug}.mp3`);
  const jsonPath = join(audioDir, `${slug}.json`);
  const sermonPath = join(libraryDir, 'sermons', `${slug}.json`);
  const issues = [];
  const flaggedAnchorSet = new Set();

  if (!existsSync(mp3Path)) return { slug, status: 'fail', tier: 'fast', issues: [{ type: 'missing_mp3' }], flaggedParagraphs: [], flaggedAnchors: [] };
  if (!existsSync(jsonPath)) return { slug, status: 'fail', tier: 'fast', issues: [{ type: 'missing_json' }], flaggedParagraphs: [], flaggedAnchors: [] };
  if (!existsSync(sermonPath)) return { slug, status: 'fail', tier: 'fast', issues: [{ type: 'missing_source_text' }], flaggedParagraphs: [], flaggedAnchors: [] };

  let meta;
  let sermon;
  try { meta = JSON.parse(await readFile(jsonPath, 'utf8')); }
  catch (err) { return { slug, status: 'fail', tier: 'fast', issues: [{ type: 'invalid_json', detail: err.message }], flaggedParagraphs: [], flaggedAnchors: [] }; }
  try { sermon = JSON.parse(await readFile(sermonPath, 'utf8')); }
  catch (err) { return { slug, status: 'fail', tier: 'fast', issues: [{ type: 'invalid_source_json', detail: err.message }], flaggedParagraphs: [], flaggedAnchors: [] }; }

  let audioHash = null;
  let sourceHash = null;
  if (checkHashes) {
    [audioHash, sourceHash] = await Promise.all([sha256File(mp3Path), sha256File(sermonPath)]);
    if (meta.audioHash && meta.audioHash.toLowerCase() !== audioHash) {
      issues.push({ type: 'audio_hash_mismatch', expected: meta.audioHash, actual: audioHash });
    }
    if (meta.sourceHash && meta.sourceHash.toLowerCase() !== sourceHash) {
      issues.push({ type: 'source_hash_mismatch', expected: meta.sourceHash, actual: sourceHash });
    }
  }

  let samples;
  try {
    samples = await decodeMp3(ffmpeg, mp3Path);
  } catch (err) {
    return {
      slug, status: 'fail', tier: 'fast', audioHash, sourceHash,
      issues: [...issues, { type: 'corrupt_mp3', detail: err.message }],
      flaggedParagraphs: [], flaggedAnchors: [],
    };
  }

  const actualSec = samples.length / SAMPLE_RATE;
  const manifestSec = Number(meta.seconds || 0);
  if (manifestSec <= 0 || Math.abs(actualSec - manifestSec) > 2.0) {
    issues.push({
      type: 'duration_mismatch',
      manifestSeconds: Math.round(manifestSec * 100) / 100,
      actualSeconds: Math.round(actualSec * 100) / 100,
    });
  }

  let maxAbs = 0;
  let clipped = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > maxAbs) maxAbs = a;
    if (a > 0.999) clipped++;
  }
  if (!samples.length || maxAbs < 0.02) {
    issues.push({ type: 'nearly_silent_audio' });
  } else if (clipped / samples.length > 0.002) {
    issues.push({ type: 'clipping', ratio: Math.round((clipped / samples.length) * 10000) / 10000 });
  }

  const gaps = detectSilences(samples, thresholdDb, minGap).map(g => ({
    start: Math.round(g.start * 100) / 100,
    end: Math.round(g.end * 100) / 100,
    duration: Math.round(g.duration * 100) / 100,
  }));
  if (gaps.length) {
    issues.push({
      type: 'silence_gaps',
      count: gaps.length,
      maxGap: gaps.reduce((m, g) => Math.max(m, g.duration), 0),
      totalGapSeconds: Math.round(gaps.reduce((s, g) => s + g.duration, 0) * 100) / 100,
      gaps,
    });
  }

  const blocks = expectedBlocks(sermon);
  const blockById = new Map(blocks.map(b => [b.id, b]));
  const paras = Array.isArray(meta.paragraphs) ? meta.paragraphs : [];
  const paraAnchorSet = new Set(paras.map(p => p.anchor));
  const missingAnchors = blocks.filter(b => !paraAnchorSet.has(b.id)).map(b => b.id);
  if (missingAnchors.length) {
    issues.push({ type: 'missing_paragraph_anchors', count: missingAnchors.length, anchors: missingAnchors.slice(0, 20) });
  }

  let prevT = -1;
  let nonMonotonic = 0;
  for (const p of paras) {
    const t = Number(p.seconds ?? -1);
    if (t < prevT || t < 0 || t > actualSec + 1.0) nonMonotonic++;
    prevT = t;
  }
  if (nonMonotonic) {
    issues.push({ type: 'bad_paragraph_timestamps', count: nonMonotonic });
  }

  const flaggedParagraphs = [];
  for (let i = 0; i < paras.length; i++) {
    const anchor = paras[i].anchor;
    const block = blockById.get(anchor);
    if (!anchor || !block) continue;
    const pStart = Math.max(0, Number(paras[i].seconds || 0));
    const pEnd = Math.min(actualSec, i + 1 < paras.length ? Number(paras[i + 1].seconds) : actualSec);
    const pDur = Math.max(0, pEnd - pStart);
    const words = block.spoken.trim().split(/\s+/).filter(Boolean).length;

    let silCovered = 0;
    for (const g of gaps) {
      const ov = Math.min(pEnd, g.end) - Math.max(pStart, g.start);
      if (ov > 0) silCovered += ov;
    }
    const activeSec = Math.max(0, pDur - silCovered);
    const effWpm = activeSec > 0.05 && words > 0 ? (words / activeSec) * 60 : 0;

    const reasons = [];
    if (pDur >= 2.5 && silCovered / Math.max(pDur, 1e-6) >= 0.85 && activeSec < 0.5) {
      reasons.push('silent_paragraph');
    } else if (silCovered >= 4.0 && ((pDur > 0 && silCovered / pDur >= 0.65 && activeSec < 1.8) || (words >= 4 && effWpm > 360))) {
      reasons.push('truncated_with_silence');
    } else if (words >= 12 && activeSec < 1.0) {
      reasons.push('cut_off_or_missing');
    } else if (words >= 15 && effWpm > maxWpm) {
      reasons.push('wpm_too_fast');
    } else if (words >= 15 && effWpm < minWpm) {
      reasons.push('wpm_too_slow');
    }

    if (reasons.length) {
      flaggedAnchorSet.add(anchor);
      flaggedParagraphs.push({
        anchor,
        start: Math.round(pStart * 100) / 100,
        end: Math.round(pEnd * 100) / 100,
        duration: Math.round(pDur * 100) / 100,
        activeSeconds: Math.round(activeSec * 100) / 100,
        silentSeconds: Math.round(silCovered * 100) / 100,
        words,
        wpm: Math.round(effWpm * 10) / 10,
        reasons,
      });
    }
  }

  if (flaggedParagraphs.length) {
    issues.push({ type: 'flagged_paragraphs_dsp', count: flaggedParagraphs.length });
  }

  const hardFails = new Set([
    'missing_mp3', 'missing_json', 'missing_source_text', 'invalid_json',
    'invalid_source_json', 'corrupt_mp3', 'duration_mismatch', 'nearly_silent_audio',
    'audio_hash_mismatch', 'source_hash_mismatch', 'missing_paragraph_anchors',
  ]);
  const status = issues.some(it => hardFails.has(it.type))
    ? 'fail'
    : (issues.length ? 'warn' : 'pass');

  return {
    slug,
    status,
    tier: 'fast',
    checkedAt: Date.now(),
    audioHash,
    sourceHash,
    seconds: Math.round(actualSec * 100) / 100,
    gapCount: gaps.length,
    maxGap: Math.round(gaps.reduce((m, g) => Math.max(m, g.duration), 0) * 100) / 100,
    issues,
    flaggedParagraphs,
    flaggedAnchors: [...flaggedAnchorSet].sort(),
    patchAnchors: [...flaggedAnchorSet].sort(),
  };
}

function summarizeResults(resultsMap) {
  const counts = { total: 0, pass: 0, warn: 0, fail: 0, gaps: 0, repetitions: 0, cutoffs: 0, dspFlaggedParagraphs: 0, whisperChecked: 0 };
  for (const r of resultsMap.values()) {
    counts.total++;
    if (r.status === 'pass') counts.pass++;
    else if (r.status === 'warn') counts.warn++;
    else if (r.status === 'fail') counts.fail++;
    if ((r.gapCount || 0) > 0) counts.gaps++;
    counts.dspFlaggedParagraphs += (r.flaggedParagraphs || []).length;
    if (r.tier === 'whisper') counts.whisperChecked++;
    const wf = r.whisperFindings || [];
    if (wf.some(f => (f.categories || []).includes('repetition'))) counts.repetitions++;
    if (wf.some(f => (f.categories || []).some(c => c === 'cut_off_tail' || c === 'missing_phrase' || c === 'empty_transcript'))) counts.cutoffs++;
  }
  return counts;
}

export function buildPatchQueueFromMap(resultsMap) {
  const items = [];
  let totalParagraphs = 0;
  for (const r of resultsMap.values()) {
    const anchors = [...new Set([...(r.patchAnchors || []), ...(r.flaggedAnchors || []), ...((r.whisperFindings || []).map(f => f.anchor))])].filter(Boolean).sort();
    if (anchors.length) {
      items.push({ slug: r.slug, anchors });
      totalParagraphs += anchors.length;
    }
  }
  items.sort((a, b) => a.slug.localeCompare(b.slug));
  return { items, totalSermons: items.length, totalParagraphs };
}

function probePython(bin) {
  const pyCheck = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (pyCheck.status !== 0) return null;
  const modCheck = spawnSync(bin, ['-c',
    'import json\n' +
    'out={"numpy":False,"whisper":False,"cuda":False}\n' +
    'try:\n import numpy; out["numpy"]=True\nexcept: pass\n' +
    'try:\n import faster_whisper; out["whisper"]=True\nexcept: pass\n' +
    'try:\n import torch; out["cuda"]=bool(torch.cuda.is_available())\nexcept:\n' +
    ' try:\n  import ctranslate2; out["cuda"]=ctranslate2.get_cuda_device_count()>0\n except: pass\n' +
    'print(json.dumps(out))'
  ], { encoding: 'utf8', timeout: 10000 });
  let parsed = { numpy: false, whisper: false, cuda: false };
  if (modCheck.status === 0) {
    try { parsed = JSON.parse(modCheck.stdout.trim()); } catch {}
  }
  return {
    pythonBin: bin,
    python: true,
    pythonVersion: (pyCheck.stdout || pyCheck.stderr || '').trim(),
    numpy: Boolean(parsed.numpy),
    fasterWhisper: Boolean(parsed.whisper),
    cuda: Boolean(parsed.cuda),
  };
}

function candidatePythons(scriptPath) {
  const appRoot = resolve(dirname(scriptPath), '..');
  const candidates = [];
  if (process.env.SPURGEON_PYTHON) candidates.push(process.env.SPURGEON_PYTHON);
  for (const rel of ['.venv/bin/python', '.venv/bin/python3', 'venv/bin/python', '.work/venv/bin/python', '.work/audio-venv/bin/python']) {
    const p = join(appRoot, rel);
    if (existsSync(p)) candidates.push(p);
  }
  for (const abs of ['/opt/spurgeon-venv/bin/python', '/opt/venv/bin/python', '/usr/local/bin/python3']) {
    if (existsSync(abs)) candidates.push(abs);
  }
  candidates.push('python3', 'python');
  return [...new Set(candidates)];
}

export function createAudioVerifyManager({ audioDir, libraryDir, dataDir, scriptPath }) {
  const reportPath = join(dataDir, 'verification-report.json');
  const stateJsonlPath = join(dataDir, 'verify-state.jsonl');
  let ffmpeg = null;
  let activeChild = null;
  let cachedCaps = null;

  // Map slug -> result object (persisted to verification-report.json)
  let resultsMap = new Map();
  let lastMeta = { generatedAt: null, tier: null };

  let loaded = false;
  async function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    try {
      const raw = JSON.parse(await readFile(reportPath, 'utf8'));
      const list = Array.isArray(raw?.results) ? raw.results : (Array.isArray(raw) ? raw : []);
      resultsMap = new Map(list.filter(r => r?.slug).map(r => [r.slug, r]));
      lastMeta = { generatedAt: raw?.generatedAt || null, tier: raw?.tier || null };
    } catch {}
  }

  async function persistReport(tier = null) {
    const results = [...resultsMap.values()].sort((a, b) => {
      const rank = { fail: 0, warn: 1, pass: 2 };
      const diff = (rank[a.status] ?? 3) - (rank[b.status] ?? 3);
      return diff !== 0 ? diff : a.slug.localeCompare(b.slug);
    });
    lastMeta = { generatedAt: new Date().toISOString(), tier: tier || lastMeta.tier || 'fast' };
    await writeJsonAtomic(reportPath, {
      ...lastMeta,
      summary: summarizeResults(resultsMap),
      total: results.length,
      results,
    });
  }

  let state = {
    running: false,
    mode: null,
    cancelRequested: false,
    startedAt: null,
    finishedAt: null,
    total: 0,
    processed: 0,
    currentSlug: null,
    recentLog: [],
    lastError: null,
    options: {},
  };

  function log(msg) {
    state.recentLog.push(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
    if (state.recentLog.length > 60) state.recentLog.shift();
  }

  function detectCapabilities() {
    const ttl = cachedCaps?.fasterWhisper ? 60000 : 10000;
    if (cachedCaps && Date.now() - cachedCaps.checkedAt < ttl) return cachedCaps;
    let firstWorking = null;
    let best = null;
    for (const bin of candidatePythons(scriptPath)) {
      const info = probePython(bin);
      if (!info) continue;
      if (!firstWorking) firstWorking = info;
      if (info.fasterWhisper) {
        best = info;
        break;
      }
    }
    const chosen = best || firstWorking || {
      pythonBin: 'python3',
      python: false,
      pythonVersion: null,
      numpy: false,
      fasterWhisper: false,
      cuda: false,
    };
    cachedCaps = {
      checkedAt: Date.now(),
      ...chosen,
      whisperScript: existsSync(scriptPath),
    };
    return cachedCaps;
  }

  async function status() {
    await ensureLoaded();
    return {
      ...state,
      summary: summarizeResults(resultsMap),
      patchQueueSummary: (() => {
        const q = buildPatchQueueFromMap(resultsMap);
        return { totalSermons: q.totalSermons, totalParagraphs: q.totalParagraphs };
      })(),
      lastReportAt: lastMeta.generatedAt,
      lastReportTier: lastMeta.tier,
      capabilities: detectCapabilities(),
      recentLog: state.recentLog.slice(-40),
    };
  }

  async function getReport({ filter = 'all', search = '', limit = 200, offset = 0 } = {}) {
    await ensureLoaded();
    const q = String(search || '').trim().toLowerCase();
    let list = [...resultsMap.values()];
    if (q) list = list.filter(r => r.slug.toLowerCase().includes(q));
    if (filter === 'fail') list = list.filter(r => r.status === 'fail');
    else if (filter === 'warn') list = list.filter(r => r.status === 'warn');
    else if (filter === 'pass') list = list.filter(r => r.status === 'pass');
    else if (filter === 'issues') list = list.filter(r => r.status !== 'pass');
    else if (filter === 'gaps') list = list.filter(r => (r.gapCount || 0) > 0);
    else if (filter === 'repetitions') list = list.filter(r => (r.whisperFindings || []).some(f => (f.categories || []).includes('repetition')));
    else if (filter === 'cutoffs') list = list.filter(r => (r.whisperFindings || []).some(f => (f.categories || []).some(c => c === 'cut_off_tail' || c === 'missing_phrase' || c === 'empty_transcript')) || (r.flaggedParagraphs || []).some(p => (p.reasons || []).some(x => x === 'silent_paragraph' || x === 'truncated_with_silence' || x === 'cut_off_or_missing' || x === 'wpm_too_fast')));
    else if (filter === 'whisper') list = list.filter(r => r.tier === 'whisper');

    const rank = { fail: 0, warn: 1, pass: 2 };
    list.sort((a, b) => {
      const diff = (rank[a.status] ?? 3) - (rank[b.status] ?? 3);
      return diff !== 0 ? diff : a.slug.localeCompare(b.slug);
    });

    const total = list.length;
    const safeOffset = Math.max(0, Number(offset) || 0);
    const safeLimit = Math.max(1, Math.min(50000, Number(limit) || 200));
    return {
      generatedAt: lastMeta.generatedAt,
      summary: summarizeResults(resultsMap),
      patchQueue: buildPatchQueueFromMap(resultsMap),
      filteredTotal: total,
      items: list.slice(safeOffset, safeOffset + safeLimit),
    };
  }

  async function clearReport() {
    await ensureLoaded();
    resultsMap.clear();
    lastMeta = { generatedAt: null, tier: null };
    await unlink(reportPath).catch(() => {});
    await unlink(stateJsonlPath).catch(() => {});
    return { ok: true };
  }

  function cancel() {
    if (!state.running) return false;
    state.cancelRequested = true;
    log('Cancel requested...');
    if (activeChild) {
      try { activeChild.kill('SIGTERM'); } catch {}
    }
    return true;
  }

  async function start(options = {}) {
    await ensureLoaded();
    if (state.running) {
      throw new Error('A verification job is already running.');
    }
    const mode = ['fast', 'whisper', 'whisper-targeted'].includes(options.mode) ? options.mode : 'fast';
    const minGap = Math.max(1.2, Math.min(10.0, Number(options.minGap) || 2.0));
    const thresholdDb = Math.max(-60, Math.min(-15, Number(options.thresholdDb) || -38.0));
    const minWpm = Math.max(40, Math.min(150, Number(options.minWpm) || 95.0));
    const maxWpm = Math.max(160, Math.min(350, Number(options.maxWpm) || 225.0));
    const skipHashes = Boolean(options.skipHashes);
    const concurrency = Math.max(1, Math.min(8, Number(options.concurrency) || 4));
    const onlyFailedFromReport = Boolean(options.onlyFailedFromReport);

    let slugs = [];
    if (Array.isArray(options.slugs) && options.slugs.length) {
      slugs = [...new Set(options.slugs.map(s => String(s).trim().replace(/\.(mp3|json)$/i, '')).filter(s => slugPattern.test(s)))];
    } else if (onlyFailedFromReport) {
      slugs = [...resultsMap.values()].filter(r => r.status !== 'pass').map(r => r.slug).sort();
    } else {
      const files = await readdir(audioDir).catch(() => []);
      slugs = files
        .filter(f => f.endsWith('.mp3') && !f.endsWith('.preview.mp3') && !f.endsWith('.tmp.mp3'))
        .map(f => f.slice(0, -4))
        .sort();
    }

    if (mode === 'whisper-targeted' && !slugs.length) {
      slugs = [...resultsMap.values()].filter(r => r.status !== 'pass' || (r.flaggedAnchors || []).length).map(r => r.slug).sort();
    }

    if (!slugs.length) {
      throw new Error('No matching sermons found to verify.');
    }

    if (mode === 'fast') {
      if (!ffmpeg || (ffmpeg !== 'ffmpeg' && !existsSync(ffmpeg))) {
        ffmpeg = resolveFfmpeg();
      }
      state = {
        running: true,
        mode,
        cancelRequested: false,
        startedAt: Date.now(),
        finishedAt: null,
        total: slugs.length,
        processed: 0,
        currentSlug: null,
        recentLog: [],
        lastError: null,
        options: { minGap, thresholdDb, minWpm, maxWpm, skipHashes, concurrency },
      };
      log(`Started Tier 1 fast verification on ${slugs.length} sermon(s) (minGap=${minGap}s, WPM ${minWpm}-${maxWpm})`);

      let nextIdx = 0;
      const workers = Array.from({ length: Math.min(concurrency, slugs.length) }, async () => {
        while (nextIdx < slugs.length && !state.cancelRequested) {
          const slug = slugs[nextIdx++];
          state.currentSlug = slug;
          try {
            const res = await tier1VerifySermon({
              slug, audioDir, libraryDir, ffmpeg,
              thresholdDb, minGap, minWpm, maxWpm,
              checkHashes: !skipHashes,
            });
            // Preserve previous whisperFindings if audioHash still matches!
            const prev = resultsMap.get(slug);
            if (prev?.tier === 'whisper' && prev.audioHash && res.audioHash && prev.audioHash === res.audioHash) {
              res.tier = 'whisper';
              res.whisperCheckedParagraphs = prev.whisperCheckedParagraphs;
              res.whisperFindings = prev.whisperFindings;
              res.patchAnchors = [...new Set([...(res.flaggedAnchors || []), ...((prev.whisperFindings || []).map(f => f.anchor))])].sort();
              if ((prev.whisperFindings || []).some(f => f.severity === 'fail')) res.status = 'fail';
              else if ((prev.whisperFindings || []).length && res.status === 'pass') res.status = 'warn';
            }
            resultsMap.set(slug, res);
            state.processed++;
            if (res.status !== 'pass' || slugs.length <= 20) {
              log(`${slug}: ${res.status.toUpperCase()} (gaps=${res.gapCount || 0}, flagged_paras=${(res.flaggedParagraphs || []).length})`);
            }
          } catch (err) {
            state.processed++;
            state.lastError = `${slug}: ${err.message}`;
            log(`ERROR ${slug}: ${err.message}`);
          }
          if (state.processed % 25 === 0) {
            await persistReport('fast').catch(() => {});
          }
        }
      });

      Promise.all(workers).finally(async () => {
        await persistReport('fast').catch(() => {});
        state.running = false;
        state.currentSlug = null;
        state.finishedAt = Date.now();
        const dur = ((state.finishedAt - state.startedAt) / 1000).toFixed(1);
        const s = summarizeResults(resultsMap);
        log(state.cancelRequested
          ? `Cancelled after ${state.processed}/${state.total} (${dur}s)`
          : `Finished ${state.processed}/${state.total} in ${dur}s — PASS: ${s.pass}, WARN: ${s.warn}, FAIL: ${s.fail}`);
      });

      return status();
    }

    // Tier 2 Whisper mode (spawns python3 scripts/verify_audio.py)
    const caps = detectCapabilities();
    if (!caps.python || !caps.fasterWhisper || !caps.whisperScript) {
      const missing = [];
      if (!caps.python) missing.push('python3');
      if (!caps.fasterWhisper) missing.push('faster-whisper');
      if (!caps.whisperScript) missing.push('scripts/verify_audio.py');
      throw new Error(`Whisper verification requires ${missing.join(', ')} on the server (checked ${caps.pythonBin}). Install in .venv or system Python with: pip install faster-whisper numpy imageio-ffmpeg — or set SPURGEON_PYTHON=/path/to/python`);
    }

    const allowedModels = new Set(['tiny.en', 'base.en', 'small.en', 'medium.en', 'distil-large-v3', 'large-v3-turbo']);
    const model = allowedModels.has(options.model) ? options.model : 'small.en';
    const device = options.device === 'cuda' ? 'cuda' : 'cpu';
    const beamSize = Math.max(1, Math.min(8, Number(options.beamSize) || 3));
    const resume = options.resume !== false;
    const shard = typeof options.shard === 'string' && /^[1-9][0-9]*\/[1-9][0-9]*$/.test(options.shard.trim())
      ? options.shard.trim()
      : null;

    const tmpReportPath = join(dataDir, 'whisper-run-report.json');
    const args = [
      scriptPath,
      '--audio-dir', audioDir,
      '--library-dir', libraryDir,
      '--tier', 'whisper',
      '--model', model,
      '--device', device,
      '--beam-size', String(beamSize),
      '--min-gap', String(minGap),
      '--threshold-db', String(thresholdDb),
      '--min-wpm', String(minWpm),
      '--max-wpm', String(maxWpm),
      '--state', stateJsonlPath,
      '--report', tmpReportPath,
    ];
    if (skipHashes) args.push('--skip-hashes');
    if (resume) args.push('--resume');
    if (shard) args.push('--shard', shard);

    if (mode === 'whisper-targeted') {
      await persistReport();
      args.push('--from-report', reportPath, '--only-flagged-paragraphs');
      if (Array.isArray(options.slugs) && options.slugs.length) {
        args.push('--slug', ...slugs);
      }
    } else if ((Array.isArray(options.slugs) && options.slugs.length) || onlyFailedFromReport) {
      args.push('--slug', ...slugs);
    }

    state = {
      running: true,
      mode,
      cancelRequested: false,
      startedAt: Date.now(),
      finishedAt: null,
      total: slugs.length,
      processed: 0,
      currentSlug: null,
      recentLog: [],
      lastError: null,
      options: { model, device, beamSize, shard, resume, minGap, minWpm, maxWpm },
    };
    log(`Started Whisper (${model} on ${device}) for ${slugs.length} sermon(s)...`);

    const child = spawn(caps.pythonBin || 'python3', args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    activeChild = child;

    let stdoutBuf = '';
    child.stdout.on('data', chunk => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        log(trimmed);
        const match = /^\[(\d+)\/(\d+)\]\s+([a-z0-9-]+):/.exec(trimmed);
        if (match) {
          state.processed = Number(match[1]);
          state.total = Number(match[2]);
          state.currentSlug = match[3];
        }
      }
    });
    child.stderr.on('data', chunk => {
      const text = chunk.toString('utf8').trim();
      if (text) {
        for (const line of text.split(/\r?\n/)) {
          if (line.trim()) log(`stderr: ${line.trim()}`);
        }
      }
    });

    child.on('error', err => {
      state.lastError = err.message;
      log(`Spawn error: ${err.message}`);
    });

    child.on('close', async code => {
      activeChild = null;
      try {
        const raw = JSON.parse(await readFile(tmpReportPath, 'utf8'));
        const list = Array.isArray(raw?.results) ? raw.results : [];
        for (const item of list) {
          if (item?.slug) {
            item.checkedAt = Date.now();
            resultsMap.set(item.slug, item);
          }
        }
        await persistReport('whisper');
      } catch {}
      state.running = false;
      state.currentSlug = null;
      state.finishedAt = Date.now();
      const dur = ((state.finishedAt - state.startedAt) / 1000).toFixed(1);
      if (state.cancelRequested) {
        log(`Whisper verification cancelled (${dur}s)`);
      } else if (code !== 0) {
        state.lastError = `Whisper process exited with code ${code}`;
        log(`Whisper failed (exit code ${code}, ${dur}s)`);
      } else {
        const s = summarizeResults(resultsMap);
        log(`Whisper finished in ${dur}s — PASS: ${s.pass}, WARN: ${s.warn}, FAIL: ${s.fail}, repeats: ${s.repetitions}, cutoffs: ${s.cutoffs}`);
      }
    });

    return status();
  }

  return { status, getReport, clearReport, start, cancel, detectCapabilities };
}
