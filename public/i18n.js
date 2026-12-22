// Language of the interface and of the sermon texts.
//
// Views are written in English. When another language is chosen, visible text and labels are looked up
// in that language's dictionary as they reach the page. The dictionary is translated from
// i18n/source.json by the same volunteers' GPUs as the sermons, so a string that is missing there, or
// not translated yet, simply stays English. Numbers become placeholders: "12 sermons" is "{a} sermons".
import * as S from './store.js';
import { BOOKS, locale } from './data.js';

const english = { code: 'eng', tag: 'en', name: 'English', english: 'English', dir: 'ltr' };
const saved = key => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };
export let language = { ...english, ...saved('spurgeon-language') };
export const isEnglish = () => language.code === 'eng';
export let titles = {};
let words = null;

const normal = text => text.replace(/\s+/g, ' ').trim();
const books = new Set(BOOKS);

function lookup(text) {
  if (words[text]) return words[text];
  const values = [];
  const template = text.replace(/“[^”]*”|\d+(?:[.,:]\d+)*/g, value => {
    values.push(value.startsWith('“') ? value.slice(1, -1) : value);
    const hole = `{${String.fromCharCode(96 + values.length)}}`;
    return value.startsWith('“') ? `“${hole}”` : hole;
  });
  if (values.length && words[template]) return words[template].replace(/\{([a-z])\}/g, (hole, letter) => { const value = values[letter.charCodeAt(0) - 97]; return words[value] || (value ?? hole); });
  const reference = /^((?:[123] )?[A-Z][A-Za-z ]*?) (\d[\d:,;–\- ]*)$/.exec(text);
  const book = reference && (reference[1] === 'Psalm' ? 'Psalms' : reference[1]);
  if (reference && books.has(book) && words[book]) return `${words[book]} ${reference[2]}`;
  return null;
}

// Translates one phrase, or phrases joined with a middle dot.
export function t(text) {
  if (!words || !text || !/[A-Za-z]/.test(text)) return text;
  const whole = lookup(normal(text));
  if (whole) return text.replace(/^(\s*)[\s\S]*?(\s*)$/, (_, before, after) => before + whole + after);
  if (!text.includes('·')) return text;
  return text.split('·').map(part => { const found = lookup(normal(part)); return found ? part.replace(/^(\s*)[\s\S]*?(\s*)$/, (_, a, b) => a + found + b) : part; }).join('·');
}

const attributes = ['aria-label', 'placeholder', 'title'];
const skipped = 'script, style, textarea, code, #prose, #np-live-text, [data-verbatim]';
const written = new WeakMap();
function translateText(node) {
  if (written.get(node) === node.data || !node.parentElement || node.parentElement.closest(skipped)) return;
  const next = t(node.data);
  written.set(node, next);
  if (next !== node.data) node.data = next;
}
function translateElement(root) {
  if (root.closest?.(skipped)) return;
  for (const el of [root, ...root.querySelectorAll('[aria-label], [placeholder], [title]')]) {
    for (const name of attributes) {
      const value = el.getAttribute?.(name);
      const next = value && t(value);
      if (next && next !== value) el.setAttribute(name, next);
    }
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) translateText(walker.currentNode);
}

const observer = new MutationObserver(records => {
  for (const { type, target, addedNodes } of records) {
    if (type === 'characterData') translateText(target);
    else if (type === 'attributes') translateElement(target);
    else for (const node of addedNodes) node.nodeType === 3 ? translateText(node) : node.nodeType === 1 && translateElement(node);
  }
});

function useWords(strings) {
  words = strings;
  locale.tag = language.tag;
  document.documentElement.lang = language.tag;
  document.documentElement.dir = language.dir;
  translateElement(document.documentElement);
  observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributeFilter: attributes });
}

const listKey = 'spurgeon-languages';
let list = null;
export async function languageList() {
  if (!list) {
    list = await S.content('/api/translation/languages').then(reply => {
      localStorage.setItem(listKey, JSON.stringify(reply));
      return reply;
    }).catch(() => null);
  }
  return list || saved(listKey) || { total: 0, languages: [english] };
}

export function chooseLanguage(choice) {
  const { code, tag, name, english: englishName, dir } = choice;
  localStorage.setItem('spurgeon-language', JSON.stringify({ code, tag, name, english: englishName, dir }));
  location.reload();
}

// Loads the stored copy first, so the page never waits for the network, and refreshes it afterwards.
async function load(key, path, use) {
  const stored = await S.download(key).then(record => record?.text).catch(() => null);
  const fresh = S.content(path).then(value => { S.saveDownload(key, { text: value }).catch(() => {}); return value; });
  if (stored) { use(stored); fresh.then(value => use(value, true)).catch(() => {}); return; }
  await fresh.then(use).catch(() => {});
}

// The list of translated sermons decides whether a page is shown in the reader's language, and sermons are
// published at any time. Resolves to whether the list changed.
let titlesChecked = 0;
export async function refreshTitles(now = false) {
  if (isEnglish() || (!now && Date.now() - titlesChecked < 30000)) return false;
  titlesChecked = Date.now();
  const reply = await S.content(`/api/translation/titles/${language.code}?at=${titlesChecked}`).catch(() => null);
  if (!reply?.titles) return false;
  const changed = JSON.stringify(reply.titles) !== JSON.stringify(titles);
  titles = reply.titles;
  if (changed) S.saveDownload(`spurgeon-titles-${language.code}`, { text: reply }).catch(() => {});
  return changed;
}

export async function startLanguage(onTitles) {
  if (!localStorage.getItem('spurgeon-language')) {
    // First visit: follow the browser if the interface exists in its language.
    const wanted = (navigator.languages || [navigator.language]).map(tag => tag.toLowerCase().split('-')[0]);
    if (wanted[0] !== 'en') {
      const { languages } = await languageList();
      const match = languages.find(entry => entry.interface && entry.tag.toLowerCase().split('-')[0] === wanted[0]);
      if (match) language = match;
      localStorage.setItem('spurgeon-language', JSON.stringify(language));
    }
  }
  if (isEnglish()) return;
  const key = `spurgeon-titles-${language.code}`;
  const stored = await S.download(key).then(record => record?.text?.titles).catch(() => null);
  if (stored) titles = stored;
  const fresh = refreshTitles(true);
  if (stored) fresh.then(changed => { if (changed) onTitles(); });
  await Promise.all([
    stored ? null : fresh,
    load(`spurgeon-interface-${language.code}`, `/library/texts/${language.code}/site-interface.json`, edition => { if (edition?.strings) useWords(edition.strings); }),
  ]);
}
