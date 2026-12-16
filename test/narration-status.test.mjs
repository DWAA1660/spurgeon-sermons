import assert from 'node:assert/strict';
import { mkdtemp, mkdir, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { narrationStatus } from '../narration-status.mjs';

test('narration progress counts complete audio and estimates from finished segments', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spurgeon-narration-'));
  const work = join(root, 'work');
  const active = join(work, 'narration', 'active-sermon', '0123456789abcdef0123');
  await Promise.all([
    mkdir(join(root, 'library')), mkdir(join(root, 'audio')), mkdir(active, { recursive: true }),
  ]);
  const now = Date.now();
  const catalog = { items: [
    { id: 'complete-sermon', words: 1000 },
    { id: 'active-sermon', title: 'An Active Sermon', volume: 1, words: 1000 },
    { id: 'preview-sermon', words: 2000 },
    { id: 'guest', kind: 'guest contribution' },
  ] };
  await Promise.all([
    writeFile(join(root, 'library', 'catalog.json'), JSON.stringify(catalog)),
    writeFile(join(root, 'audio', 'complete-sermon.mp3'), 'audio'),
    writeFile(join(root, 'audio', 'complete-sermon.json'), '{}'),
    writeFile(join(root, 'audio', 'active-sermon.mp3'), 'unpublished'),
    writeFile(join(root, 'audio', 'preview-sermon.preview.mp3'), 'sample'),
    writeFile(join(root, 'audio', 'preview-sermon.preview.json'), '{}'),
    writeFile(join(work, 'narration-full.pid'), String(process.pid)),
    writeFile(join(work, 'narration-catalog.log'), 'active-sermon: segment 6–6 of 10\n'),
  ]);
  for (let index = 1; index <= 5; index++) {
    const clip = join(active, `${String(index).padStart(5, '0')}.wav`);
    const modified = new Date(now - (6 - index) * 60000);
    await writeFile(clip, Buffer.alloc(100));
    await utimes(clip, modified, modified);
  }
  await writeFile(join(active, '00006.tmp.wav'), Buffer.alloc(100));
  const status = await narrationStatus(root, work, now);
  assert.equal(status.state, 'running');
  assert.equal(status.total, 3);
  assert.equal(status.done, 1);
  assert.deepEqual(status.current, { title: 'An Active Sermon', volume: 1, done: 5, total: 10 });
  assert.equal(status.paceSecondsPerSegment, 60);
  assert.equal(status.estimatedSecondsRemaining, 1500);

  await writeFile(join(work, 'narration-full.pid'), '0');
  const stopped = await narrationStatus(root, work, now);
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.estimatedSecondsRemaining, null);
});
