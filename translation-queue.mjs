// Shares out sermon translation between contributors' GPUs and publishes the results.
//
// A job is one sermon in one language. Workers sign in with the same account-linked code as the
// narration workers, lease a few jobs, and return the text keyed by paragraph id. Published editions
// are plain files, library/texts/<language>/<sermon>.json, with the same block ids as the English, so
// notes, reading positions and (later) audio timings carry over.
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanSermon, passages, segmentsHash, segmentsOf } from './text-clean.mjs';
import { languageByCode, languages, romanianRevision, segmentProblem, source } from './languages.mjs';
import { workerFiles } from './worker-files.mjs';

const leaseTime = 20 * 60 * 1000;
const repairPause = 10 * 60 * 1000; // Before a repair that failed is handed out again.
const maxFailures = 3;
const maxLeases = 500; // For one account, on all its computers together.
// Together, workers without an account can hold and submit this much. More waits until an administrator has reviewed it.
const mostRepaired = 12; // Paragraphs.
const maxRevisions = 12;
const maxAnonymous = { leases: 40, review: 1000, failures: 2 };
export const interfaceSlug = 'site-interface';
const slugPattern = /^[a-z0-9-]{1,180}$/;
const fail = (status, message) => Object.assign(new Error(message), { status });
const translationFiles = { 'launcher.py': new URL('./colab/launcher.py', import.meta.url), 'translator.py': new URL('./colab/translator.py', import.meta.url) };
const notebookFile = new URL('./colab/spurgeon-translator.ipynb', import.meta.url);
const checksFile = new URL('./languages.mjs', import.meta.url);
const interfaceFile = new URL('./public/i18n/source.json', import.meta.url);

