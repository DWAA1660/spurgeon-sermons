import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildPatchQueueFromMap, createBackupManager, tier1VerifySermon } from '../audio-verify.mjs';

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

test('backup manager creates, lists, restores safely, prunes, and blocks traversal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'spurgeon-backup-'));
  try {
    const audioDir = join(dir, 'audio');
    const dataDir = join(dir, 'data');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(audioDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    const origMp3 = Buffer.from('original-mp3-data');
    const origJson = JSON.stringify({ id: 'test-sermon', seconds: 42.5, audioHash: sha256(origMp3) });
    await writeFile(join(audioDir, 'test-sermon.mp3'), origMp3);
    await writeFile(join(audioDir, 'test-sermon.json'), origJson);

    const mgr = createBackupManager({ audioDir, dataDir });
    const b1 = await mgr.createBackup('test-sermon', 'gap-repair');
    assert.equal(b1.slug, 'test-sermon');
    assert.equal(b1.reason, 'gap-repair');

    // Modify live file
    const fixedMp3 = Buffer.from('fixed-mp3-data-longer');
    await writeFile(join(audioDir, 'test-sermon.mp3'), fixedMp3);
    await writeFile(join(audioDir, 'test-sermon.json'), JSON.stringify({ id: 'test-sermon', seconds: 39.0, audioHash: sha256(fixedMp3) }));

    // Ensure distinct timestamp for second backup
    await new Promise(r => setTimeout(r, 5));
    const b2 = await mgr.createBackup('test-sermon', 'manual');
    const listed = await mgr.listBackups('test-sermon');
    assert.equal(listed.totalCount, 2);
    assert.equal(listed.totalBytes, origMp3.length + fixedMp3.length);

    // Restore b1 -> should save current as pre-restore safety backup
    const restored = await mgr.restoreBackup('test-sermon', b1.id, { safetyBackup: true });
    assert.equal(restored.ok, true);
    assert.equal(restored.safetyBackup.reason, 'pre-restore');
    assert.deepEqual(await readFile(join(audioDir, 'test-sermon.mp3')), origMp3);

    // Path traversal blocked
    assert.throws(() => mgr.getBackupAudioPath('test-sermon', '../../etc/passwd'));

    // Prune keeping latest 1
    const pruned = await mgr.pruneBackups(1);
    assert.equal(pruned.deleted, 2);
    const afterPrune = await mgr.listBackups('test-sermon');
    assert.equal(afterPrune.totalCount, 1);

    // Delete last backup
    await mgr.deleteBackup('test-sermon', afterPrune.backups[0].id);
    assert.equal((await mgr.listBackups()).totalCount, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('tier1VerifySermon flags missing files cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'spurgeon-verify-'));
  try {
    const res = await tier1VerifySermon({
      slug: 'does-not-exist',
      audioDir: join(dir, 'audio'),
      libraryDir: join(dir, 'library'),
      ffmpeg: 'ffmpeg',
    });
    assert.equal(res.status, 'fail');
    assert.equal(res.issues[0].type, 'missing_mp3');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('buildPatchQueueFromMap merges DSP and Whisper anchors without duplicates', () => {
  const map = new Map([
    ['sermon-b', { slug: 'sermon-b', flaggedAnchors: ['p3'], patchAnchors: ['p1', 'p3'], whisperFindings: [{ anchor: 'p9' }] }],
    ['sermon-a', { slug: 'sermon-a', flaggedAnchors: [], patchAnchors: [], whisperFindings: [] }],
  ]);
  const q = buildPatchQueueFromMap(map);
  assert.equal(q.totalSermons, 1);
  assert.equal(q.totalParagraphs, 3);
  assert.deepEqual(q.items, [{ slug: 'sermon-b', anchors: ['p1', 'p3', 'p9'] }]);
});
