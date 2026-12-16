import { readFile, rename, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const recovered = new Map([
  [67, 2], [353, 7], [383, 7], [384, 7], [414, 7], [423, 7], [424, 7],
  [425, 7], [426, 7], [454, 8], [469, 8], [470, 8], [631, 11]
]);

const aliases = new Map([[7, [8]], [39, [40]], [41, [42]], [141, [142]], [154, [155]], [268, [269, 270]], [297, [298]]]);
const proceedings = new Set([268, 371, 372, 376, 377, 380, 385]);
const guest = new Set([370, 378, 381]);
const issueLabels = new Map([
  ['the-first-sermon-in-the-tabernacle', '369A'],
  ['this-year-also', '1451A'], ['the-covenant-pleaded', '1451B'],
  ['the-sick-man-left-behind', '1452A'], ['the-rider-on-the-white-horse-and-the-armies-with-him', '1452B'],
  ['the-empty-seat', '1454A'], ['the-poor-mans-prayer', '1454B'],
  ['the-numbered-people', '1457A'], ['seekers-directed-and-encouraged', '1457B'],
  ['satans-punctuality-power-and-purpose', '1459A'], ['the-dual-nature-and-the-duel-within', '1459B'],
  ['the-seven-sneezes', '1461A'], ['eyes-opened-1461', '1461B'],
  ['the-gazelles-and-the-deer', '1463A'], ['the-rising-sun', '1463B'],
  ['the-son-glorified-by-the-father-and-the-father-glorified-by-the-son', '1465A'], ['the-royal-prerogative', '1465B'],
  ['the-oil-and-the-vessels', '1467A'], ['two-sorts-of-hearers', '1467B'],
  ['the-bride-and-her-ornamentsthe-sin-of-forgetting-god', '1634A'], ['loved-and-loving', '1634B']
]);
const related = [
  { numbers: [331, 332], status: 'Proceedings', source: 'https://archive.spurgeon.org/index/c06.php' },
  { numbers: [386, 387, 388], status: 'Guest contributions', source: 'https://archive.spurgeon.org/index/c07.php' },
  { numbers: [389, 390], status: 'Nonconformity meeting', source: 'https://archive.spurgeon.org/index/c07.php' },
  { numbers: ['364A'], status: 'Opening proceedings', source: 'https://www.spurgeongems.org/sermon/chs364A.pdf' },
  { numbers: ['388A', '388B'], status: 'Guest contributions', source: 'https://archive.spurgeon.org/index/c07.php' }
];

const pending = [
  { id: 'john-and-herod', number: 1548, volume: 26, title: 'John and Herod', scripture: 'Mark 6:20', source: 'https://www.spurgeon.org/sermons/john-and-herod/' },
  { id: 'the-fashion-of-this-world', number: 3032, volume: 53, title: 'The Fashion of This World', scripture: '1 Corinthians 7:31', sourceDate: '1869-08-12', source: 'https://spurgeon.ai/volumes/vol_53/013-the-fashion-of-this-world.html' }
];

function assignVolume(item, volume) {
  item.volume = volume;
  item.publicationYear = 1854 + volume;
  const series = volume <= 6 ? 'The New Park Street Pulpit' : 'The Metropolitan Tabernacle Pulpit';
  item.collection = `${series}, Volume ${volume} (${item.publicationYear})`;
}

export function reconcile(catalog) {
  for (const item of catalog.items) {
    if (item.collection?.startsWith('Recovered Sermons') && recovered.has(item.number)) {
      item.sourceCollection = item.collection;
      item.review = 'Recovered transcription requires comparison against the printed edition';
      assignVolume(item, recovered.get(item.number));
    }
    if (item.id === 'divine-gentleness-acknowledged') item.number = 683;
    if (issueLabels.has(item.id)) item.issueLabel = issueLabels.get(item.id);
    if (item.volume && aliases.has(item.number)) item.issueAliases = aliases.get(item.number);
    if (item.volume && proceedings.has(item.number)) item.kind = 'proceedings';
    if (item.volume === 7 && guest.has(item.number)) item.kind = 'guest contribution';
    if (item.volume === 2 && item.number === 67) item.kind = 'exposition';
  }
  const present = new Set(catalog.items.map(item => item.id));
  for (const entry of pending) {
    if (present.has(entry.id)) {
      const existing = catalog.items.find(item => item.id === entry.id);
      if (existing.linkOnly) Object.assign(existing, entry, { archiveMissing: true });
      continue;
    }
    if (catalog.items.some(item => item.volume === entry.volume && item.number === entry.number)) continue;
    const item = { ...entry, kind: 'sermon', archiveMissing: true, review: 'Original edition transcription pending', linkOnly: true };
    assignVolume(item, item.volume);
    catalog.items.push(item);
  }
  catalog.items.sort((a, b) => (a.volume ?? 99) - (b.volume ?? 99) || (a.number ?? Infinity) - (b.number ?? Infinity) || (a.issueLabel || '').localeCompare(b.issueLabel || '') || a.title.localeCompare(b.title));
  catalog.audit = { related, baseline: 'Numbered-issue check. Letter suffixes and original edition contents need further review.' };
  return catalog;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = new URL('../public/library/catalog.json', import.meta.url);
  const temporary = new URL('../public/library/catalog.audit.tmp', import.meta.url);
  const catalog = reconcile(JSON.parse(await readFile(file, 'utf8')));
  await writeFile(temporary, JSON.stringify(catalog));
  await rename(temporary, file);
  const indexed = new Set(catalog.items.filter(item => item.volume).flatMap(item => [item.number, ...(item.issueAliases || [])]));
  const relatedNumbers = new Set(catalog.audit.related.flatMap(group => group.numbers));
  console.log({ entries: catalog.items.length, referencesOnly: catalog.items.filter(item => item.linkOnly).length,
    unclassifiedIntegers: Array.from({ length: 3563 }, (_, index) => index + 1).filter(number => !indexed.has(number) && !relatedNumbers.has(number)) });
}
