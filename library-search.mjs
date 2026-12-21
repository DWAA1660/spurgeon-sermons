import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Scripts written without spaces are matched on three-character sequences instead of words.
const unspaced = new Set(['cmn', 'jpn', 'tha', 'lao', 'khm', 'mya']);

export function createLibrarySearch(data, root, language = 'eng') {
  const english = language === 'eng';
  const trigram = unspaced.has(language);
  const db = new DatabaseSync(join(data, english ? 'search.sqlite' : `search-${language}.sqlite`), { timeout: 5000 });
  db.exec(`PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE VIRTUAL TABLE IF NOT EXISTS sermon_text USING fts5(id UNINDEXED, title, body, tokenize='${trigram ? 'trigram' : 'unicode61 remove_diacritics 2'}');
    CREATE TABLE IF NOT EXISTS indexed (file TEXT PRIMARY KEY, modified REAL NOT NULL, fts_rowid INTEGER);`);
  if (!db.prepare('PRAGMA table_info(indexed)').all().some(column => column.name === 'fts_rowid')) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('ALTER TABLE indexed ADD COLUMN fts_rowid INTEGER');
      const mapRow = db.prepare('UPDATE indexed SET fts_rowid = ? WHERE file = ?');
      for (const { id, rowid } of db.prepare('SELECT id, rowid FROM sermon_text').iterate()) mapRow.run(rowid, `${id}.json`);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  const select = db.prepare('SELECT file, modified, fts_rowid FROM indexed');
  const removeText = db.prepare('DELETE FROM sermon_text WHERE rowid = ?');
  const removeStamp = db.prepare('DELETE FROM indexed WHERE file = ?');
  const insertText = db.prepare('INSERT INTO sermon_text (id,title,body) VALUES (?,?,?)');
  const insertStamp = db.prepare('INSERT OR REPLACE INTO indexed (file, modified, fts_rowid) VALUES (?,?,?)');
  const find = db.prepare('SELECT id FROM sermon_text WHERE sermon_text MATCH ? ORDER BY bm25(sermon_text, 0, 4, 1) LIMIT 400');
  const like = db.prepare("SELECT id FROM sermon_text WHERE title LIKE ? OR body LIKE ? LIMIT 400");
  const directory = english ? join(root, 'library', 'sermons') : join(root, 'library', 'texts', language);
  let active;
  let lastUpdate = 0;

  async function index() {
    const files = await readdir(directory).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error));
    const current = new Set(files.filter(file => /^[a-z0-9-]+\.json$/.test(file) && file !== 'site-interface.json'));
    const known = new Map(select.all().map(row => [row.file, row]));
    const missing = [...known.keys()].filter(file => !current.has(file));
    if (missing.length) {
      db.exec('BEGIN');
      try {
        for (const file of missing) {
          const previous = known.get(file);
          if (previous.fts_rowid !== null) removeText.run(previous.fts_rowid);
          removeStamp.run(file);
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
    const pending = [...current];
    for (let start = 0; start < pending.length; start += 24) {
      const changes = (await Promise.all(pending.slice(start, start + 24).map(async file => {
        const path = join(directory, file);
        const info = await stat(path).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
        const previous = known.get(file);
        if (!info || (previous?.fts_rowid != null && info.mtimeMs === previous.modified)) return null;
        const raw = await readFile(path, 'utf8').catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
        if (!raw) return null;
        const sermon = JSON.parse(raw);
        return { file, updated: info.mtimeMs, oldRow: previous?.fts_rowid, id: sermon.id, title: sermon.title, body: sermon.blocks.map(block => block.text).join('\n') };
      }))).filter(Boolean);
      if (!changes.length) continue;
      db.exec('BEGIN');
      try {
        for (const entry of changes) {
          if (entry.oldRow != null) removeText.run(entry.oldRow);
          const { lastInsertRowid } = insertText.run(entry.id, entry.title, entry.body);
          insertStamp.run(entry.file, entry.updated, lastInsertRowid);
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
    lastUpdate = Date.now();
  }

  async function search(query) {
    const tokens = query.slice(0, 180).match(/[\p{L}\p{M}\p{N}]+/gu)?.slice(0, 15);
    if (!tokens?.length) return [];
    if (Date.now() - lastUpdate > 45000) {
      active ??= index().finally(() => { active = null; });
      await active;
    }
    // Two-character words are common in Chinese and Japanese but too short for a trigram.
    if (trigram && [...tokens.join(' ')].length < 3) {
      const pattern = `%${tokens.join(' ')}%`;
      return like.all(pattern, pattern).map(row => row.id);
    }
    const match = `"${tokens.join(' ')}"`;
    return find.all(match).map(row => row.id);
  }
  search.close = () => db.close();
  return search;
}
