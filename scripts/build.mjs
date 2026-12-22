// Builds the web assets bundled into the Android and iOS apps (www/).
// The apps stream audio and sync accounts through the public website origin.
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, sep } from 'node:path';
import { correctCatalog } from '../text-clean.mjs';

const source = new URL('../public/', import.meta.url);
const target = new URL('../www/', import.meta.url);
const origin = process.env.SPURGEON_API_ORIGIN ?? 'https://spurgeon.faithcentral.app';
const bundleAllText = process.env.SPURGEON_BUNDLE_OFFLINE_LIBRARY === '1';
if (origin && new URL(origin).origin !== origin) throw new Error('Set SPURGEON_API_ORIGIN to a bare origin such as https://example.org');
const projectPath = resolve(fileURLToPath(new URL('../', import.meta.url)));
if (resolve(fileURLToPath(target)) !== `${projectPath}${sep}www`) throw new Error('Unsafe build output directory');
await rm(target, { recursive: true, force: true });
await mkdir(target, { recursive: true });
for (const entry of await readdir(source)) {
  if (['library', 'audio', 'exports', 'sw.js'].includes(entry)) continue;
  await cp(new URL(entry, source), new URL(entry, target), { recursive: true });
}
await writeFile(new URL('config.js', target), `export const apiOrigin = ${JSON.stringify(origin)};\n`);
// The catalog ships with the app so it opens instantly and works offline; the app refreshes it online.
await mkdir(new URL('library/sermons/', target), { recursive: true });
const extras = bundleAllText ? ['library/sermons'] : [];
for (const path of ['library/catalog.json', ...extras]) {
  await cp(new URL(path, source), new URL(path, target), { recursive: true, filter: name => !name.endsWith('.tmp') }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    console.warn(`Skipped missing ${path}`);
  });
}
const catalog = new URL('library/catalog.json', target);
await readFile(catalog, 'utf8').then(text => writeFile(catalog, JSON.stringify(correctCatalog(JSON.parse(text)))), error => { if (error.code !== 'ENOENT') throw error; });
console.log(`Built www/ for ${origin || 'a same-origin server'}${bundleAllText ? ' with all sermon texts' : ''}.`);
