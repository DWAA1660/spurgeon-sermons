// The sermons as a podcast: /podcast.xml for Spotify and other directories, /podcast.csv for tools
// that upload episodes themselves. Both are built from the catalog and the recordings on disk.
//
// Episode ids and dates must never change, or directories list everything twice. The date is a
// calendar of one sermon a day from 1 January 2016 in printed order, because players sort by date
// and most accept no dates before the 20th century.
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { cleanTitle, correctCatalog } from './text-clean.mjs';

const firstDay = Date.UTC(2016, 0, 1, 12);
const day = 24 * 60 * 60 * 1000;
const xml = value => String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]);
const csv = value => /[",\n\r]/.test(value ?? '') ? `"${String(value).replaceAll('"', '""')}"` : String(value ?? '');
const clock = seconds => [seconds / 3600, seconds / 60 % 60, seconds % 60].map(part => String(Math.floor(part)).padStart(2, '0')).join(':');

export async function podcastEpisodes(root, origin, audio) {
  const { items } = correctCatalog(JSON.parse(await readFile(join(root, 'library', 'catalog.json'), 'utf8')));
  const episodes = await Promise.all(items.map(async (item, index) => {
    if (!audio[item.id]) return null;
    const file = await stat(join(root, 'audio', `${item.id}.mp3`)).catch(() => null);
    if (!file?.size) return null;
    const [seconds, edition] = audio[item.id];
    const kind = item.volume ? item.kind : 'address';
    const label = `${kind[0].toUpperCase()}${kind.slice(1)}: ${[item.volume && `Volume ${item.volume}`, item.number && `No. ${item.number}`].filter(Boolean).join(', ')}`;
    return {
      order: index + 1, id: item.id, title: cleanTitle(item.title), collection: item.collection, volume: item.volume ?? '', number: item.number ?? '',
      scripture: item.scripture ?? '', preached: item.preachedOn ?? '', year: item.publicationYear ?? '', seconds, edition, bytes: file.size,
      season: item.volume || 64, published: new Date(firstDay + index * day).toUTCString().replace('GMT', '+0000'),
      audio: `${origin}/audio/${item.id}.mp3`, link: `${origin}/#sermon/${item.id}`,
      description: [
        item.scripture && `Scripture: ${item.scripture}`, `${label} (${index + 1} of ${items.length})`, item.preachedOn && `Preached: ${item.preachedOn}`,
        `Collection: ${item.collection}`,
        `Read by an AI-generated voice, not by a person. Charles Haddon Spurgeon’s text is in the public domain and the narration is dedicated to the public domain (CC0). Read along and find every sermon at ${origin}`,
      ].filter(Boolean).join('\n'),
    };
  }));
  return episodes.filter(Boolean);
}

// Directories confirm who owns a show by writing to the address in its feed, where anyone can read it.
export function podcastFeed(episodes, origin, email) {
  const items = episodes.map(episode => `    <item>
      <title>${xml(episode.title)}</title>
      <link>${xml(episode.link)}</link>
      <guid isPermaLink="false">spurgeon-faithcentral-${episode.id}</guid>
      <pubDate>${episode.published}</pubDate>
      <description>${xml(episode.description)}</description>
      <enclosure url="${xml(episode.audio)}" length="${episode.bytes}" type="audio/mpeg"/>
      <itunes:duration>${clock(episode.seconds)}</itunes:duration>
      <itunes:season>${episode.season}</itunes:season>
      <itunes:episode>${episode.order}</itunes:episode>
      <itunes:episodeType>full</itunes:episodeType>
      <itunes:explicit>false</itunes:explicit>
    </item>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>Spurgeons Collection</title>
    <link>${xml(origin)}/</link>
    <atom:link href="${xml(origin)}/podcast.xml" rel="self" type="application/rss+xml"/>
    <description>${xml(`All ${episodes.length.toLocaleString('en-US')} of Charles Haddon Spurgeon’s published sermons, in printed order: the New Park Street Pulpit, the Metropolitan Tabernacle Pulpit and Till He Come. Read by an AI-generated voice. The texts are in the public domain and the narration is dedicated to the public domain (CC0).`)}</description>
    <language>en</language>
    <copyright>Public domain (CC0 1.0)</copyright>
    <itunes:author>Charles Haddon Spurgeon</itunes:author>${email ? `
    <itunes:owner><itunes:name>Spurgeon’s Sermons</itunes:name><itunes:email>${xml(email)}</itunes:email></itunes:owner>` : ''}
    <itunes:type>serial</itunes:type>
    <itunes:explicit>false</itunes:explicit>
    <itunes:category text="Religion &amp; Spirituality"><itunes:category text="Christianity"/></itunes:category>
    <itunes:image href="${xml(origin)}/assets/podcast-cover.jpg"/>
${items}
  </channel>
</rss>
`;
}

export function podcastTable(episodes) {
  const columns = ['order', 'id', 'title', 'collection', 'volume', 'number', 'scripture', 'preached', 'year', 'seconds', 'edition', 'bytes', 'season', 'published', 'audio', 'link', 'description'];
  return `${[columns, ...episodes.map(episode => columns.map(column => episode[column]))].map(row => row.map(csv).join(',')).join('\r\n')}\r\n`;
}

export function createPodcast({ root, origin, email, audioIndex }) {
  let built = null;
  let from = null;
  return async function handle(request, response, path) {
    const index = await audioIndex();
    if (index !== from) {
      const episodes = await podcastEpisodes(root, origin, index.audio);
      const file = (type, text) => {
        const etag = `"${createHash('sha256').update(text).digest('hex').slice(0, 32)}"`;
        return { type, etag, plain: Buffer.from(text), gzip: gzipSync(text) };
      };
      built = { '/podcast.xml': file('application/rss+xml; charset=utf-8', podcastFeed(episodes, origin, email)), '/podcast.csv': file('text/csv; charset=utf-8', podcastTable(episodes)) };
      from = index;
    }
    const { type, etag, plain, gzip } = built[path];
    const compress = /\bgzip\b/.test(request.headers['accept-encoding'] || '');
    const headers = { 'Content-Type': type, 'Cache-Control': 'public, max-age=3600', ETag: etag, Vary: 'Accept-Encoding' };
    if (request.headers['if-none-match']?.replace(/^W\//, '') === etag) return response.writeHead(304, headers).end();
    const content = compress ? gzip : plain;
    response.writeHead(200, { ...headers, 'Content-Length': content.length, ...(compress ? { 'Content-Encoding': 'gzip' } : {}) });
    response.end(request.method === 'HEAD' ? undefined : content);
  };
}
