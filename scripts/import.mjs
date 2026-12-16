import { parse, parseFragment, serialize } from 'parse5';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { reconcile } from './catalog-audit.mjs';
import { printedDates } from './chronology.mjs';
import { applyEditorial } from './editorial.mjs';

const root = new URL('../public/library/', import.meta.url);
const texts = new URL('sermons/', root);
const api = 'https://thesermonarchive.org/wp-json/tsa/v1/';
const pageSize = 100;
const catalogOnly = process.argv.includes('--catalog-only');
const resume = process.argv.includes('--resume');
const alternateOnly = process.argv.includes('--alternate-only');
let nextRequest = 0;
let stop = false;
process.on('SIGINT', () => { stop = true; });

async function get(url) {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (stop) throw new Error('Import interrupted');
    const slot = Math.max(Date.now(), nextRequest);
    nextRequest = slot + 850;
    await delay(slot - Date.now());
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': 'SpurgeonsSermonsCorpusImporter/0.1', Accept: 'application/json' },
        signal: AbortSignal.timeout(25000)
      });
      if (response.ok) return await response.json();
      if (response.status === 429) {
        const retryAfter = response.headers.get('retry-after');
        const wait = Number(retryAfter) * 1000 || Date.parse(retryAfter) - Date.now() || 30000;
        nextRequest = Math.max(nextRequest, Date.now() + wait);
      }
      if (response.status === 404) return null;
      throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      if (attempt === 3) throw new Error(`${url} ${error.message}`);
      await delay(1000 * 2 ** attempt);
    }
  }
}

async function save(url, value) {
  const temporary = new URL(`${url.pathname.split('/').at(-1)}.tmp`, url);
  await writeFile(temporary, JSON.stringify(value));
  await rename(temporary, url);
}

function metadata(item) {
  const match = item.collection?.match(/\bVolume (\d+)\s+\((\d{4})\)/i);
  const slug = new URL(item.url).pathname.split('/').filter(Boolean).at(-1);
  if (!/^[a-z0-9-]+$/.test(slug)) throw new Error(`Unsafe source slug ${slug}`);
  return {
    id: slug, title: item.title, subtitle: item.subtitle, number: item.number,
    kind: item.kind, volume: match ? Number(match[1]) : null,
    publicationYear: match ? Number(match[2]) : null, collection: item.collection,
    sourceDate: item.preached_on, scripture: item.text_ref?.label, words: item.word_count,
    source: item.url
  };
}

const blockTags = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'blockquote', 'li', 'pre', 'table']);
const nestedTags = new Set(['p', 'blockquote', 'li', 'pre', 'table']);
const skippedTags = new Set(['script', 'style', 'iframe']);
const skippedClasses = new Set(['printed-head', 'page-number', 'pagenum', 'footnote-ref']);

function excluded(node) {
  const classes = node.attrs?.find(entry => entry.name === 'class')?.value.split(/\s+/) || [];
  return skippedTags.has(node.tagName) || classes.some(name => skippedClasses.has(name));
}

function visibleText(node) {
  if (excluded(node)) return '';
  if (node.nodeName === '#text') return node.value;
  return (node.childNodes || []).map(child => visibleText(child)).join('');
}

function collectBlocks(html) {
  const blocks = [];
  let index = 0;
  function visit(node, nested = false) {
    if (excluded(node)) return;
    const tag = node.tagName;
    if (blockTags.has(tag)) {
      index++;
      if (!nested) {
        const text = visibleText(node).replace(/\s+/g, ' ').trim();
        const type = /^h[1-4]$/.test(tag) ? 'heading' : tag === 'blockquote' ? 'quote' : 'paragraph';
        if (text) blocks.push({ id: `p${index}`, type, text });
      }
    }
    for (const child of node.childNodes || []) visit(child, nested || nestedTags.has(tag));
  }
  visit(parseFragment(html));
  return blocks;
}

function findNode(node, check) {
  if (check(node)) return node;
  for (const child of node.childNodes || []) {
    const match = findNode(child, check);
    if (match) return match;
  }
  return null;
}

async function importAlternate(catalog) {
  for (const item of catalog.items.filter(item => item.archiveMissing)) {
    const destination = new URL(`${item.id}.json`, texts);
    if (await stat(destination).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))) {
      item.linkOnly = false;
      continue;
    }
    const response = await fetch(item.source, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'SpurgeonsSermonsCorpusImporter/0.1' } });
    if (!response.ok) throw new Error(`Alternate source for ${item.id} returned HTTP ${response.status}`);
    const tree = parse(await response.text());
    const contentClass = item.number === 1548 ? 'article__body__content' : 'sermon-content';
    const content = findNode(tree, node => node.attrs?.some(attr => attr.name === 'class' && attr.value.split(/\s+/).includes(contentClass)));
    if (!content) throw new Error(`Missing sermon body: ${item.id}`);
    const quoted = findNode(tree, node => item.number === 1548 ? node.tagName === 'h5' && visibleText(node).includes('Mark vi. 20')
      : node.tagName === 'blockquote' && node.attrs?.some(attr => attr.name === 'class' && attr.value === 'scripture-text'));
    const blocks = collectBlocks(serialize(content));
    while (blocks[0]?.type === 'heading' && /^NO.\s*\d+/i.test(blocks[0].text)) blocks.shift();
    if (!blocks.length || blocks.map(block => block.text).join(' ').split(/\s+/).length < 3000) throw new Error(`Incomplete transcript: ${item.id}`);
    if (quoted) blocks.unshift({ id: 'p0', type: 'quote', text: visibleText(quoted).replace(/\s+/g, ' ').trim() });
    item.linkOnly = false;
    item.words = blocks.map(block => block.text).join(' ').split(/\s+/).length;
    item.review = 'Alternate transcription requires comparison against the original printed edition';
    await save(destination, { ...item, preachedOn: item.sourceDate || null, venue: 'Metropolitan Tabernacle, Newington',
      edition: { collection: item.collection, publisher: 'Passmore & Alabaster, London', license: 'Original sermon public domain. Alternate electronic transcription, editorial additions excluded.' },
      transcriptionSource: item.source, cleanupLevel: 'review pending', blocks });
    console.log(`Imported alternate source for ${item.title} (${item.words} words)`);
  }
  await save(catalogUrl, catalog);
}

