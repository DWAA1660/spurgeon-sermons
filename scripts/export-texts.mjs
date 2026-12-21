// Builds the multi-language text collection for S3 in a local folder.
//
//   node scripts/export-texts.mjs [output folder]      (default .work/s3)
//
// The tree goes under api/c/spurgeon-sermons/ in the audio bucket, beside the existing English files:
//
//   languages/index.json                                 every language, with counts
//   languages/<iso639-3>/index.json                      volumes that have text in that language
//   languages/<iso639-3>/volume-NN/index.json            sermons, with translated titles and references
//   languages/<iso639-3>/volume-NN/<sermon>/transcript.json
//   languages/<iso639-3>/volume-NN/<sermon>/<reader>.mp3 and .json   (reserved for future recordings)
//
// English appears here too, as the cleaned edition the translations are made from. Its recordings are
// linked where they already are. Paragraph ids are the same in every language and in the audio timings.
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { languages, source } from '../languages.mjs';
import { cleanSermon, segmentsHash, segmentsOf } from '../text-clean.mjs';

const publicDomain = 'https://creativecommons.org/publicdomain/mark/1.0/';
const cc0 = 'https://creativecommons.org/publicdomain/zero/1.0/';
const volumeId = item => item.volume == null ? 'supplement' : `volume-${String(item.volume).padStart(2, '0')}`;
const hosted = 'https://audio.bible.helloao.org/api/c/spurgeon-sermons/';

// Recordings that are already in the bucket, by sermon id.
export async function hostedAudio(base = hosted) {
  const get = async path => { const response = await fetch(new URL(path, base)); if (!response.ok) throw new Error(`${path}: ${response.status}`); return response.json(); };
  const { volumes } = await get('index.json');
  const lists = await Promise.all(volumes.map(volume => get(volume.url)));
  return new Map(lists.flatMap(volume => volume.sermons.filter(sermon => sermon.audio).map(({ id, audio }) => [id, {
    url: `../../../${volume.id}/${audio.url}`, metadata: `../../../${volume.id}/${audio.metadata}`, seconds: audio.seconds, draft: audio.draft,
  }])));
}

const readJson = path => readFile(path, 'utf8').then(JSON.parse);

export async function exportTexts(root, output, audio = new Map()) {
  const { items } = await readJson(join(root, 'library', 'catalog.json'));
  let written = 0;
  async function put(path, value) {
    const file = join(output, path);
    const text = `${JSON.stringify(value)}\n`;
    if (await readFile(file, 'utf8').catch(() => null) === text) return;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(`${file}.tmp`, text);
    await rename(`${file}.tmp`, file);
    written++;
  }

  // What each translation is compared with. Only the English export needs the whole text.
  const english = new Map();
  const listed = [];
  const problems = [];
  for (const language of [source, ...languages]) {
    const { code, tag, name, english: englishName, dir } = language;
    const isSource = code === source.code;
    const available = isSource ? null : new Set(await readdir(join(root, 'library', 'texts', code)).catch(() => []));
    if (available && !available.size) continue;
    const volumes = new Map();
    const base = `languages/${code}`;
    for (const item of items) {
      if (available && !available.has(`${item.id}.json`)) continue;
      let edition;
      if (isSource) {
        const original = await readFile(join(root, 'library', 'sermons', `${item.id}.json`), 'utf8').then(JSON.parse, () => null);
        if (!original) continue;
        const clean = cleanSermon(original);
        edition = { ...clean, sourceHash: segmentsHash(segmentsOf(clean)), method: 'edited', license: publicDomain };
        english.set(item.id, { title: clean.title, scripture: clean.scripture, sourceHash: edition.sourceHash, ids: clean.blocks.map(block => block.id) });
      }
      const clean = english.get(item.id);
      if (!clean) continue;
      if (!isSource) {
        edition = await readJson(join(root, 'library', 'texts', code, `${item.id}.json`));
        const same = edition.language === code && edition.id === item.id && edition.blocks.length === clean.ids.length &&
          edition.blocks.every((block, index) => block.id === clean.ids[index] && block.text);
        if (!same) { problems.push(`${code}/${item.id}`); continue; }
      }
      const volume = volumeId(item);
      await put(`${base}/${volume}/${item.id}/transcript.json`, edition);
      if (!volumes.has(volume)) volumes.set(volume, { id: volume, number: item.volume ?? null, title: volume === 'supplement' ? 'Supplemental material' : item.collection, sermons: [] });
      volumes.get(volume).sermons.push({
        id: item.id, number: item.number ?? null, title: edition.title, englishTitle: clean.title, subtitle: edition.subtitle ?? null,
        scripture: edition.scripture ?? null, englishScripture: clean.scripture, preachedOn: item.preachedOn ?? null, publicationYear: item.publicationYear ?? null,
        method: edition.method, ...(edition.model ? { model: edition.model } : {}),
        // The translation was made from an earlier state of the English text.
        ...(isSource ? {} : { outdated: edition.sourceHash !== clean.sourceHash }),
        transcript: `${item.id}/transcript.json`,
        audio: (isSource && audio.get(item.id)) || null,
      });
    }
    if (!volumes.size) continue;
    const summaries = [];
    for (const volume of volumes.values()) {
      const { sermons, ...head } = volume;
      const summary = { ...head, sermonCount: sermons.length, audioCount: sermons.filter(entry => entry.audio).length };
      await put(`${base}/${volume.id}/index.json`, { ...summary, language: code, sermons });
      summaries.push({ ...summary, url: `${volume.id}/index.json` });
    }
    const total = key => summaries.reduce((sum, volume) => sum + volume[key], 0);
    const summary = { language: code, tag, name, englishName, direction: dir, sermonCount: total('sermonCount'), audioCount: total('audioCount') };
    await put(`${base}/index.json`, {
      schemaVersion: 1, id: 'spurgeon-sermons', title: 'Spurgeon Sermons', author: 'Charles Haddon Spurgeon', ...summary,
      textLicense: isSource ? publicDomain : cc0, volumes: summaries,
    });
    listed.push({ ...summary, url: `${code}/index.json` });
  }
  await put('languages/index.json', {
    schemaVersion: 1, id: 'spurgeon-sermons', title: 'Spurgeon Sermons', sourceLanguage: source.code,
    sermonCount: items.length, languages: listed,
  });
  return { written, languages: listed, problems };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const project = fileURLToPath(new URL('../', import.meta.url));
  const root = resolve(process.env.SPURGEON_PUBLIC_DIR || join(project, 'public'));
  const output = resolve(process.argv[2] || join(project, '.work', 's3'));
  const result = await exportTexts(root, output, await hostedAudio());
  console.log(`${result.written} files written to ${output}`);
  for (const { language, englishName, sermonCount } of result.languages) console.log(`${language} ${englishName}: ${sermonCount}`);
  if (result.problems.length) {
    console.error(`Left out ${result.problems.length} editions that no longer match the English: ${result.problems.slice(0, 10).join(', ')}`);
    process.exitCode = 1;
  }
}
