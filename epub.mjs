import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { correctPassage } from './text-clean.mjs';

function xml(value) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/[&<>"']/g, mark => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[mark]);
}

export async function volumeEpub(root, volume) {
  const library = join(root, 'library');
  const catalog = JSON.parse(await readFile(join(library, 'catalog.json'), 'utf8'));
  const entries = catalog.items.filter(item => item.volume === volume && !item.linkOnly);
  if (!entries.length) return null;
  const sermons = await Promise.all(entries.map(async entry => {
    if (!/^[a-z0-9-]+$/.test(entry.id)) throw new Error('Invalid catalog entry');
    const text = await readFile(join(library, 'sermons', `${entry.id}.json`), 'utf8').catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
    return text ? correctPassage(JSON.parse(text)) : null;
  }));
  if (sermons.some(sermon => !sermon)) return null;
  const heading = volume === null ? "Spurgeon's Sermons, Supplemental Collection" : `Spurgeon's Sermons, Volume ${volume}`;
  const documents = {
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': strToU8('<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>')
  };
  const manifest = [];
  const spine = [];
  const nav = [];
  for (const sermon of sermons) {
    const id = `chapter-${manifest.length + 1}`;
    manifest.push(`<item id="${id}" href="${id}.xhtml" media-type="application/xhtml+xml"/>`);
    spine.push(`<itemref idref="${id}"/>`);
    nav.push(`<li><a href="${id}.xhtml">${xml(sermon.title)}</a></li>`);
    const body = sermon.blocks.map(block => {
      const tag = block.type === 'heading' ? 'h2' : block.type === 'quote' ? 'blockquote' : 'p';
      return `<${tag} id="${xml(block.id)}">${xml(block.text)}</${tag}>`;
    }).join('\n');
    documents[`EPUB/${id}.xhtml`] = strToU8(`<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en"><head><title>${xml(sermon.title)}</title></head><body><h1>${xml(sermon.title)}</h1><p>${xml(sermon.collection)}</p><p>${xml(sermon.scripture)}</p>${body}<p><a href="${xml(sermon.source)}">Transcription source</a></p></body></html>`);
  }
  documents['EPUB/nav.xhtml'] = strToU8(`<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="en"><head><title>Contents</title></head><body><nav epub:type="toc"><h1>${xml(heading)}</h1><ol>${nav.join('')}</ol></nav></body></html>`);
  const modified = new Date(catalog.importedAt).toISOString().replace(/\.\d+Z$/, 'Z');
  documents['EPUB/package.opf'] = strToU8(`<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="en"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="bookid">urn:spurgeons-sermons:volume:${volume ?? 'supplement'}</dc:identifier><dc:title>${xml(heading)}</dc:title><dc:creator>Charles Haddon Spurgeon</dc:creator><dc:language>en</dc:language><meta property="dcterms:modified">${modified}</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>${manifest.join('')}</manifest><spine>${spine.join('')}</spine></package>`);
  return zipSync(documents);
}