function transcript(item, detail) {
  const edition = detail?.texts?.find(x => x.lang === 'en' && x.role === 'primary');
  if (!edition?.html) throw new Error('No English primary text');
  const blocks = collectBlocks(edition.html);
  if (!blocks.length) throw new Error('No readable paragraphs');
  // Retain the archive's dates as evidence. Late dates often refer to publication.
  const heading = findNode(parseFragment(edition.html.slice(0, 1400)), node => node.attrs?.some(attr => attr.name === 'class' && attr.value === 'printed-head'));
  const dates = heading ? printedDates((heading.childNodes || []).map(node => visibleText(node)).join(' ')) : {};
  const date = dates.preachedOn || (item.sourceDate && item.sourceDate < '1892' && item.sourceDate !== dates.publishedOn ? item.sourceDate : null);
  const sermon = { ...item, preachedOn: date, venue: detail.preached_place, edition: detail.source,
    transcriptionSource: edition.source_url, cleanupLevel: detail.cleanup_level, dates, blocks };
  applyEditorial(sermon);
  return sermon;
}

await mkdir(texts, { recursive: true });
const catalogUrl = new URL('catalog.json', root);
let catalog;
if (resume) {
  try { catalog = JSON.parse(await readFile(catalogUrl, 'utf8')); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
if (!catalog) {
  const items = [];
  for (let page = 1; ; page++) {
    const batch = await get(`${api}sermons?preacher=spurgeon&per_page=${pageSize}&page=${page}`);
    if (!Array.isArray(batch?.items)) throw new Error(`Invalid catalog page ${page}`);
    items.push(...batch.items.map(metadata));
    if (page % 5 === 0) console.log(`Catalog page ${page}, ${items.length} entries`);
    if (items.length >= batch.total) break;
    if (!batch.items.length) throw new Error(`Catalog ended before reported total of ${batch.total}`);
  }
  if (new Set(items.map(x => x.id)).size !== items.length) throw new Error('Duplicate catalog IDs');
  items.sort((a, b) => (a.volume ?? 99) - (b.volume ?? 99) || (a.number ?? Infinity) - (b.number ?? Infinity) || a.title.localeCompare(b.title));
  catalog = reconcile({ source: 'https://thesermonarchive.org/data/', importedAt: new Date().toISOString(), items });
  await save(catalogUrl, catalog);
}
console.log(`Catalog ready. ${catalog.items.length} entries across ${new Set(catalog.items.map(i => i.volume).filter(Boolean)).size} volumes.`);
if (catalogOnly) process.exit(0);
if (alternateOnly) {
  await importAlternate(reconcile(catalog));
  process.exit(0);
}

const priority = ['the-immutability-of-god', 'preach-the-gospel', 'compel-them-to-come-in', 'the-first-sermon-in-the-tabernacle', 'cheering-congratulation'];
const requested = process.argv.filter(arg => arg.startsWith('--only=')).map(arg => arg.slice(7));
const entries = catalog.items.filter(item => !item.archiveMissing && !item.linkOnly && (!requested.length || requested.includes(item.id)))
  .sort((a, b) => Number(priority.includes(b.id)) - Number(priority.includes(a.id)));
if (!entries.length) throw new Error('No matching archive entries');
const failures = [];
let processed = 0;
let downloaded = 0;
let cursor = 0;

async function worker() {
  while (!stop && cursor < entries.length) {
    const item = entries[cursor++];
    const file = new URL(`${item.id}.json`, texts);
    try {
      if (await stat(file).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))) continue;
      const detail = await get(`${api}sermons/spurgeon/${item.id}`);
      await save(file, transcript(item, detail));
      downloaded++;
    } catch (error) {
      failures.push({ id: item.id, error: error.message });
      console.warn(`${item.id}: ${error.message}`);
    } finally {
      processed++;
      if (processed % 50 === 0) console.log(`Processed ${processed}/${entries.length}; ${downloaded} downloaded; ${failures.length} failed`);
    }
  }
}

await Promise.all([worker(), worker(), worker()]);
if (!requested.length) await save(new URL('import-report.json', root), { processed, downloaded, failures, interrupted: stop });
console.log(`Finished. ${downloaded} downloaded; ${failures.length} failed; ${processed}/${entries.length} processed.`);
if (failures.length || stop) process.exitCode = 1;
