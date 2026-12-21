import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { exportTexts } from '../scripts/export-texts.mjs';
import { cleanSermon, segmentsHash, segmentsOf } from '../text-clean.mjs';

test('every language is exported in one layout with working relative links', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'spurgeon-export-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const root = join(folder, 'public');
  const output = join(folder, 's3');
  const sermon = { id: 'first', title: 'First', scripture: 'John 3:16', blocks: [{ id: 'p1', type: 'paragraph', text: 'Grace and peace be with you.' }] };
  await mkdir(join(root, 'library', 'sermons'), { recursive: true });
  await mkdir(join(root, 'library', 'texts', 'spa'), { recursive: true });
  await writeFile(join(root, 'library', 'catalog.json'), JSON.stringify({ items: [
    { id: 'first', volume: 1, number: 1, collection: 'Volume One' }, { id: 'second', volume: null }] }));
  for (const id of ['first', 'second']) await writeFile(join(root, 'library', 'sermons', `${id}.json`), JSON.stringify({ ...sermon, id }));
  const edition = { id: 'first', language: 'spa', title: 'Primero', scripture: 'Juan 3:16', method: 'machine', model: 'test', sourceHash: segmentsHash(segmentsOf(cleanSermon(sermon))), blocks: [{ id: 'p1', type: 'paragraph', role: 'body', text: 'Gracia y paz.' }] };
  await writeFile(join(root, 'library', 'texts', 'spa', 'first.json'), JSON.stringify(edition));
  await writeFile(join(root, 'library', 'texts', 'spa', 'second.json'), JSON.stringify({ ...edition, id: 'second', blocks: [] }));
  await writeFile(join(root, 'library', 'texts', 'spa', 'site-interface.json'), '{}');
  const audio = new Map([['first', { url: '../../../volume-01/first/qwen3-base.mp3', metadata: '../../../volume-01/first/qwen3-base.json', seconds: 9, draft: true }]]);
  const result = await exportTexts(root, output, audio);
  assert.deepEqual(result.problems, ['spa/second'], 'an incomplete edition is reported and left out');
  const base = 'https://example.test/api/c/spurgeon-sermons/';
  const open = async url => JSON.parse(await readFile(join(output, url.slice(base.length)), 'utf8'));
  const top = `${base}languages/index.json`;
  const { languages } = await open(top);
  assert.deepEqual(languages.map(entry => [entry.language, entry.sermonCount, entry.audioCount]), [['eng', 2, 1], ['spa', 1, 0]]);
  for (const entry of languages) {
    const languageUrl = new URL(entry.url, top).href;
    const [volume] = (await open(languageUrl)).volumes;
    const volumeUrl = new URL(volume.url, languageUrl).href;
    const [listed] = (await open(volumeUrl)).sermons;
    const transcript = await open(new URL(listed.transcript, volumeUrl).href);
    assert.equal(transcript.language, entry.language);
    assert.equal(transcript.blocks[0].id, 'p1');
    assert.equal(listed.englishTitle, 'First');
    if (entry.language === 'eng') assert.equal(new URL(listed.audio.url, volumeUrl).href, `${base}volume-01/first/qwen3-base.mp3`);
    else assert.deepEqual([listed.title, listed.scripture, listed.audio, listed.outdated], ['Primero', 'Juan 3:16', null, false]);
  }
  assert.equal((await exportTexts(root, output, audio)).written, 0, 'an unchanged library writes nothing');
});
