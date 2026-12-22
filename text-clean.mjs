// Produces the clean English edition of a sermon from its imported transcript.
//
// The imported files in public/library/sermons are never modified: each recording's manifest is tied
// to the exact bytes of its transcript, and paragraph ids are the timing anchors. Cleaning is a pure
// function over that file, so the website, the translators and the S3 publisher all see the same text.
// Blocks keep their ids. Blocks that hold only page furniture or advertising are left out.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const repairs = JSON.parse(readFileSync(new URL('./text-repairs.json', import.meta.url), 'utf8'));
const hyphens = Object.fromEntries(Object.entries(repairs.hyphens).map(([kind, list]) => [kind, new Set(list)]));
// Words the scan ran together ("andput"), reviewed by hand because many rare compounds are real words.
const fused = new Map(repairs.fused.map(pair => [pair.replace(' ', ''), pair.indexOf(' ')]));

const books = 'Genesis|Gen|Exodus|Exod|Ex|Leviticus|Lev|Numbers|Num|Deuteronomy|Deut|Joshua|Josh|Judges|Judg|Ruth|Samuel|Sam|Kings|Chronicles|Chron|Ezra|Nehemiah|Neh|Esther|Job|Psalms?|Ps|Proverbs|Prov|Ecclesiastes|Eccles|Eccl|Canticles|Cant|Isaiah|Isa|Jeremiah|Jer|Lamentations|Lam|Ezekiel|Ezek|Daniel|Dan|Hosea|Hos|Joel|Amos|Obadiah|Jonah|Micah|Mic|Nahum|Habakkuk|Hab|Zephaniah|Zeph|Haggai|Zechariah|Zech|Malachi|Mal|Matthew|Matt|Mark|Luke|John|Acts|Romans|Rom|Corinthians|Cor|Galatians|Gal|Ephesians|Eph|Philippians|Phil|Colossians|Col|Thessalonians|Thess|Timothy|Tim|Titus|Philemon|Hebrews|Heb|James|Jas|Peter|Pet|Jude|Revelation|Rev';
const romanReference = new RegExp(`\\b(${books})(\\.?) ([ivxlc]+)[.,:]? ?(?=\\d)`, 'g');
const joinedReference = new RegExp(`\\b(${books})(?=\\d+(?::\\d|\\.?$|\\.))`, 'gi');

// Passages the source catalog or the printed page got wrong, each checked against the King James text:
// "from" is the catalog's reference, "to" the right one, and "printed" what to change in the sermon's opening.
export const passages = new Map(Object.entries(repairs.passages));
export function correctPassage(item) {
  const fix = passages.get(item.id);
  if (!fix || (item.scripture ?? null) !== fix.from) return item;
  // A few subtitles are only the same reference again.
  const subtitle = item.subtitle && /^(?:[123] )?[A-Z][a-z. A-Z]* [ivxlc]+\. \d+\.?$/.test(item.subtitle) ? null : item.subtitle;
  return { ...item, subtitle, scripture: fix.to };
}
export const correctCatalog = catalog => ({ ...catalog, items: catalog.items.map(correctPassage) });
const exactly = reference => new RegExp(`${reference.replace(/[.]/g, '\\.')}(?!\\d)`);

export function romanToNumber(roman) {
  const values = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  const upper = roman.toUpperCase();
  if (!/^(?=[MDCLXVI])M*(CM|CD|D?C{0,3})(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})$/.test(upper)) return null;
  let total = 0;
  for (let i = 0; i < upper.length; i++) {
    const value = values[upper[i]];
    total += value < (values[upper[i + 1]] || 0) ? -value : value;
  }
  return total;
}

