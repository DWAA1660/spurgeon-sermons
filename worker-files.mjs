// The files a GPU worker runs, and the version that identifies them. They are read from disk each
// time, so replacing them on the server is enough to update every worker after its current sermon.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const digest = value => createHash('sha256').update(value).digest('hex');

export function workerFiles(entry, files) {
  const locations = new Map(Object.entries(files));
  async function manifest() {
    const hashes = {};
    for (const [name, url] of locations) hashes[name] = digest(await readFile(url));
    return { version: digest(JSON.stringify([entry, hashes])), entry, files: hashes };
  }
  return {
    // The version a worker should change to, or null. Workers from before versions existed send none.
    async update(current) {
      if (typeof current !== 'string') return null;
      const { version } = await manifest();
      return version === current ? null : version;
    },
    async handle(request, response, route) {
      if (request.method !== 'GET' || (route !== 'worker' && !locations.has(route))) return false;
      const [type, content] = route === 'worker' ? ['application/json', JSON.stringify(await manifest())]
        : ['text/plain; charset=utf-8', await readFile(locations.get(route))];
      response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(content);
      return true;
    },
  };
}
