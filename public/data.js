// Catalog helpers: formatting, Scripture books, preaching years and cover art.

export const BOOKS = ['Genesis', 'Exodus', 'Leviticus', 'Numbers', 'Deuteronomy', 'Joshua', 'Judges', 'Ruth', '1 Samuel', '2 Samuel', '1 Kings', '2 Kings', '1 Chronicles', '2 Chronicles', 'Ezra', 'Nehemiah', 'Esther', 'Job', 'Psalms', 'Proverbs', 'Ecclesiastes', 'Song of Solomon', 'Isaiah', 'Jeremiah', 'Lamentations', 'Ezekiel', 'Daniel', 'Hosea', 'Joel', 'Amos', 'Obadiah', 'Jonah', 'Micah', 'Nahum', 'Habakkuk', 'Zephaniah', 'Haggai', 'Zechariah', 'Malachi',
  'Matthew', 'Mark', 'Luke', 'John', 'Acts', 'Romans', '1 Corinthians', '2 Corinthians', 'Galatians', 'Ephesians', 'Philippians', 'Colossians', '1 Thessalonians', '2 Thessalonians', '1 Timothy', '2 Timothy', 'Titus', 'Philemon', 'Hebrews', 'James', '1 Peter', '2 Peter', '1 John', '2 John', '3 John', 'Jude', 'Revelation'];
const OT = 39;
const bookIndex = new Map(BOOKS.map((name, index) => [name.toLowerCase(), index]));
bookIndex.set('psalm', bookIndex.get('psalms'));
bookIndex.set('song of songs', bookIndex.get('song of solomon'));
bookIndex.set('canticles', bookIndex.get('song of solomon'));

// Set by i18n.js when the interface is shown in another language.
export const locale = { tag: 'en' };

export const slugBook = name => name.toLowerCase().replace(/\s+/g, '-');
export const bookFromSlug = slug => BOOKS.find(name => slugBook(name) === slug);
export const testament = book => bookIndex.get(book.toLowerCase()) < OT ? 'Old Testament' : 'New Testament';

// "1 John 2:1–3" → { book: '1 John', chapter: 2, verse: 1 }
export function parseScripture(text) {
  if (!text) return null;
  const match = /^\s*((?:[123]\s*)?[A-Za-z](?:[A-Za-z ]*[A-Za-z])?)\.?\s*(\d+)?(?:[:.](\d+))?/.exec(text);
  if (!match) return null;
  const index = bookIndex.get(match[1].trim().toLowerCase());
  if (index === undefined) return null;
  return { book: BOOKS[index], index, chapter: Number(match[2]) || 0, verse: Number(match[3]) || 0 };
}

export const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const dateString = (value, style = 'medium') => value ? new Intl.DateTimeFormat(locale.tag, { dateStyle: style, timeZone: 'UTC' }).format(new Date(value)) : '';
export const volumeName = item => item.volume ? `Volume ${item.volume}` : 'Supplement';
export const issueNumber = item => item.issueLabel || [item.number, ...(item.issueAliases || [])].filter(n => n != null).join('–');
export const preachingDate = item => item.dateEvidence && item.dateEvidence !== 'unknown' ? item.preachedOn : null;
export const preachingYear = item => Number(preachingDate(item)?.slice(0, 4)) || null;
// Titles in the source catalog sometimes capitalize after apostrophes ("The Sinner'S Advocate").
export const cleanTitle = title => String(title || '').replace(/(\w)['’]S\b/g, '$1’s').replace(/'/g, '’');

export function clock(seconds) {
  seconds = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

export function minutes(seconds) {
  const total = Math.max(1, Math.round((seconds || 0) / 60));
  if (total < 60) return `${total} min`;
  return `${Math.floor(total / 60)} hr${total % 60 ? ` ${total % 60} min` : ''}`;
}

export function hoursLabel(seconds) {
  const hours = seconds / 3600;
  if (hours < 1) return `${Math.round(seconds / 60)}m`;
  if (hours < 10) return `${hours.toFixed(1)}h`;
  return `${Math.round(hours).toLocaleString()}h`;
}

export function relativeTime(ms) {
  const diff = Date.now() - ms;
  const day = 86400000;
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return `${Math.round(diff / 60000)} min ago`;
  if (diff < day) return `${Math.round(diff / 3600000)} hr ago`;
  if (diff < 2 * day) return 'yesterday';
  if (diff < 7 * day) return `${Math.round(diff / day)} days ago`;
  return dateString(ms);
}

export const VOLUME_YEARS = item => item.publicationYear;

// A deterministic hue per volume gives every volume its own cover colour.
export function hue(item) {
  const v = item?.volume ?? 64;
  return Math.round((v * 47 + 200) % 360);
}

export function cover(item, size = '') {
  if (!item) return '<div class="cover"></div>';
  const label = item.volume ? `Vol. ${item.volume}` : 'Suppl.';
  const number = item.number != null ? `No. ${escape(issueNumber(item))}` : '';
  return `<div class="cover ${size}" style="--h:${hue(item)}" aria-hidden="true"><span class="cover-vol">${label}</span><span class="cover-mark">S</span><span class="cover-no">${number}</span></div>`;
}

export function volumeCover(volume, years) {
  return `<div class="cover volume-cover" style="--h:${hue({ volume })}" aria-hidden="true"><span class="cover-vol">${volume ? 'Volume' : 'Collection'}</span><span class="cover-big">${volume || '✦'}</span><span class="cover-no">${escape(years || '')}</span></div>`;
}

// Same sermon for everyone on a given day.
export function dailyPick(list, salt = 0) {
  if (!list.length) return null;
  const day = Math.floor((Date.now() - new Date().getTimezoneOffset() * 60000) / 86400000) + salt;
  let x = day * 2654435761 % 4294967296;
  x = (x ^ (x >>> 13)) >>> 0;
  return list[x % list.length];
}