function curlyQuotes(text) {
  return text
    .replace(/[‘`]{2}/g, '“').replace(/’{2}/g, '”').replace(/«\s*/g, '“').replace(/\s*»/g, '”')
    .replace(/(^|[\s([{—–“‘-])"(?=\S)/g, '$1“').replace(/"/g, '”')
    .replace(/(^|[\s([{—–“])'(?=(?:tis|twas|twere|twill|tween|neath|gainst|em)\b)/gi, '$1’')
    .replace(/(^|[\s([{—–“])'(?=\S)/g, '$1‘').replace(/'/g, '’');
}

const plain = value => value.toLowerCase().replace(/[^a-z0-9]+/g, '');

export function cleanText(text, { title = '' } = {}) {
  let out = text
    // Bytes from a Windows-1252 source that were read as control characters: mostly lost em dashes.
    .replace(/\u0097/g, '—').replace(/\u0096/g, '–').replace(/[\u0091\u0092]/g, '’').replace(/\u0093/g, '“').replace(/\u0094/g, '”')
    .replace(/\u0085/g, '…').replace(/\ufffd{2,3}/g, '—').replace(/\ufffd/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028\u2029\ufeff]/g, '')
    .replace(/[\t\n\u00a0]+/g, ' ')
    .replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&[lg]t;/g, '')
    .replace(/↩\d*/g, '');
  // Page furniture and advertising from the transcriber's PDF edition.
  out = out
    .replace(/[\s,]*(?:—\s*)?Read\s*\/\s*download the entire sermons?,? *free of charge,? *at (?:http:\/\/)?www\.spurgeongems\.org\s*\.?\s*[\]jQ]?/gi, ']')
    .replace(/\s*(?:Vo)?lume \d+ (?:[A-Z][^.]{0,60} )?www\.spurgeongems\.org\s*\d*/g, ' ')
    .replace(/\s*(?:http:\/\/)?www\.spurgeongems\.org\s*\.?/g, '')
    .replace(/(?:^|\s)\d+ ([A-Z][^.!?]{2,120}?) Sermon #\d+(?=\s|$)/g, (match, heading) => title && plain(heading) === plain(title) ? ' ' : match);
  // Scanning errors.
  out = out
    .replace(/([a-z])1(?=[a-z—])/g, '$1l').replace(/\b0(?=(?:h|ur|ne|phir|thers?|nly|nce|f|n|r)\b)/g, 'O')
    .replace(/([A-Za-z]+)- (?=([a-z]+))/g, (match, before, after) => {
      const key = `${before}- ${after}`.toLowerCase();
      return hyphens.join.has(key) ? before : hyphens.hyphen.has(key) ? `${before}-` : hyphens.dash.has(key) ? `${before}—` : match;
    })
    .replace(/_+\.?(?=[”"’']|$)/g, '—').replace(/_+(?=[A-Za-z])/g, '— ').replace(/_+/g, '—')
    .replace(/\b(IandMy)\b/g, 'I and My')
    .replace(/\bO(?=(?:LORD|GOD|God|Lamb|LAMB|Love|love|house|people|Israel|Zion|Savior|Sinner)\b)/g, 'O ')
    .replace(/[A-Za-z]{5,}/g, word => { const at = fused.get(word.toLowerCase()); return at ? `${word.slice(0, at)} ${word.slice(at)}` : word; });
  // Spacing around punctuation.
  out = out
    .replace(/([A-Za-z\d”’)]) +([,;:!?])(?=[\s”’"')]|$)/g, '$1$2')
    .replace(/([a-z]{2,}[.;!?])(?=[A-Z][a-z]|[A-Z] [a-z])/g, '$1 ')
    .replace(/([a-z]{2,},)(?=[A-Za-z])/g, '$1 ');
  // "Isaiah xlix. 15" → "Isaiah 49:15", and "PSALM145" → "PSALM 145".
  out = out
    .replace(romanReference, (match, book, dot, roman) => { const chapter = romanToNumber(roman); return chapter ? `${book}${dot} ${chapter}:` : match; })
    .replace(joinedReference, '$1 ');
  return curlyQuotes(out).replace(/“ +(?=\S)/g, '“').replace(/”{2,}/g, '”').replace(/“{2,}/g, '“').replace(/ {2,}/g, ' ').replace(/\[\]/g, '').trim();
}

export const cleanTitle = title => curlyQuotes(String(title || '').replace(/(\w)['’]S\b/g, '$1’s')).trim();

const frontMatter = /^(?:\[?\(?\s*no\.?s?[\s\d,&–-]+\)?\]?\.?$|a sermon$|(?:a (?:short )?(?:sermon|address|lecture|discourse)|a sermon,?)\b.{0,40}\b(?:delivered|intended|published|preached)\b|(?:delivered|intended|published|preached) (?:on|by|for|at|in)\b|(?:delivered )?by (?:the )?(?:rev\.? )?c\. ?h\. ?spurgeon|(?:the )?(?:rev\.? )?c\. ?h\. ?spurgeon\b.{0,3}$|at (?:the )?(?:metropolitan tabernacle|new park street|music hall|exeter hall|surrey|royal surrey|crystal palace|agricultural hall)\b)/i;
const backMatter = /^(?:hymns? from\b|portions? of scripture\b|letter from mr|the portions? of scripture)/i;
const exposition = /^exposition\b.{0,60}\b(?:spurgeon|by|of)\b/i;
const furniture = /^(?:[^\p{L}\p{N}]*|<?hr|(?:—\s*)?adapted from the c\. ?hi?\. ?spurgeon collection.*|pray the holy spirit will use this sermon.*|.{0,3}www\.spurgeongems\.org.{0,3}|end of volume.*)$/iu;

// Printed sermons open paragraphs in small capitals: "AS the fleece", "MARTIN LUTHER, the great".
// Later words become lowercase unless they are names or the sermon mostly capitalizes them mid-sentence.
const names = new Set(('God Christ Jesus Lord Jehovah Saviour Savior Scripture Scriptures Sabbath Christian Christians Christianity Gospel Psalm Psalmist Jewish Jews '
  + 'Israel Israelites Pharisees Mosaic Samaria Baptist Adam Moses David Solomon Isaiah Elihu Zacharias Annas Peter Paul John James Thomas Mary Magdalene '
  + 'Martin Luther Olney Low Benjamin Keach Gill Saturday Sunday Tuesday').toLowerCase().split(' '));
function openingCapitals(text, usage) {
  return text.replace(/^([“‘]?)([A-Z]+(?: [A-Z]+){0,4})(?=,? [a-z])/, (match, quote, run) => {
    const words = run.split(' ');
    if (!/[A-Z]{2}/.test(run) || /^I AM\b/.test(run) || run === 'LORD' || (words[0] !== 'I' && romanToNumber(words[0]))) return match;
    return quote + words.map((word, index) => {
      const lower = word.toLowerCase();
      if (index && word !== 'I' && word !== 'O' && !names.has(lower) && (usage.get(lower) || 0) >= 0) return lower;
      return word[0] + lower.slice(1);
    }).join(' ');
  });
}
// A word's score rises with each lowercase use and falls with each capitalized use inside a sentence.
function wordUsage(blocks) {
  const usage = new Map();
  for (const { text } of blocks) for (const [word] of String(text ?? '').matchAll(/(?<=[a-z,;] )[A-Z][a-z]+\b|\b[a-z]+\b/g)) {
    const lower = word.toLowerCase();
    usage.set(lower, (usage.get(lower) || 0) + (word === lower ? 1 : -1));
  }
  return usage;
}

// role: 'front' (number, date, place), 'text' (the Scripture text), 'section' (a numbered division),
// 'exposition' (heading of the printed Bible exposition), 'back' (hymns and readings) or 'body'.
export function cleanSermon(source, { corrected = true } = {}) {
  const sermon = corrected ? correctPassage(source) : source;
  const title = cleanTitle(sermon.title);
  const blocks = [];
  const own = repairs.sermons[sermon.id] || [];
  let opening = true;
  const usage = wordUsage(sermon.blocks);
  for (const block of sermon.blocks) {
    let source = String(block.text ?? '');
    for (const [before, after] of own) source = source.split(before).join(after);
    if (furniture.test(source.trim())) continue;
    const text = openingCapitals(cleanText(source, { title: sermon.title }), usage);
    if (!text || furniture.test(text)) continue;
    const entry = { id: block.id, type: block.type, role: 'body', text };
    const section = /^([IVX]{1,5})\.\s/.exec(text);
    if (opening && blocks.length < 9 && text.length < 260 && frontMatter.test(text)) entry.role = 'front';
    else if (opening && text.length < 900 && /^[“‘[(]/.test(text) && /\d+:\s?\d+/.test(text.slice(-60))) entry.role = 'text';
    else {
      if (text.length > 160) opening = false;
      if (section && romanToNumber(section[1])) { entry.role = 'section'; entry.number = romanToNumber(section[1]); }
      else if (text.length < 140 && exposition.test(text)) entry.role = 'exposition';
      else if (text.length < 400 && backMatter.test(text)) entry.role = 'back';
    }
    blocks.push(entry);
  }
  if (corrected) for (const [before, after] of passages.get(sermon.id)?.printed || []) {
    const block = blocks.slice(0, 12).find(({ text }) => exactly(before).test(text));
    if (block) block.text = block.text.replace(exactly(before), after);
  }
  return {
    schemaVersion: 1, id: sermon.id, language: 'eng', title,
    subtitle: sermon.subtitle ? cleanTitle(sermon.subtitle) : null,
    scripture: sermon.scripture || null, blocks,
  };
}

// What a translator receives: the heading fields, then every block, keyed by id.
export function segmentsOf(edition) {
  const segments = [{ id: 'title', role: 'title', text: edition.title }];
  if (edition.subtitle) segments.push({ id: 'subtitle', role: 'title', text: edition.subtitle });
  if (edition.scripture) segments.push({ id: 'scripture', role: 'reference', text: edition.scripture });
  for (const { id, role, text } of edition.blocks) segments.push({ id, role, text });
  return segments;
}

// Identifies the exact English a translation was made from.
export const segmentsHash = segments => createHash('sha256').update(JSON.stringify(segments.map(({ id, text }) => [id, text]))).digest('hex');
