// Languages the sermons are translated into.
//
// Codes are ISO 639-3, the same ones bible.helloao.org uses, so a sermon and a Bible translation in
// one language can be matched. `tag` is the BCP 47 tag for browsers. Lower waves are translated first.
// The list is limited to languages the translation model (Qwen3) officially supports.
const latin = 'Latin';
const rows = [
  // code, tag, own name, English name, script, wave, familiar Bible whose wording the translation should echo
  ['spa', 'es', 'Español', 'Spanish', latin, 1, 'Reina-Valera 1909'],
  ['por', 'pt', 'Português', 'Portuguese', latin, 1, 'João Ferreira de Almeida'],
  ['fra', 'fr', 'Français', 'French', latin, 1, 'Louis Segond 1910'],
  ['deu', 'de', 'Deutsch', 'German', latin, 1, 'Lutherbibel 1912'],
  ['cmn', 'zh-Hans', '简体中文', 'Chinese (Simplified)', 'Han', 1, '和合本 (Chinese Union Version, 1919), using 神 for God'],
  ['kor', 'ko', '한국어', 'Korean', 'Hangul', 1, '개역한글, using 하나님 for God'],
  ['rus', 'ru', 'Русский', 'Russian', 'Cyrillic', 1, 'Синодальный перевод'],
  ['ind', 'id', 'Bahasa Indonesia', 'Indonesian', latin, 1, 'Terjemahan Lama'],
  ['hin', 'hi', 'हिन्दी', 'Hindi', 'Devanagari', 2, 'Hindi Old Version, using परमेश्वर for God'],
  ['arb', 'ar', 'العربية', 'Arabic', 'Arabic', 2, 'Smith and Van Dyke', 'rtl'],
  ['ita', 'it', 'Italiano', 'Italian', latin, 2, 'Riveduta 1927'],
  ['nld', 'nl', 'Nederlands', 'Dutch', latin, 2, 'Statenvertaling'],
  ['pol', 'pl', 'Polski', 'Polish', latin, 2, 'Biblia Gdańska'],
  ['ron', 'ro', 'Română', 'Romanian', latin, 2, 'Cornilescu 1924'],
  ['ukr', 'uk', 'Українська', 'Ukrainian', 'Cyrillic', 2, 'Огієнко'],
  ['vie', 'vi', 'Tiếng Việt', 'Vietnamese', latin, 2, 'Bản Truyền Thống 1934, using Đức Chúa Trời for God'],
  ['jpn', 'ja', '日本語', 'Japanese', 'Japanese', 2, '口語訳 register, using 神 for God'],
  ['tgl', 'tl', 'Tagalog', 'Tagalog', latin, 2, 'Ang Dating Biblia 1905'],
  ['swh', 'sw', 'Kiswahili', 'Swahili', latin, 2, 'Swahili Union Version'],
  ['tur', 'tr', 'Türkçe', 'Turkish', latin, 3, 'Kitabı Mukaddes, using Tanrı for God and Rab for Lord'],
  ['pes', 'fa', 'فارسی', 'Persian', 'Arabic', 3, 'the Old Persian Version (ترجمه قدیم)', 'rtl'],
  ['ben', 'bn', 'বাংলা', 'Bengali', 'Bengali', 3, 'Bengali Old Version, using ঈশ্বর for God'],
  ['tam', 'ta', 'தமிழ்', 'Tamil', 'Tamil', 3, 'Tamil Old Version, using தேவன் for God'],
  ['tel', 'te', 'తెలుగు', 'Telugu', 'Telugu', 3, 'Telugu Old Version, using దేవుడు for God'],
  ['mar', 'mr', 'मराठी', 'Marathi', 'Devanagari', 3, 'Marathi Old Version, using देव for God'],
  ['guj', 'gu', 'ગુજરાતી', 'Gujarati', 'Gujarati', 3, 'Gujarati Old Version'],
  ['pan', 'pa', 'ਪੰਜਾਬੀ', 'Punjabi', 'Gurmukhi', 3, 'Punjabi Old Version, using ਪਰਮੇਸ਼ੁਰ for God'],
  ['mal', 'ml', 'മലയാളം', 'Malayalam', 'Malayalam', 3, 'Sathyavedapusthakam 1910, using ദൈവം for God'],
  ['kan', 'kn', 'ಕನ್ನಡ', 'Kannada', 'Kannada', 3, 'Kannada Old Version, using ದೇವರು for God'],
  ['urd', 'ur', 'اردو', 'Urdu', 'Arabic', 3, 'Urdu Revised Version, using خُدا for God', 'rtl'],
  ['tha', 'th', 'ไทย', 'Thai', 'Thai', 3, 'Thai Bible, using พระเจ้า for God'],
  ['mya', 'my', 'မြန်မာ', 'Burmese', 'Myanmar', 3, 'the Judson Bible, using ဘုရားသခင် for God'],
  ['hun', 'hu', 'Magyar', 'Hungarian', latin, 3, 'Károli'],
  ['ces', 'cs', 'Čeština', 'Czech', latin, 3, 'Bible kralická'],
  ['ell', 'el', 'Ελληνικά', 'Greek', 'Greek', 3, 'Βάμβας, in modern Greek'],
  ['swe', 'sv', 'Svenska', 'Swedish', latin, 3, '1917 års bibel'],
  ['heb', 'he', 'עברית', 'Hebrew', 'Hebrew', 3, 'the Tanakh, and Delitzsch for the New Testament', 'rtl'],
  ['bul', 'bg', 'Български', 'Bulgarian', 'Cyrillic', 3, 'Цариградски / 1940'],
  ['srp', 'sr', 'Српски', 'Serbian', 'Cyrillic', 3, 'Даничић–Караџић'],
  ['hrv', 'hr', 'Hrvatski', 'Croatian', latin, 3, 'Šarić'],
  ['zlm', 'ms', 'Bahasa Melayu', 'Malay', latin, 4, 'Malay Bible'],
  ['ceb', 'ceb', 'Cebuano', 'Cebuano', latin, 4, 'Ang Biblia 1917'],
  ['jav', 'jv', 'Basa Jawa', 'Javanese', latin, 4, 'Javanese Bible'],
  ['nep', 'ne', 'नेपाली', 'Nepali', 'Devanagari', 4, 'Nepali Bible, using परमेश्वर for God'],
  ['sin', 'si', 'සිංහල', 'Sinhala', 'Sinhala', 4, 'Sinhala Old Version'],
  ['khm', 'km', 'ខ្មែរ', 'Khmer', 'Khmer', 4, 'Khmer Old Version 1954, using ព្រះ for God'],
  ['lao', 'lo', 'ລາວ', 'Lao', 'Lao', 4, 'Lao Bible'],
  ['afr', 'af', 'Afrikaans', 'Afrikaans', latin, 4, 'Afrikaans 1933/53'],
  ['hat', 'ht', 'Kreyòl ayisyen', 'Haitian Creole', latin, 4, 'Haitian Creole Bible'],
  ['dan', 'da', 'Dansk', 'Danish', latin, 4, 'Bibelen 1931'],
  ['nob', 'nb', 'Norsk bokmål', 'Norwegian Bokmål', latin, 4, 'Bibelen 1930'],
  ['fin', 'fi', 'Suomi', 'Finnish', latin, 4, 'Raamattu 1933/38'],
  ['slk', 'sk', 'Slovenčina', 'Slovak', latin, 4, 'Roháček'],
  ['slv', 'sl', 'Slovenščina', 'Slovenian', latin, 4, 'Slovenian Bible'],
  ['mkd', 'mk', 'Македонски', 'Macedonian', 'Cyrillic', 4, 'Macedonian Bible'],
  ['bel', 'be', 'Беларуская', 'Belarusian', 'Cyrillic', 4, 'Belarusian Bible'],
  ['lit', 'lt', 'Lietuvių', 'Lithuanian', latin, 4, 'Lithuanian Bible'],
  ['lvs', 'lv', 'Latviešu', 'Latvian', latin, 4, 'Glück / 1965'],
  ['ekk', 'et', 'Eesti', 'Estonian', latin, 4, 'Piibel 1968'],
  ['als', 'sq', 'Shqip', 'Albanian', latin, 4, 'Albanian Bible'],
  ['kat', 'ka', 'ქართული', 'Georgian', 'Georgian', 4, 'Georgian Bible'],
  ['hye', 'hy', 'Հայերեն', 'Armenian', 'Armenian', 4, 'Armenian Bible'],
  ['azj', 'az', 'Azərbaycanca', 'Azerbaijani', latin, 4, 'Azerbaijani Bible'],
  ['uzn', 'uz', 'Oʻzbekcha', 'Uzbek', latin, 4, 'Uzbek Bible'],
  ['kaz', 'kk', 'Қазақша', 'Kazakh', 'Cyrillic', 4, 'Kazakh Bible'],
  ['cat', 'ca', 'Català', 'Catalan', latin, 4, 'Catalan Bible'],
];

