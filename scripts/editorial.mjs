import { readFileSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const corrections = JSON.parse(readFileSync(new URL('./editorial-corrections.json', import.meta.url), 'utf8'));

export function applyEditorial(sermon) {
  const entries = corrections[sermon.id];
  if (!entries) return false;
  const applied = sermon.corrections || [];
  let changed = false;
  for (const entry of entries) {
    if (applied.some(item => item.before === entry.before && item.after === entry.after)) continue;
    const matches = sermon.blocks.filter(block => block.text.includes(entry.before));
    if (matches.length !== 1 || matches[0].text.split(entry.before).length !== 2) {
      throw new Error(`${sermon.id} requires editorial review. Expected one occurrence of ${JSON.stringify(entry.before)}.`);
    }
    const [block] = matches;
    block.text = block.text.replace(entry.before, entry.after);
    applied.push({ ...entry, anchor: block.id });
    changed = true;
  }
  if (changed) sermon.corrections = applied;
  return changed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const library = new URL('../public/library/sermons/', import.meta.url);
  for (const id of Object.keys(corrections)) {
    const file = new URL(`${id}.json`, library);
    const sermon = JSON.parse(await readFile(file, 'utf8'));
    if (!applyEditorial(sermon)) continue;
    const temporary = new URL(`${id}.edit.tmp`, library);
    await writeFile(temporary, JSON.stringify(sermon));
    await rename(temporary, file);
    console.log(`${id}: ${sermon.corrections.length} documented transcription corrections`);
  }
}
