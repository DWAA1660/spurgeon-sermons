import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { volumeEpub } from '../epub.mjs';

const root = fileURLToPath(new URL('../public/', import.meta.url));
const fallback = fileURLToPath(new URL('../public/exports/spurgeons-sermons-epub-library.zip', import.meta.url));
const destination = resolve(process.argv[2] || fallback);
const books = {};

for (let volume = 1; volume <= 63; volume++) {
  const epub = await volumeEpub(root, volume);
  if (!epub) throw new Error(`Volume ${volume} is incomplete. Resume the catalog import first.`);
  const number = String(volume).padStart(2, '0');
  books[`Volume ${number} (${1854 + volume}).epub`] = [epub, { level: 0 }];
}
const supplement = await volumeEpub(root, null);
if (supplement) books['Supplemental Collection.epub'] = [supplement, { level: 0 }];
const count = Object.keys(books).length;
books['Read me.txt'] = strToU8([
  "Spurgeon's Sermons", '',
  'Open the EPUB books in your e-reader. The numbered volumes follow printed publication order.',
  'Individual chapters link to their transcription sources. The text corpus and historical metadata remain under editorial review.',
  'Source index and licensing: https://thesermonarchive.org/data/', '',
].join('\n'));

await mkdir(dirname(destination), { recursive: true });
const temporary = `${destination}.tmp`;
await writeFile(temporary, zipSync(books));
await rename(temporary, destination);
console.log(`${count} EPUB books written to ${destination}`);
