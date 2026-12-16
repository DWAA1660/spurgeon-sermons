import { readFile, rename, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const months = 'January February March April May June July August September October November December'.split(' ');
const monthNames = months.join('|');
const dates = new RegExp(`\\b(?:(${monthNames})\\s+(\\d{1,2})(?:st|nd|rd|th)?[,]?\\s+(\\d{4})|(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${monthNames})[,]?\\s+(\\d{4}))\\b`, 'gi');
const markers = /\b(delivered|preached|published)\b/gi;

export function printedDates(header) {
  const result = {};
  const events = [...header.matchAll(markers)];
  for (const match of header.matchAll(dates)) {
    const event = events.findLast(item => item.index < match.index);
    if (!event || match.index - event.index > 320) continue;
    const [, monthFirst, daySecond, yearFirst, dayFirst, monthSecond, yearSecond] = match;
    const year = Number(yearFirst || yearSecond);
    const month = months.findIndex(name => name.toLowerCase() === (monthFirst || monthSecond).toLowerCase());
    const day = Number(dayFirst || daySecond);
    if (year < 1850 || year > 1917 || month < 0) continue;
    const date = new Date(Date.UTC(year, month, day));
    if (date.getUTCDate() !== day) continue;
    const key = event[0].toLowerCase() === 'published' ? 'publishedOn' : 'preachedOn';
    if (key === 'preachedOn' && year >= 1892) continue;
    result[key] ??= date.toISOString().slice(0, 10);
  }
  return result;
}

function identify(item, text) {
  const headerLine = /^(?:\(?no\.\s*\d+|a sermon(?:\s|$)|delivered\b|preached\b|published\b|at (?:the )?(?:new park street|metropolitan tabernacle|surrey)|by (?:the )?(?:rev(?:erend)?\.?\s+)?c\s*\.\s*h\s*\.\s*spurgeon)/i;
  const header = [];
  for (const block of text.blocks.slice(0, 7)) {
    if (block.text.length > 220 || !headerLine.test(block.text)) break;
    header.push(block.text);
  }
  const lead = header.join(' ');
  const proof = { ...printedDates(lead), ...text.dates };
  const reported = /^18\d{2}-\d{2}-\d{2}$/.test(item.sourceDate ?? '') && item.sourceDate < '1892' ? item.sourceDate : null;
  const date = proof.preachedOn || (reported !== proof.publishedOn ? reported : null);
  return { preachedOn: date, dateEvidence: proof.preachedOn ? 'printed heading' : date ? 'source catalog' : 'unknown',
    ...(proof.publishedOn ? { publishedOn: proof.publishedOn } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const library = new URL('../public/library/', import.meta.url);
  const file = new URL('catalog.json', library);
  const temporary = new URL('catalog.chronology.tmp', library);
  const catalog = JSON.parse(await readFile(file, 'utf8'));
  for (let offset = 0; offset < catalog.items.length; offset += 24) {
    await Promise.all(catalog.items.slice(offset, offset + 24).map(async item => {
      if (!/^[a-z0-9-]+$/.test(item.id)) throw new Error(`Invalid sermon ID ${item.id}`);
      const local = new URL(`sermons/${item.id}.json`, library);
      const document = await readFile(local, 'utf8').catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
      if (document) Object.assign(item, identify(item, JSON.parse(document)));
    }));
  }
  await writeFile(temporary, JSON.stringify(catalog));
  await rename(temporary, file);
  console.log({ datedSermons: catalog.items.filter(item => item.preachedOn).length,
    printedHeadingDates: catalog.items.filter(item => item.dateEvidence === 'printed heading').length,
    identifiedPublicationDates: catalog.items.filter(item => item.publishedOn).length });
}
