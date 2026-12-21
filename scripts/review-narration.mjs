import { randomBytes } from 'node:crypto';
import { chmod, copyFile, link, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256File, validNarrationSlug } from '../narration-queue.mjs';

try { process.loadEnvFile(fileURLToPath(new URL('../.env', import.meta.url))); } catch {}
const root = fileURLToPath(new URL('../public/', import.meta.url));
const data = resolve(process.env.SPURGEON_DATA_DIR || fileURLToPath(new URL('../data/', import.meta.url)));
const stage = join(data, 'narration-staging');
const audioDir = join(root, 'audio');
const db = new DatabaseSync(join(data, 'account.sqlite'));
db.exec('PRAGMA busy_timeout = 5000');

const [action = 'list', slug] = process.argv.slice(2);
const pending = db.prepare('SELECT * FROM narration_job WHERE submitted IS NOT NULL AND published IS NULL');

if (action === 'grant-monitor' || action === 'revoke-monitor') {
  const account = db.prepare('SELECT id FROM account WHERE email = ?').get(slug?.trim().toLowerCase() || '');
  if (!account) throw new Error('No account was found for that email');
  if (action === 'grant-monitor') db.prepare('INSERT OR IGNORE INTO narration_admin VALUES (?)').run(account.id);
  else db.prepare('DELETE FROM narration_admin WHERE account = ?').run(account.id);
  console.log(action === 'grant-monitor' ? 'Narration monitor access granted' : 'Narration monitor access revoked');
} else if (action === 'list') {
  for (const row of pending.all()) console.log(`${row.slug}\t${join(stage, `${row.upload}.mp3`)}`);
} else {
  if (!validNarrationSlug(slug) || !['approve', 'reject'].includes(action)) {
    throw new Error('Usage: node scripts/review-narration.mjs list | approve <slug> | reject <slug>');
  }
  const row = db.prepare('SELECT * FROM narration_job WHERE slug = ? AND submitted IS NOT NULL').get(slug);
  if (!row) throw new Error('No submission for this sermon');
  if (row.published) throw new Error('This submission has already been published');
  if (!/^[a-f0-9]{48}$/.test(row.upload)) throw new Error('Invalid staged upload ID');
  const staged = join(stage, `${row.upload}.mp3`);
  if (action === 'reject') {
    const removed = db.prepare('DELETE FROM narration_job WHERE slug = ? AND upload = ? AND published IS NULL').run(slug, row.upload);
    if (!removed.changes) throw new Error('The submission changed during review');
    await unlink(staged).catch(error => { if (error.code !== 'ENOENT') throw error; });
    console.log(`${slug} returned to the queue`);
  } else {
    const manifest = JSON.parse(row.manifest);
    const manuscript = join(root, 'library', 'sermons', `${slug}.json`);
    if (manifest.id !== slug || manifest.sourceHash !== await sha256File(manuscript) ||
        manifest.audioHash !== await sha256File(staged) || manifest.bytes !== (await stat(staged)).size) {
      throw new Error('The recording or manuscript changed after submission');
    }
    await mkdir(audioDir, { recursive: true });
    const nonce = randomBytes(12).toString('hex');
    const tmpAudio = join(audioDir, `.${nonce}.mp3`);
    const tmpMetadata = join(audioDir, `.${nonce}.json`);
    const publishedAudio = join(audioDir, `${slug}.mp3`);
    const publishedMetadata = join(audioDir, `${slug}.json`);
    const approved = JSON.stringify({ ...manifest, draft: false });
    try {
      await copyFile(staged, tmpAudio);
      await writeFile(tmpMetadata, approved);
      await Promise.all([chmod(tmpAudio, 0o644), chmod(tmpMetadata, 0o644)]);
      db.exec('BEGIN IMMEDIATE');
      try {
        if (!db.prepare('SELECT 1 FROM narration_job WHERE slug = ? AND upload = ? AND published IS NULL').get(slug, row.upload)) {
          throw new Error('The submission changed during review');
        }
        try { await link(tmpAudio, publishedAudio); }
        catch (error) {
          if (error.code !== 'EEXIST' || manifest.audioHash !== await sha256File(publishedAudio)) throw error;
        }
        try { await link(tmpMetadata, publishedMetadata); }
        catch (error) {
          if (error.code !== 'EEXIST' || approved !== await readFile(publishedMetadata, 'utf8')) throw error;
        }
        db.prepare('UPDATE narration_job SET published = ? WHERE slug = ?').run(Date.now(), slug);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } finally {
      await Promise.all([tmpAudio, tmpMetadata].map(path => unlink(path).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      })));
    }
    await unlink(staged);
    console.log(`${slug} published`);
  }
}
db.close();
