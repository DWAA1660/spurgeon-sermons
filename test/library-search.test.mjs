import assert from 'node:assert/strict';
import { mkdtemp, mkdir, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createLibrarySearch } from '../library-search.mjs';

test('the existing library index migrates and replaces records by row ID', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spurgeon-search-'));
  const directory = join(root, 'library', 'sermons');
  await mkdir(directory, { recursive: true });
  const file = join(directory, 'sermon.json');
  await writeFile(file, JSON.stringify({ id: 'sermon', title: 'A sermon', blocks: [{ text: 'We have sought the new reading.' }] }));
  await utimes(file, 1800000000, 1800000000);

  const previous = new DatabaseSync(join(root, 'search.sqlite'));
  previous.exec(`CREATE VIRTUAL TABLE sermon_text USING fts5(id UNINDEXED, title, body, tokenize='unicode61 remove_diacritics 2');
    CREATE TABLE indexed (file TEXT PRIMARY KEY, modified REAL NOT NULL);
    INSERT INTO indexed VALUES ('sermon.json', 1700000000000);
    INSERT INTO sermon_text (rowid, id, title, body) VALUES (42, 'sermon', 'A sermon', 'A former reading.');`);
  previous.close();

  const find = createLibrarySearch(root, root);
  assert.deepEqual(await find('new reading'), ['sermon']);
  assert.deepEqual(await find('former reading'), []);
  await unlink(file);
  const afterRemoval = createLibrarySearch(root, root);
  assert.deepEqual(await afterRemoval('new reading'), []);
});