export const languages = rows.map(([code, tag, name, english, script, wave, bible, dir = 'ltr']) => ({ code, tag, name, english, script, wave, bible, dir }));
export const languageByCode = new Map(languages.map(language => [language.code, language]));
export const source = { code: 'eng', tag: 'en', name: 'English', english: 'English', script: latin, dir: 'ltr' };

// Romanian editions produced before the source-based proofreading pass need a new translation.
export const romanianRevision = 1;

const scripts = {
  Japanese: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu,
};
export const scriptPattern = script => scripts[script] || new RegExp(`\\p{Script=${script}}`, 'gu');

// Characters per English character, used to notice dropped or runaway text.
const dense = new Set(['Han', 'Japanese', 'Hangul']);
const englishWords = /\b(?:the|and|that|which|with|this|you|are|was|have|his|from)\b/gi;
// Words that no other language here has. One of them, left as in the English, is enough ("eure every Sünde").
const leftWords = /\b(?:every|because|would|could|should|they|which|their|these|those|very)\b/g;
// Some of those are also everyday words elsewhere: German "was" is "what", Romanian "are" is "has".
const ownWords = { deu: 'was', nld: 'was', afr: 'was', ron: 'are', dan: 'have', nob: 'have' };
// The English words left in a translation. A title in capitals inside a sentence may stay as it is.
function copiedWords(language, english, translated) {
  const title = /[a-z]/.test(english);
  return (translated.match(englishWords) || []).filter(word => word.toLowerCase() !== ownWords[language.code] && !(title && word === word.toUpperCase() && english.includes(word)));
}
const count = (text, pattern) => (text.match(pattern) || []).length;
const holes = text => (text.match(/\{[a-z]+\}/g) || []).sort().join();

