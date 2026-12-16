import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, sep } from 'node:path';

const source = new URL('../public/', import.meta.url);
const target = new URL('../www/', import.meta.url);
const origin = process.env.SPURGEON_API_ORIGIN || '';
const bundleAllText = process.env.SPURGEON_BUNDLE_OFFLINE_LIBRARY === '1';
if (origin && new URL(origin).origin !== origin) throw new Error('Set SPURGEON_API_ORIGIN to a bare origin.');
const projectPath = resolve(fileURLToPath(new URL('../', import.meta.url)));
if (resolve(fileURLToPath(target)) !== `${projectPath}${sep}www`) throw new Error('Unsafe build output directory');
await rm(target, { recursive: true, force: true });
await mkdir(target, { recursive: true });
for (const entry of await readdir(source)) {
  if (entry === 'library' || entry === 'audio' || entry === 'exports') continue;
  await cp(new URL(entry, source), new URL(entry, target), { recursive: true });
}
await writeFile(new URL('config.js', target), `export const apiOrigin = ${JSON.stringify(origin)};\n`);
const bundledSermons = [
  'the-immutability-of-god', 'immutability-of-god', 'preach-the-gospel',
  'compel-them-to-come-in', 'the-first-sermon-in-the-tabernacle', 'cheering-congratulation'
];
await mkdir(new URL('library/sermons/', target), { recursive: true });
await mkdir(new URL('audio/', target), { recursive: true });
const chapters = bundleAllText ? ['library/sermons'] : bundledSermons.map(id => `library/sermons/${id}.json`);
const audio = ['preach-the-gospel', 'thy-redeemer', 'preach-the-gospel.preview'].flatMap(id => [`audio/${id}.json`, `audio/${id}.mp3`]);
for (const path of ['library/catalog.json', ...chapters, ...audio]) {
  // The native preview can be built before the corpus import or audio audition finishes.
  await cp(new URL(path, source), new URL(path, target), { recursive: true, filter: name => !name.endsWith('.tmp') }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
}
