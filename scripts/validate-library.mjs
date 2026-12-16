import { readFile, readdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const library = new URL('../public/library/', import.meta.url);
const transcripts = new URL('sermons/', library);
const catalog = JSON.parse(await readFile(new URL('catalog.json', library), 'utf8'));
const files = new Set((await readdir(transcripts)).filter(name => name.endsWith('.json')));
const ids = new Set();
const checksums = new Map();
const volumes = new Map();
const errors = [];
const review = [];
let wordCount = 0;
let readable = 0;

for (let offset = 0; offset < catalog.items.length; offset += 32) {
  await Promise.all(catalog.items.slice(offset, offset + 32).map(async item => {
    const { id, volume } = item;
    if (!/^[a-z0-9-]+$/.test(id) || ids.has(id)) {
      errors.push({ id, issue: 'Invalid or duplicate catalog ID' });
      return;
    }
    ids.add(id);
    const group = volumes.get(volume) ?? { indexed: 0, readable: 0 };
    group.indexed++;
    volumes.set(volume, group);
    const filename = `${id}.json`;
    if (!files.delete(filename)) {
      (item.linkOnly ? review : errors).push({ id, issue: 'Missing transcript' });
      return;
    }

    try {
      const sermon = JSON.parse(await readFile(new URL(filename, transcripts), 'utf8'));
      if (sermon.id !== id || !sermon.title || !sermon.source || !sermon.blocks?.length) throw new Error('Invalid transcript metadata');
      const anchors = new Set();
      for (const block of sermon.blocks) {
        if (!/^p\d+$/.test(block.id) || anchors.has(block.id) || typeof block.text !== 'string' || !block.text.trim()) {
          throw new Error(`Invalid or repeated paragraph anchor ${block.id}`);
        }
        anchors.add(block.id);
      }
      const text = sermon.blocks.map(block => block.text).join(' ');
      const words = text.trim().split(/\s+/).length;
      if (item.kind === 'sermon' && (words < 500 || (item.words && words < item.words * 0.85))) {
        review.push({ id, issue: 'Length differs from catalog or looks unusually short', words, catalogWords: item.words });
      }
      const hash = createHash('sha256').update(text.replace(/\s+/g, ' ').toLowerCase()).digest('hex');
      const previous = checksums.get(hash);
      if (previous) review.push({ id, other: previous, issue: 'Identical transcript body' });
      else checksums.set(hash, id);
      wordCount += words;
      group.readable++;
      readable++;
    } catch (error) {
      errors.push({ id, issue: error.message });
    }
  }));
}

for (let volume = 1; volume <= 63; volume++) {
  if (!volumes.has(volume)) errors.push({ volume, issue: 'Volume missing from catalog' });
}
for (const file of files) errors.push({ file, issue: 'Transcript is absent from the catalog' });
const report = { indexed: catalog.items.length, readable, words: wordCount, volumes: Object.fromEntries(volumes), errors, review };
const destination = process.argv[2];
if (destination) await writeFile(destination, JSON.stringify(report, null, 2));
console.log(`${readable}/${catalog.items.length} readable; ${[...volumes.keys()].filter(Boolean).length} volumes; ${wordCount.toLocaleString()} words`);
console.log(`${errors.length} structural errors; ${review.length} items for editorial review`);
if (errors.length) {
  console.error(errors.slice(0, 8));
  process.exitCode = 1;
}