export function createTranslationQueue({ db, root, data, origin, json, body, grants, files = translationFiles }) {
  const worker = workerFiles('translator.py', files);
  db.exec(`
    CREATE TABLE IF NOT EXISTS translation_job (
      lang TEXT NOT NULL, slug TEXT NOT NULL, state TEXT NOT NULL,
      owner INTEGER REFERENCES account(id) ON DELETE SET NULL,
      grant TEXT, lease TEXT UNIQUE, lease_until INTEGER NOT NULL DEFAULT 0,
      source_hash TEXT, failures INTEGER NOT NULL DEFAULT 0, reason TEXT, model TEXT,
      title TEXT, subtitle TEXT, scripture TEXT, changed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (lang, slug)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS translation_state ON translation_job(state, lang);
    CREATE TABLE IF NOT EXISTS translation_trust (
      account INTEGER PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE
    );
    -- Paragraphs of published translations that the checks refuse now. The sermon stays online while they are done again.
    CREATE TABLE IF NOT EXISTS translation_repair (
      lang TEXT NOT NULL, slug TEXT NOT NULL, ids TEXT NOT NULL,
      grant TEXT, lease TEXT UNIQUE, lease_until INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0, reason TEXT, rejected TEXT, changed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (lang, slug)
    ) WITHOUT ROWID;`);
  if (!db.prepare('PRAGMA table_info(translation_job)').all().some(column => column.name === 'rejected')) db.exec('ALTER TABLE translation_job ADD COLUMN rejected TEXT');
  // The version of the checks that a published translation was last compared with.
  if (!db.prepare('PRAGMA table_info(translation_job)').all().some(column => column.name === 'checked')) db.exec('ALTER TABLE translation_job ADD COLUMN checked TEXT');
  const library = join(root, 'library');
  const texts = join(library, 'texts');
  const staging = join(data, 'translation-staging');
  const file = (base, lang, slug) => join(base, lang, `${slug}.json`);
  const getJob = db.prepare('SELECT * FROM translation_job WHERE lang = ? AND slug = ?');
  const listJobs = db.prepare('SELECT slug, state, lease_until, grant, failures, reason, source_hash FROM translation_job WHERE lang = ?');
  const counts = db.prepare('SELECT lang, state, count(*) AS count FROM translation_job WHERE slug != ? GROUP BY lang, state');
  const reserve = db.prepare(`
    INSERT INTO translation_job (lang, slug, state, owner, grant, lease, lease_until, source_hash, changed)
    VALUES (?, ?, 'leased', ?, ?, ?, ?, ?, ?)
    ON CONFLICT (lang, slug) DO UPDATE SET state = 'leased', owner = excluded.owner, grant = excluded.grant,
      lease = excluded.lease, lease_until = excluded.lease_until, source_hash = excluded.source_hash, changed = excluded.changed`);
  const active = "SELECT count(*) AS count FROM translation_job WHERE state = 'leased' AND lease_until > ?";
  const activeByGrant = db.prepare(`${active} AND grant = ?`);
  const activeByAccount = db.prepare(`${active} AND owner = ? AND grant IN (SELECT digest FROM narration_grant UNION ALL SELECT digest FROM background_grant)`);
  const activeLeases = (grant, now) => (grant.anonymous ? activeByGrant.get(now, grant.digest) : activeByAccount.get(now, grant.account)).count;
  const closedJobs = db.prepare(`SELECT lang, count(*) AS count FROM translation_job
    WHERE (state IN ('published', 'review') OR failures >= ? OR (state = 'leased' AND lease_until > ?)) AND slug != ? GROUP BY lang`);
  const liveGrants = db.prepare('SELECT digest FROM narration_grant WHERE expires > :now UNION ALL SELECT digest FROM background_grant WHERE expires > :now');
  const isTrusted = db.prepare('SELECT 1 FROM translation_trust WHERE account = ?');
  const revisions = new Map();
  const anonymousJobs = db.prepare("SELECT coalesce(sum(state = 'leased' AND lease_until > ?), 0) AS leases, coalesce(sum(state = 'review'), 0) AS review FROM translation_job WHERE grant LIKE 'anon:%'");
  // Sermons that anonymous workers failed at. They are left to the others, and not set aside for everyone.
  const anonymousFailures = new Map();
  // The site's own worker (gemma.mjs) is one without an account too, but has its own line for review.
  const own = new Set();
  const ownPrefix = 'anon:gemma:';
  const ownModel = 'google/gemma-4-26b-a4b-it';
  // Its first sermons came before it had a line.
  if (!db.prepare('SELECT 1 FROM translation_job WHERE grant LIKE ? LIMIT 1').get(`${ownPrefix}%`)) {
    db.prepare("UPDATE translation_job SET grant = ? || substr(grant, 6) WHERE grant LIKE 'anon:%' AND model = ?").run(ownPrefix, ownModel);
  }
  // Contributors that are not accounts, by the number the Translations page knows them by.
  const groups = new Map([
    [0, { email: 'Computers without an account', where: `grant LIKE 'anon:%' AND grant NOT LIKE '${ownPrefix}%'` }],
    [-1, { email: 'Gemma on this site', where: `grant LIKE '${ownPrefix}%'` }],
  ]);
  // The jobs of one contributor.
  const from = account => groups.has(account) ? { where: groups.get(account).where, values: [] } : { where: 'owner = ?', values: [account] };
  function authorize(request) {
    const grant = grants.authorize(request, true);
    return own.has(grant.digest) ? { ...grant, digest: grant.digest.replace('anon:', ownPrefix) } : grant;
  }

  let catalogCache = null;
  async function catalog() {
    if (!catalogCache || Date.now() - catalogCache.at > 60000) {
      const { items } = JSON.parse(await readFile(join(library, 'catalog.json'), 'utf8'));
      catalogCache = { at: Date.now(), items: items.filter(item => slugPattern.test(item.id) && !item.linkOnly) };
    }
    return catalogCache.items;
  }

  async function english(slug) {
    const raw = await readFile(join(library, 'sermons', `${slug}.json`), 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    return raw && cleanSermon(JSON.parse(raw));
  }

  async function interfaceSegments() {
    const strings = JSON.parse(await readFile(interfaceFile, 'utf8'));
    return strings.map((text, index) => ({ id: `s${index + 1}`, role: 'interface', text }));
  }

  async function sourceFor(slug) {
    if (slug === interfaceSlug) return { segments: await interfaceSegments(), title: 'Website and app interface' };
    const edition = await english(slug);
    return edition && { segments: segmentsOf(edition), title: edition.title, edition };
  }

  // Until this time the workers had a fault that made them fail nearly every Romanian revision. Those get new tries;
  // one that fails later has a later `changed`, and stays set aside.
  db.prepare("UPDATE translation_repair SET failures = 0, reason = NULL, rejected = NULL WHERE lang = 'ron' AND failures > 0 AND changed < ?").run(Date.UTC(2026, 11, 26, 3));

  // Files restored from a backup, or copied from another server, are listed without redoing the work.
  async function adopt() {
    const known = db.prepare("SELECT 1 FROM translation_job WHERE lang = ? AND slug = ? AND state = 'published'");
    const insert = db.prepare(`INSERT OR REPLACE INTO translation_job (lang, slug, state, source_hash, model, title, subtitle, scripture, changed)
      VALUES (?, ?, 'published', ?, ?, ?, ?, ?, ?)`);
    for (const { code } of languages) {
      const names = await readdir(join(texts, code)).catch(() => []);
      for (const name of names) {
        const slug = name.slice(0, -5);
        if (!name.endsWith('.json') || !slugPattern.test(slug) || known.get(code, slug)) continue;
        const edition = await readFile(join(texts, code, name), 'utf8').then(JSON.parse).catch(() => null);
        if (edition?.id !== slug || edition.language !== code) continue;
        insert.run(code, slug, edition.sourceHash, edition.model ?? null, edition.title ?? null, edition.subtitle ?? null, edition.scripture ?? null, Date.now());
      }
    }
    await correctPassages();
    revisions.clear();
  }

  // Translations made before a wrong passage was corrected: the right numbers replace the wrong ones. Where the
  // book itself was wrong, the translated reference is dropped and readers see the corrected one.
  async function correctPassages() {
    const numbers = reference => /\d[\d:., –-]*$/.exec(reference || '')?.[0];
    const swap = (text, [before, after]) => {
      const [from, to] = [numbers(before), numbers(after)];
      if (!from || from === to || before.slice(0, -from.length) !== after.slice(0, -to.length)) return null;
      const pattern = new RegExp(`(?<!\\d)${from.replace(/[.]/g, '\\.')}(?!\\d)`);
      return pattern.test(text || '') ? text.replace(pattern, to) : null;
    };
    const find = db.prepare("SELECT lang, slug, state FROM translation_job WHERE slug = ? AND state IN ('published', 'review')");
    const update = db.prepare('UPDATE translation_job SET source_hash = ?, scripture = ?, subtitle = ? WHERE lang = ? AND slug = ?');
    for (const [slug, fix] of passages) {
      const rows = find.all(slug);
      if (!rows.length) continue;
      const original = await readFile(join(library, 'sermons', `${slug}.json`), 'utf8').then(JSON.parse).catch(() => null);
      if (!original) continue;
      const [wrong, right] = [cleanSermon(original, { corrected: false }), cleanSermon(original)];
      const [wrongHash, rightHash] = [wrong, right].map(edition => segmentsHash(segmentsOf(edition)));
      for (const { lang, state } of rows) {
        const path = file(state === 'published' ? texts : staging, lang, slug);
        const edition = await readFile(path, 'utf8').then(JSON.parse).catch(() => null);
        if (edition?.sourceHash !== wrongHash || wrongHash === rightHash) continue;
        if (fix.from !== fix.to) edition.scripture = swap(edition.scripture, [fix.from, fix.to]);
        if (!right.subtitle) edition.subtitle = null;
        for (const pair of fix.printed || []) {
          const index = right.blocks.findIndex((block, at) => block.text !== wrong.blocks[at].text && block.text.includes(pair[1]));
          const text = swap(edition.blocks[index]?.text, pair);
          if (text) edition.blocks[index].text = text;
        }
        edition.sourceHash = rightHash;
        await save(path, edition);
        update.run(rightHash, edition.scripture, edition.subtitle, lang, slug);
      }
    }
  }

  const segmentIn = (edition, id) => ['title', 'subtitle', 'scripture'].includes(id) ? edition[id] : edition.blocks?.find(block => block.id === id)?.text;

  // Finds paragraphs of published translations that the checks refuse, for instance because the checks became
  // stricter. Each translation is compared once with each version of the checks, a sermon at a time, so readers do not notice.
  async function inspect({ pause = 20 } = {}) {
    const version = createHash('sha256').update((await readFile(checksFile, 'utf8')).replaceAll('\r\n', '\n')).digest('hex').slice(0, 16);
    const slugs = db.prepare("SELECT DISTINCT slug FROM translation_job WHERE state = 'published' AND slug != ? AND checked IS NOT ? ORDER BY slug != 'a-new-song-for-new-hearts', slug").all(interfaceSlug, version);
    const find = db.prepare("SELECT lang, changed FROM translation_job WHERE slug = ? AND state = 'published' AND checked IS NOT ?");
    const mark = db.prepare("UPDATE translation_job SET checked = ? WHERE lang = ? AND slug = ? AND state = 'published' AND changed = ?");
    const add = db.prepare(`INSERT INTO translation_repair (lang, slug, ids) VALUES (?, ?, ?)
      ON CONFLICT (lang, slug) DO UPDATE SET ids = excluded.ids, failures = 0, reason = NULL, rejected = NULL WHERE ids != excluded.ids`);
    const drop = db.prepare('DELETE FROM translation_repair WHERE lang = ? AND slug = ?');
    let found = 0;
    for (const { slug } of slugs) {
      const work = await sourceFor(slug);
      const hash = work && segmentsHash(work.segments);
      for (const { lang, changed } of find.all(slug, version)) {
        const edition = work && await readFile(file(texts, lang, slug), 'utf8').then(JSON.parse).catch(() => null);
        // A translation of other English than today's cannot be compared.
        const reviseRomanian = lang === 'ron' && edition?.method === 'machine' && edition.romanianRevision !== romanianRevision;
        const ids = edition?.sourceHash === hash ? work.segments.filter(({ id, text }) => {
          if (reviseRomanian) return true;
          const value = segmentIn(edition, id);
          // correctPassages leaves out a wrong reference on purpose, and readers see the English one.
          return !(value === null && ['subtitle', 'scripture'].includes(id)) && segmentProblem(languageByCode.get(lang), text, value);
        }).map(({ id }) => id) : [];
        if (!mark.run(version, lang, slug, changed).changes) continue; // It was replaced meanwhile.
        if (ids.length) { add.run(lang, slug, JSON.stringify(ids)); found++; } else drop.run(lang, slug);
        await sleep(pause);
      }
    }
    return found;
  }

  // The English to translate again. A short paragraph may be a scrap of the one before it ("…so little of" / "it!"),
  // which the worker translates as one sentence, so the two go together.
  function repairSegments(segments, ids) {
    const wanted = new Set(ids);
    const scrap = index => /^p\d+$/.test(segments[index]?.id) && segments[index].text.length <= 40;
    const take = new Set();
    segments.forEach(({ id }, index) => {
      if (!wanted.has(id)) return;
      take.add(index);
      if (/^p\d+$/.test(id) && scrap(index + 1)) take.add(index + 1);
      for (let at = index; scrap(at) && /^p\d+$/.test(segments[at - 1]?.id); at--) take.add(at - 1);
    });
    return segments.filter((_, index) => take.has(index));
  }

  const trusted = grant => !grant.anonymous && (grants.isAdmin({ id: grant.account }) || Boolean(isTrusted.get(grant.account)));
  const openRepairs = `FROM translation_repair WHERE failures < ${maxFailures} AND lease_until <= :now`;
  // A repair of more paragraphs than this is a revision of a whole sermon, which takes as long as a new one.
  const wholeSermon = `json_array_length(ids) > ${mostRepaired}`;
  const busyRevisions = db.prepare(`SELECT count(*) AS count FROM translation_repair WHERE lease_until > ? AND ${wholeSermon}`);
  const revisionsByLanguage = db.prepare(`SELECT lang, count(*) AS count FROM translation_repair WHERE ${wholeSermon} GROUP BY lang`);
  const listRepairs = db.prepare(`SELECT * ${openRepairs} AND (reason IS NULL OR changed <= :before) ORDER BY ${wholeSermon}, failures, NOT (lang = 'ron' AND slug = 'a-new-song-for-new-hearts'), slug, lang`);
  const reserveRepair = db.prepare('UPDATE translation_repair SET grant = ?, lease = ?, lease_until = ?, changed = ? WHERE lang = ? AND slug = ?');

  // Repairs go only to contributors whose work is published at once. Jobs of one reply share a language.
  // Only so many revisions of whole sermons (`revisionsLeft`) are handed out at once, or they would keep every worker from new sermons.
  async function claimRepairs(grant, wanted, limit, now, revisionsLeft, revision) {
    // An older worker, which the launcher goes back to when a new version fails, cannot do Romanian: its work would be refused.
    const codes = new Set([...wanted].filter(code => code !== 'ron' || revision === romanianRevision));
    const jobs = [];
    for (const row of listRepairs.all({ now, before: now - repairPause })) {
      if (jobs.length >= limit) break;
      if (!codes.has(row.lang) || (jobs.length && jobs[0].lang !== row.lang)) continue;
      const work = await sourceFor(row.slug);
      const segments = work ? repairSegments(work.segments, JSON.parse(row.ids)) : [];
      if (!segments.length) continue;
      if (JSON.parse(row.ids).length > mostRepaired && revisionsLeft-- <= 0) break;
      const lease = randomBytes(24).toString('hex');
      reserveRepair.run(grant.digest, lease, Date.now() + leaseTime, Date.now(), row.lang, row.slug);
      jobs.push({ lang: row.lang, slug: row.slug, lease, title: work.title, segments, repair: true });
    }
    return jobs;
  }

  function heldRepair(grant, lang, slug, lease) {
    if (typeof lease !== 'string') return null;
    return db.prepare('SELECT * FROM translation_repair WHERE lang = ? AND slug = ? AND lease = ? AND grant = ? AND lease_until > ?').get(lang, slug, lease, grant.digest, Date.now());
  }

  async function completeRepair(grant, repair, input) {
    const { lang, slug } = repair;
    const work = await sourceFor(slug);
    const edition = await readFile(file(texts, lang, slug), 'utf8').then(JSON.parse).catch(() => null);
    if (!work || edition?.sourceHash !== segmentsHash(work.segments)) throw fail(409, 'This translation changed while it was being repaired');
    const segments = repairSegments(work.segments, JSON.parse(repair.ids));
    if (lang === 'ron' && input.romanianRevision !== romanianRevision) throw fail(409, 'Update the Romanian translation worker before repairing this sermon');
    const result = checkedSegments(languageByCode.get(lang), segments, input.segments);
    for (const [id, text] of Object.entries(result)) {
      if (['title', 'subtitle', 'scripture'].includes(id)) edition[id] = text;
      else edition.blocks.find(block => block.id === id).text = text;
    }
    edition.repaired = { at: new Date().toISOString(), model: input.model, segments: Object.keys(result) };
    if (lang === 'ron' && segments.length === work.segments.length) edition.romanianRevision = romanianRevision;
    if (!heldRepair(grant, lang, slug, input.lease) || !trusted(grant)) throw fail(409, 'This worker no longer holds the job');
    await save(file(texts, lang, slug), edition);
    db.prepare("UPDATE translation_job SET title = ?, subtitle = ?, scripture = ?, changed = ? WHERE lang = ? AND slug = ? AND state = 'published'")
      .run(edition.title, edition.subtitle ?? null, edition.scripture ?? null, Date.now(), lang, slug);
    db.prepare('DELETE FROM translation_repair WHERE lang = ? AND slug = ?').run(lang, slug);
    revisions.delete(lang);
    return { state: 'published' };
  }

  // The translated text by id, when every paragraph is there and passes the checks.
  function checkedSegments(language, segments, given) {
    const problems = [];
    const result = {};
    for (const { id, text } of segments) {
      const value = Object.hasOwn(given, id) ? given[id] : undefined;
      const problem = segmentProblem(language, text, value);
      if (problem) problems.push(`${id}: ${problem}`); else result[id] = value.trim();
    }
    if (problems.length || Object.keys(given).length !== segments.length) {
      throw fail(422, `Rejected ${problems.length} of ${segments.length} segments (${problems.slice(0, 4).join(', ') || 'unexpected segments'})`);
    }
    return result;
  }

  function publicLanguage(language, totals = {}) {
    const { code, tag, name, english: englishName, dir } = language;
    return { code, tag, name, english: englishName, dir, ...totals };
  }

  async function summary() {
    const total = (await catalog()).length;
    const byLanguage = new Map();
    for (const row of counts.all(interfaceSlug)) {
      if (!byLanguage.has(row.lang)) byLanguage.set(row.lang, {});
      byLanguage.get(row.lang)[row.state] = row.count;
    }
    const improving = new Map(revisionsByLanguage.all().map(row => [row.lang, row.count]));
    const interfaces = new Set(db.prepare("SELECT lang FROM translation_job WHERE slug = ? AND state = 'published'").all(interfaceSlug).map(row => row.lang));
    return {
      total,
      languages: [
        publicLanguage(source, { sermons: total, interface: true }),
        ...languages.map(language => publicLanguage(language, { sermons: byLanguage.get(language.code)?.published || 0, interface: interfaces.has(language.code), wave: language.wave, improving: improving.get(language.code) || 0 })),
      ],
      byLanguage,
    };
  }

  // The public leaderboard. It must not give away an account number or an address: a full name before the @ often does.
  const ranking = db.prepare(`SELECT account.id, account.email, count(*) AS sermons FROM translation_job JOIN account ON account.id = owner
    WHERE state = 'published' AND slug != ? GROUP BY account.id ORDER BY sermons DESC, account.id LIMIT 100`);
  const withoutAccount = db.prepare("SELECT count(*) AS count FROM translation_job WHERE state = 'published' AND slug != ? AND owner IS NULL AND grant LIKE 'anon:%'");
  function leaderboard(account) {
    const rows = ranking.all(interfaceSlug);
    return {
      contributors: rows.map(({ id, email, sermons }) => {
        const [name] = email.split('@');
        return { rank: rows.findIndex(row => row.sermons === sermons) + 1, name: `${name.slice(0, name.length > 3 ? 2 : 1)}•••`, sermons, you: id === account?.id };
      }),
      withoutAccount: withoutAccount.get(interfaceSlug).count,
    };
  }

  function titles(lang) {
    if (!revisions.has(lang)) {
      const rows = db.prepare("SELECT slug, title, scripture, subtitle FROM translation_job WHERE lang = ? AND state = 'published' AND slug != ?").all(lang, interfaceSlug);
      revisions.set(lang, Object.fromEntries(rows.map(row => [row.slug, [row.title, row.scripture, row.subtitle]])));
    }
    return revisions.get(lang);
  }

  // The least-covered language of the earliest wave first, in volume order within a language.
  async function claimNow(grant, input) {
    const wanted = input?.languages;
    if (wanted !== undefined && (!Array.isArray(wanted) || wanted.length > languages.length || !wanted.every(code => languageByCode.has(code)))) throw fail(400, 'Unknown language');
    let limit = grant.anonymous ? 1 : Math.min(12, Math.max(1, Number(input?.limit) || 1));
    const items = await catalog();
    const strings = await interfaceSegments();
    const stringsHash = segmentsHash(strings);
    const now = Date.now();
    const live = new Set(liveGrants.all({ now }).map(row => row.digest));
    const closed = new Map(closedJobs.all(maxFailures, now, interfaceSlug).map(row => [row.lang, row.count]));
    const candidates = languages.filter(language => !wanted?.length || wanted.includes(language.code))
      .map(language => ({ language, closed: closed.get(language.code) || 0 }))
      .sort((x, y) => x.language.wave - y.language.wave || x.closed - y.closed);
    const codes = new Set(candidates.map(entry => entry.language.code));
    const repairs = trusted(grant) ? db.prepare('SELECT lang FROM translation_repair WHERE failures < ?').all(maxFailures).filter(row => codes.has(row.lang)).length : 0;
    const remaining = candidates.reduce((sum, entry) => sum + Math.max(0, items.length - entry.closed), repairs);
    // An empty answer makes a worker ask again soon, and it shows the reason. An error would stop it.
    const none = reason => ({ jobs: [], remaining, language: null, reason });
    limit = Math.min(limit, maxLeases - activeLeases(grant, now));
    if (limit < 1) return none(`This account already holds ${maxLeases} sermons on all its computers together, the most at once.`);
    if (grant.anonymous) {
      const held = anonymousJobs.get(now);
      if (held.leases >= maxAnonymous.leases) return none(`Computers without an account already hold ${maxAnonymous.leases} sermons together, the most at once.`);
      if (held.review >= maxAnonymous.review) return none(`${maxAnonymous.review} translations from computers without an account wait for review, the most allowed.`);
      if (activeLeases(grant, now) >= 2) return none('A computer without an account can hold 2 sermons at once.');
    }
    // Errors that readers can see now come first, and take a worker only seconds.
    if (repairs) {
      const jobs = await claimRepairs(grant, codes, limit, now, maxRevisions - busyRevisions.get(now).count, input?.romanianRevision);
      if (jobs.length) return { jobs, remaining, language: languageByCode.get(jobs[0].lang) };
    }
    const blocked = row => row && (['published', 'review'].includes(row.state) || row.failures >= maxFailures ||
      (row.state === 'leased' && row.lease_until > now && (live.has(row.grant) || row.grant?.startsWith('anon:'))));
    for (const { language } of candidates) {
      const rows = new Map(listJobs.all(language.code).map(row => [row.slug, row]));
      const site = rows.get(interfaceSlug);
      const open = [];
      const difficult = [];
      // The interface comes first, and again when its English wording changes.
      if (!grant.anonymous && (!blocked(site) || (site.state === 'published' && site.source_hash !== stringsHash))) open.push(interfaceSlug);
      for (const { id } of items) {
        if (open.length >= limit) break;
        if (grant.anonymous && anonymousFailures.get(`${language.code}/${id}`) >= maxAnonymous.failures) continue;
        const row = rows.get(id);
        if (!blocked(row)) (row?.reason ? difficult : open).push(id);
      }
      // Sermons that failed before come last, so a worker does not get the same one again at once, or many in a row.
      open.push(...difficult.slice(0, Math.max(0, limit - open.length)));
      const jobs = [];
      for (const slug of open) {
        const work = await sourceFor(slug);
        if (!work) continue;
        const lease = randomBytes(24).toString('hex');
        reserve.run(language.code, slug, grant.account, grant.digest, lease, Date.now() + leaseTime, segmentsHash(work.segments), Date.now());
        jobs.push({ lang: language.code, slug, lease, title: work.title, segments: work.segments });
      }
      if (jobs.length) return { jobs, remaining, language };
    }
    // With no new sermon to do, the revisions may take every worker.
    if (repairs) {
      const jobs = await claimRepairs(grant, codes, limit, now, Infinity, input?.romanianRevision);
      if (jobs.length) return { jobs, remaining, language: languageByCode.get(jobs[0].lang) };
    }
    return none(`No sermon is free in ${wanted?.length ? 'the chosen languages' : 'any language'} now.`);
  }

  // One claim at a time, so two workers never receive the same sermon.
  let claims = Promise.resolve();
  function claim(grant, input) {
    const next = claims.then(() => claimNow(grant, input));
    claims = next.catch(() => {});
    return next;
  }

  function heldJob(grant, lang, slug, lease) {
    const job = getJob.get(lang, slug);
    if (!job || job.state !== 'leased' || typeof lease !== 'string' || job.lease !== lease || job.grant !== grant.digest || job.lease_until <= Date.now()) {
      throw fail(409, 'This worker no longer holds the job');
    }
    return job;
  }

  async function save(path, value) {
    await mkdir(join(path, '..'), { recursive: true });
    const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(temporary, JSON.stringify(value));
    await rename(temporary, path);
  }

  async function complete(grant, lang, slug, input) {
    const language = languageByCode.get(lang);
    const repair = heldRepair(grant, lang, slug, input?.lease);
    const job = repair || heldJob(grant, lang, slug, input?.lease);
    if (typeof input.model !== 'string' || !/^[\w./:-]{1,120}$/.test(input.model) || !input.segments || typeof input.segments !== 'object') throw fail(400, 'Invalid translation');
    if (repair) return completeRepair(grant, repair, input);
    const work = await sourceFor(slug);
    if (!work || segmentsHash(work.segments) !== job.source_hash) throw fail(409, 'The English text changed while this was being translated');
    const result = checkedSegments(language, work.segments, input.segments);
    const common = { schemaVersion: 1, id: slug, language: lang, sourceLanguage: 'eng', sourceHash: job.source_hash, method: 'machine', model: input.model, translatedAt: new Date().toISOString() };
    if (lang === 'ron' && work.edition && input.romanianRevision === romanianRevision) common.romanianRevision = romanianRevision;
    const edition = work.edition ? {
      ...common, title: result.title, subtitle: result.subtitle ?? null, scripture: result.scripture ?? null,
      license: 'https://creativecommons.org/publicdomain/zero/1.0/',
      blocks: work.edition.blocks.map(block => ({ ...block, text: result[block.id] })),
    } : { ...common, title: null, strings: Object.fromEntries(work.segments.map(({ id, text }) => [text, result[id]])) };
    const publish = trusted(grant);
    await save(file(publish ? texts : staging, lang, slug), edition);
    // The lease may have lapsed while the file was being written.
    heldJob(grant, lang, slug, input.lease);
    db.prepare(`UPDATE translation_job SET state = ?, lease = NULL, lease_until = 0, model = ?, title = ?, subtitle = ?, scripture = ?, reason = NULL, rejected = NULL, checked = NULL, changed = ?
      WHERE lang = ? AND slug = ?`).run(publish ? 'published' : 'review', input.model, edition.title, edition.subtitle ?? null, edition.scripture ?? null, Date.now(), lang, slug);
    revisions.delete(lang);
    return { state: publish ? 'published' : 'review' };
  }

  async function publishReviewed(account) {
    const { where, values } = from(account);
    const rows = db.prepare(`SELECT lang, slug FROM translation_job WHERE ${where} AND state = 'review'`).all(...values);
    const mark = db.prepare("UPDATE translation_job SET state = 'published', changed = ? WHERE lang = ? AND slug = ? AND state = 'review'");
    for (const { lang, slug } of rows) {
      await mkdir(join(texts, lang), { recursive: true });
      // Staging may be on another volume, so copy through a temporary file rather than renaming.
      await save(file(texts, lang, slug), JSON.parse(await readFile(file(staging, lang, slug), 'utf8')));
      mark.run(Date.now(), lang, slug);
      await rm(file(staging, lang, slug), { force: true });
    }
    revisions.clear();
    return rows.length;
  }

  async function admin(request, response, route, url) {
    if (route === 'status' && request.method === 'GET') {
      const { total, languages: list, byLanguage } = await summary();
      const contributors = db.prepare(`SELECT account.id, account.email, translation_trust.account IS NOT NULL AS trusted,
          sum(state = 'review') AS review, sum(state = 'published') AS published, sum(state = 'leased' AND lease_until > ?) AS active, max(changed) AS changed
        FROM translation_job JOIN account ON account.id = owner LEFT JOIN translation_trust ON translation_trust.account = account.id
        GROUP BY account.id ORDER BY review DESC, changed DESC`).all(Date.now()).map(row => ({ ...row, trusted: Boolean(row.trusted) || grants.isAdmin({ id: row.id }) }));
      // Repairs are work in progress too.
      const repairing = db.prepare(`SELECT count(*) AS count FROM translation_repair WHERE lease_until > ?
        AND grant IN (SELECT digest FROM narration_grant WHERE account = ? UNION ALL SELECT digest FROM background_grant WHERE account = ?)`);
      for (const person of contributors) person.active += repairing.get(Date.now(), person.id, person.id).count;
      for (const [id, { email, where }] of groups) {
        const { jobs, ...totals } = db.prepare(`SELECT count(*) AS jobs, sum(state = 'review') AS review, sum(state = 'published') AS published, sum(state = 'leased' AND lease_until > ?) AS active, max(changed) AS changed
          FROM translation_job WHERE ${where}`).get(Date.now());
        if (jobs) contributors.unshift({ ...totals, id, email, trusted: false });
      }
      return json(response, 200, {
        checkedAt: Date.now(), total, contributors,
        languages: list.slice(1).map(language => ({ ...language, ...byLanguage.get(language.code) })),
        repairs: db.prepare('SELECT lang, count(*) AS count, sum(lease_until > ?) AS active, sum(failures >= ?) AS failed FROM translation_repair GROUP BY lang').all(Date.now(), maxFailures),
        failed: db.prepare(`SELECT lang, slug, reason, rejected, changed, 0 AS repair FROM translation_job WHERE failures >= :most
          UNION ALL SELECT lang, slug, reason, rejected, changed, 1 FROM translation_repair WHERE failures >= :most ORDER BY changed DESC LIMIT 100`).all({ most: maxFailures })
          .map(row => ({ ...row, rejected: row.rejected && JSON.parse(row.rejected) })),
      });
    }
    if (route === 'sample' && request.method === 'GET') {
      const { where, values } = from(Number(url.searchParams.get('account')));
      const row = db.prepare(`SELECT lang, slug FROM translation_job WHERE ${where} AND state = 'review' AND slug != ? ORDER BY random() LIMIT 1`).get(...values, interfaceSlug);
      if (!row) return json(response, 404, { error: 'Nothing from this contributor is waiting for review' });
      const [edition, original] = await Promise.all([readFile(file(staging, row.lang, row.slug), 'utf8').then(JSON.parse), english(row.slug)]);
      return json(response, 200, { ...row, title: edition.title, original: original.title, language: publicLanguage(languageByCode.get(row.lang)), blocks: edition.blocks.map((block, index) => ({ id: block.id, english: original.blocks[index]?.text, text: block.text })) });
    }
    if (request.method !== 'POST') throw fail(405, 'Method unavailable');
    const input = await body(request);
    if (route === 'trust') {
      // Nobody can vouch for what comes later without an account, so this publishes only what is waiting.
      if (groups.has(input?.account)) return json(response, 200, { trusted: false, published: await publishReviewed(input.account) });
      if (!db.prepare('SELECT 1 FROM account WHERE id = ?').get(Number(input?.account))) throw fail(404, 'Unknown contributor');
      if (input.trusted === false) {
        db.prepare('DELETE FROM translation_trust WHERE account = ?').run(input.account);
        return json(response, 200, { trusted: false });
      }
      db.prepare('INSERT OR IGNORE INTO translation_trust VALUES (?)').run(input.account);
      return json(response, 200, { trusted: true, published: await publishReviewed(input.account) });
    }
    if (route === 'reject') {
      const { where, values } = from(Number(input?.account));
      const rows = db.prepare(`SELECT lang, slug FROM translation_job WHERE ${where} AND state = 'review'`).all(...values);
      for (const { lang, slug } of rows) {
        await rm(file(staging, lang, slug), { force: true });
        db.prepare("DELETE FROM translation_job WHERE lang = ? AND slug = ? AND state = 'review'").run(lang, slug);
      }
      return json(response, 200, { rejected: rows.length });
    }
    if (route === 'remove') {
      const { lang, slug } = input || {};
      if (!languageByCode.has(lang) || !slugPattern.test(slug || '')) throw fail(400, 'Unknown translation');
      await rm(file(texts, lang, slug), { force: true });
      for (const table of ['translation_job', 'translation_repair']) db.prepare(`DELETE FROM ${table} WHERE lang = ? AND slug = ?`).run(lang, slug);
      revisions.delete(lang);
      return json(response, 200, { removed: true });
    }
    if (route === 'retry') {
      const sermons = db.prepare("UPDATE translation_job SET failures = 0 WHERE failures >= ? AND state NOT IN ('published', 'review')").run(maxFailures).changes;
      return json(response, 200, { retried: sermons + db.prepare('UPDATE translation_repair SET failures = 0 WHERE failures >= ?').run(maxFailures).changes });
    }
    throw fail(404, 'Not found');
  }

  async function handle(request, response, path, account, url) {
    const route = path.slice('/api/translation/'.length);
    if (route === 'languages' && request.method === 'GET') {
      const { total, languages: list } = await summary();
      return json(response, 200, { total, languages: list }, { 'Cache-Control': 'public, max-age=60' });
    }
    if (route === 'leaderboard' && request.method === 'GET') return json(response, 200, leaderboard(account), { 'Cache-Control': 'no-store' });
    const list = /^titles\/([a-z]{3})$/.exec(route);
    if (list && request.method === 'GET') {
      if (!languageByCode.has(list[1])) throw fail(404, 'Unknown language');
      return json(response, 200, { language: list[1], titles: titles(list[1]) }, { 'Cache-Control': 'public, max-age=60' });
    }
    if (route.startsWith('admin/')) {
      if (!account) throw fail(401, 'Sign in as an administrator');
      if (!grants.isAdmin(account)) throw fail(403, 'Administrator access required');
      return admin(request, response, route.slice(6), url);
    }
    if (route === 'notebook' && request.method === 'GET') {
      if (!account) throw fail(401, 'Sign in to contribute');
      const notebook = JSON.parse(await readFile(notebookFile, 'utf8'));
      const cell = notebook.cells.find(entry => entry.cell_type === 'code');
      cell.source = cell.source.map(line => line.startsWith('SITE = ') ? `SITE = ${JSON.stringify(origin)}\n` : line);
      return response.writeHead(200, { 'Content-Type': 'application/x-ipynb+json', 'Content-Disposition': 'attachment; filename="spurgeon-translator.ipynb"', 'Cache-Control': 'no-store' }).end(JSON.stringify(notebook));
    }
    if (route === 'code' && request.method === 'POST') {
      if (!account) throw fail(401, 'Sign in to contribute');
      if ((await body(request))?.replace) grants.revoke(account.id);
      return json(response, 200, grants.issue(account));
    }
    const grant = authorize(request);
    if (await worker.handle(request, response, route)) return;
    if (request.method !== 'POST') throw fail(405, 'Method unavailable');
    if (route === 'claim') {
      const input = await body(request);
      const update = await worker.update(input?.version);
      return json(response, 200, update ? { update, jobs: [] } : await claim(grant, input));
    }
    if (route === 'heartbeat') {
      const input = await body(request);
      if (!Array.isArray(input?.leases) || input.leases.length > maxLeases) throw fail(400, 'Invalid leases');
      const renew = db.prepare("UPDATE translation_job SET lease_until = ? WHERE lease = ? AND grant = ? AND state = 'leased' AND lease_until > ?");
      const renewRepair = db.prepare('UPDATE translation_repair SET lease_until = ? WHERE lease = ? AND grant = ? AND lease_until > ?');
      const now = Date.now();
      return json(response, 200, { held: input.leases.filter(lease => typeof lease === 'string' && [renew, renewRepair].some(statement => statement.run(now + leaseTime, lease, grant.digest, now).changes)) });
    }
    const match = /^jobs\/([a-z]{3})\/([a-z0-9-]{1,180})\/(complete|release)$/.exec(route);
    if (!match || !languageByCode.has(match[1])) throw fail(404, 'Not found');
    const [, lang, slug, operation] = match;
    const input = await body(request, 6 * 1024 * 1024);
    if (operation === 'complete') return json(response, 200, await complete(grant, lang, slug, input));
    const repair = heldRepair(grant, lang, slug, input?.lease);
    if (!repair) heldJob(grant, lang, slug, input?.lease);
    if (grant.anonymous && input.reason) anonymousFailures.set(`${lang}/${slug}`, (anonymousFailures.get(`${lang}/${slug}`) || 0) + 1);
    // A job that keeps failing is set aside for an administrator. Handing one back unfinished is not a failure.
    // The refused text is kept with it, to show whether the model or the check was wrong.
    const { id, text } = input.rejected || {};
    const rejected = input.reason && typeof id === 'string' && typeof text === 'string' ? JSON.stringify({ id: id.slice(0, 40), text: text.slice(0, 4000) }) : null;
    if (repair) {
      db.prepare('UPDATE translation_repair SET lease = NULL, lease_until = 0, failures = failures + ?, reason = ?, rejected = ?, changed = ? WHERE lang = ? AND slug = ?')
        .run(input.reason ? 1 : 0, input.reason ? String(input.reason).slice(0, 300) : repair.reason, rejected ?? repair.rejected, Date.now(), lang, slug);
      return json(response, 200, { ok: true });
    }
    db.prepare("UPDATE translation_job SET state = 'open', lease = NULL, lease_until = 0, failures = failures + ?, reason = ?, rejected = ?, changed = ? WHERE lang = ? AND slug = ?")
      .run(input.reason && !grant.anonymous ? 1 : 0, input.reason ? String(input.reason).slice(0, 300) : null, rejected, Date.now(), lang, slug);
    return json(response, 200, { ok: true });
  }

  // Recognises the identity that the site's own worker is about to use.
  const adoptWorker = code => { own.add(`anon:${createHash('sha256').update(code).digest('hex')}`); };

  return { handle, english, adopt, adoptWorker, inspect, titles };
}