// How often the English says the same thing in a row ("No heart! No heart! No heart!"), whatever the punctuation.
function refrain(english) {
  const words = english.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return Math.max(1, ...[...words.matchAll(/\b(\w[\w ]{0,60}?)(?: \1){2,}\b/g)].map(([run, unit]) => (run.length + 1) / (unit.length + 1)));
}
// Whether a model got stuck. A refrain may be repeated up to twice as often as in the English, since languages differ in length.
function stuck(english, translated) {
  const repeat = /(.{12,90}?)\1{3,}/gsu;
  const runs = [...translated.matchAll(repeat)].map(([run, unit]) => run.length / unit.length);
  return runs.length > 0 && english.search(repeat) < 0 && Math.max(...runs) > 2 * refrain(english);
}
// Names may stay in Latin letters, so the script check passes over words that the English writes with a capital.
function withoutNames(english, translated) {
  const names = new Set((english.match(/[A-Za-z]+/g) || []).filter(word => /[A-Z]/.test(word)).map(word => word.toLowerCase()));
  return translated.replace(/\b(?:https?:\/\/|www\.)[\w./-]+/gi, '').replace(/[A-Za-z]+/g, word => names.has(word.toLowerCase()) ? '' : word);
}

const letters = {
  Han: ['Han'], Japanese: ['Han', 'Hiragana', 'Katakana'],
};
const everyScript = [...new Set(languages.flatMap(({ script }) => letters[script] || [script]))].filter(script => script !== latin);
const foreign = new Map([...new Set(languages.map(language => language.script))].map(script => {
  const others = everyScript.filter(other => !(letters[script] || [script]).includes(other));
  return [script, new RegExp(`(?=\\p{L})[${others.map(other => `\\p{Script=${other}}`).join('')}]`, 'gu')];
}));
// Whether letters of another alphabet slipped in, as in "vocês这样". Latin letters are looked at separately, because names use them.
function strays(language, english, translated) {
  // Korean explains words with Chinese characters in brackets: 무(無).
  let text = language.script === 'Hangul' ? translated.replace(/[(（[]\p{Script=Han}+[)）\]]/gu, '') : translated;
  // Spurgeon explains words of the Bible, and a translation may show them as they are written.
  if (/\b(?:Greek|Hebrew)\b/.test(english)) text = text.replace(/[\p{Script=Greek}\p{Script=Hebrew}]{2,}/gu, '');
  return (text.match(foreign.get(language.script)) || []).some(letter => !english.includes(letter));
}

// Returns a reason when a translated segment is not acceptable, or null. colab/translator.py makes the
// same checks before submitting, so a rejection here means a broken or altered worker.
export function segmentProblem(language, english, translated) {
  if (typeof translated !== 'string' || !translated.trim()) return 'empty';
  if (/[\u0000-\u0008\u000b-\u001f\u007f\ufffd]|<<|>>|<\/?[a-z][^>]*>|```/i.test(translated)) return 'markup';
  if (holes(english) !== holes(translated)) return 'placeholder';
  if (language.code === 'ron') {
    if (/\b(?:Judaea|Judea)\b/i.test(english) && /(?<!\p{L})jude[țţ]u?(?:lui|l)?(?!\p{L})/iu.test(translated) && !/\b(?:count(?:y|ies)|districts?)\b/i.test(english)) return 'biblical-name';
    if (/\bO Lord\b/i.test(english) && /\bDomnule\b/i.test(translated)) return 'biblical-address';
  }
  if (translated.includes('=') && !english.includes('=')) return 'notes'; // "every = jeder"
  if (strays(language, english, translated)) return 'script';
  const length = english.length;
  const ratio = translated.length / length;
  if (length > 200 ? ratio < (dense.has(language.script) ? 0.15 : 0.45) || ratio > 3 : translated.length > 6 * length + 60) return 'length';
  // A shorter paragraph varies more, but this little is a lost text or the neighbouring line of a hymn.
  if (length > 60 && ratio < (dense.has(language.script) ? 0.12 : 0.4)) return 'length';
  if (stuck(english, translated)) return 'repetition';
  if (length > 60) {
    if (language.script !== latin) {
      const native = count(translated, scriptPattern(language.script));
      // The second condition refuses a line in capitals that was simply copied.
      if (native < count(withoutNames(english, translated), /\p{L}/gu) * 0.6 || native < length * 0.1) return 'script';
    }
    const words = count(translated, /\p{L}+/gu);
    if (language.script === latin && words > 8 && copiedWords(language, english, translated).length / words > 0.12) return 'untranslated';
    if (language.script === latin && (translated.match(leftWords) || []).some(word => new RegExp(`\\b${word}\\b`).test(english))) return 'untranslated';
  }
  return null;
}
