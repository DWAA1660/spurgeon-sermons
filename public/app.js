import { apiOrigin } from './config.js';
import { applySync, content, download, forgetProfile, listDownloads, mergeGuest, profile, removeDownload, request, saveActivity, saveDownload, url } from './store.js';

const main = document.querySelector('main');
const player = document.querySelector('#player');
const audio = document.querySelector('#audio');
const dialog = document.querySelector('#account-dialog');
const playbackDialog = document.querySelector('#playback-dialog');
const speed = document.querySelector('#speed');
const sleepTimer = document.querySelector('#sleep-timer');
const accountBody = document.querySelector('#account-body');
const toast = document.querySelector('#toast');
const catalogKey = 'spurgeon-catalog';
const selected = { q: '', volume: '', order: 'audio', page: 0, fullText: false, audioOnly: false, hits: null };
const pageSize = 24;
const localMobile = Boolean(window.Capacitor?.isNativePlatform() && !apiOrigin);
const localNarration = !localMobile;
let items = [];
let byId = new Map();
let audioComplete = new Set();
let audioPreviews = new Set();
let email = localStorage.getItem('spurgeon-profile') || null;
let isAdmin = false;
let needsSignIn = false;
let deletingAccount = false;
let personal = { entries: {}, pending: [] };
let syncPromise;
let syncTimer;
let toastTimer;
let reading;
let playing;
let markedParagraph;
let listenSaved = 0;
let renderId = 0;
let downloadTask;
let searchTimer;
let searchGeneration = 0;
let myLibraryFilter = 'all';
let sleepDeadline = 0;
let sleepTimeout;
let hasLibraryExport = false;

const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const dateString = value => value ? new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(value)) : '';
const volumeName = item => item.volume ? `Volume ${item.volume}` : (item.collection || 'Supplement');
const normalized = value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const estimatedTime = item => item.words ? `${Math.max(1, Math.round(item.words / 220))} min read` : '';
const issueNumber = item => item.issueLabel || [item.number, ...(item.issueAliases || [])].filter(number => number != null).join('–');
const preachingDate = item => item.dateEvidence ? item.preachedOn : item.sourceDate && item.sourceDate < '1892' ? item.sourceDate : null;
const value = (id, kind) => personal.entries[`${id}/${kind}`]?.value;
const profileKey = () => email || 'guest';
const sermonLink = (id, anchor) => `#sermon/${id}${anchor ? `/${anchor}` : ''}`;
const audioPath = (id, recording) => `/audio/${id}${recording.excerpt ? '.preview' : ''}.mp3?v=${encodeURIComponent(recording.edition)}`;
const clockLabel = seconds => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
const options = (values, current) => values.map(([id, label]) => `<option value="${escape(id)}" ${id === current ? 'selected' : ''}>${escape(label)}</option>`).join('');

async function media(id, local) {
  if (local?.recording && !local.recording.excerpt) return local.recording;
  return await content(`/audio/${id}.json`).catch(() => null) || local?.recording || await content(`/audio/${id}.preview.json`).catch(() => null);
}

function notify(message) {
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.hidden = false;
  toastTimer = setTimeout(() => { toast.hidden = true; }, 3800);
}

function meta(item, timeline = false) {
  const sourceDate = preachingDate(item);
  return [item.scripture, volumeName(item), timeline ? (sourceDate ? dateString(sourceDate) : 'Preached date unknown') : item.publicationYear, estimatedTime(item)].filter(Boolean).map(escape).join(' · ');
}

function updateAccountStatus() {
  document.querySelector('#sync-status').textContent = localMobile ? 'On this device' : needsSignIn ? 'Sign in to sync' : email ? personal.pending.length ? 'Sync pending' : 'My account' : 'Sign in';
}

async function store(id, kind, data, base) {
  const owner = profileKey();
  const updated = await saveActivity(owner, `${id}/${kind}`, data, base);
  if (profileKey() !== owner) return;
  personal = updated;
  updateAccountStatus();
  if (email) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(synchronize, 800);
  }
}

function synchronize() {
  if (!email || deletingAccount || syncPromise) return syncPromise;
  const owner = email;
  syncPromise = (async () => {
    do {
      const local = await profile(owner);
      const sent = local.pending.slice(0, 100);
      const result = await request('/api/sync', { operations: sent });
      if (email !== owner || deletingAccount) return;
      const updated = await applySync(owner, sent, result.entries);
      if (email !== owner) return;
      personal = updated;
      needsSignIn = false;
      updateAccountStatus();
      if (!sent.length) break;
    } while (personal.pending.length);
  })().catch(error => {
    if (email === owner && error.status === 401) {
      needsSignIn = true;
      updateAccountStatus();
    }
  }).finally(() => { syncPromise = null; });
  return syncPromise;
}

function hasAudio(id) {
  return audioComplete.has(id) || audioPreviews.has(id);
}

async function refreshAudioIndex(redraw = true) {
  if (localMobile) return;
  try {
    const data = await request('/api/audio-index');
    audioComplete = new Set(data.complete || []);
    audioPreviews = new Set(data.previews || []);
    updateAudioFilterLabels();
    if (redraw && document.querySelector('#results')) drawResults(location.hash === '#timeline');
  } catch {}
}

function updateAudioFilterLabels() {
  const countEl = document.querySelector('#audio-only-count');
  if (countEl) countEl.textContent = audioComplete.size ? `(${audioComplete.size.toLocaleString()})` : '';
  const volumeSelect = document.querySelector('#volume');
  if (volumeSelect) {
    const counts = new Map();
    for (const item of items) {
      if (item.volume && audioComplete.has(item.id)) counts.set(item.volume, (counts.get(item.volume) || 0) + 1);
    }
    for (const opt of volumeSelect.options) {
      if (/^\d+$/.test(opt.value)) {
        const vol = Number(opt.value);
        const n = counts.get(vol) || 0;
        opt.textContent = n ? `Volume ${vol} (${n} audio)` : `Volume ${vol}`;
      }
    }
  }
}

function row(item, timeline = false, remove = false) {
  const favorite = Boolean(value(item.id, 'favorite'));
  const complete = audioComplete.has(item.id);
  const preview = !complete && audioPreviews.has(item.id);
  const badge = complete ? '<span class="badge-audio">Audio</span>' : preview ? '<span class="badge-audio preview">Preview</span>' : '';
  const playBtn = (complete || preview) ? `<button class="quiet play-inline" data-action="play" data-id="${item.id}" aria-label="Play ${escape(item.title)}" title="Play audio">▶</button>` : '';
  const status = [value(item.id, 'readDone') && 'Read', value(item.id, 'listenDone') && 'Listened'].filter(Boolean).join(' · ');
  return `<div class="result"><span class="number">${item.number == null ? '—' : `No. ${escape(issueNumber(item))}`}</span><div><a class="title" href="${sermonLink(item.id)}">${escape(item.title)}${badge}</a><small>${meta(item, timeline)}${item.kind && item.kind !== 'sermon' ? ` · ${escape(item.kind)}` : ''}${item.linkOnly ? ' · Source link' : ''}${status ? ` · ${status}` : ''}</small></div><div class="result-actions">${playBtn}${remove ? `<button class="quiet" data-action="remove-download" data-id="${item.id}" aria-label="Remove downloaded copy of ${escape(item.title)}">×</button>` : `<button class="quiet star" data-action="favorite" data-id="${item.id}" aria-label="Favorite ${escape(item.title)}" aria-pressed="${favorite}">${favorite ? '★' : '☆'}</button>`}</div></div>`;
}

function continueCards() {
  const cards = ['read', 'listen'].map(kind => {
    const latest = Object.values(personal.entries).filter(entry => entry.key.endsWith(`/${kind}`) && entry.value).sort((a, b) => b.changed - a.changed).find(entry => byId.has(entry.key.split('/')[0]));
    if (!latest) return '';
    const item = byId.get(latest.key.split('/')[0]);
    const body = `<span class="eyebrow">Continue ${kind === 'read' ? 'reading' : 'listening'}</span><strong>${escape(item.title)}</strong><small>${escape(volumeName(item))}${kind === 'listen' ? ` · ${clockLabel(latest.value.seconds)} in` : ''}</small>`;
    return kind === 'listen'
      ? `<button class="card" type="button" data-action="play" data-id="${item.id}">${body}</button>`
      : `<a class="card" href="${sermonLink(item.id, latest.value.anchor)}">${body}</a>`;
  }).join('');
  return cards ? `<section class="cards" aria-label="Continue">${cards}</section>` : '';
}

function filterResults(timeline) {
  const search = normalized(selected.q);
  const queryNumber = /^\d+$/.test(search) ? Number(search) : null;
  const results = items.filter(item => {
    const volume = selected.volume === 'supplement' ? !item.volume : !selected.volume || Number(selected.volume) === item.volume;
    const audioMatch = !selected.audioOnly || hasAudio(item.id);
    const match = selected.fullText && search ? selected.hits?.has(item.id) : !search || item.number === queryNumber || item.issueAliases?.includes(queryNumber) || [item.issueLabel, item.title, item.subtitle, item.scripture, item.sourceDate].some(field => normalized(field).includes(search));
    return volume && audioMatch && match;
  });
  const order = timeline ? 'preached' : selected.order;
  if (order === 'audio') {
    const rank = item => audioComplete.has(item.id) ? 0 : audioPreviews.has(item.id) ? 1 : 2;
    results.sort((a, b) => rank(a) - rank(b) || (a.volume ?? 999) - (b.volume ?? 999) || (a.number ?? 9999) - (b.number ?? 9999));
  } else if (order === 'printed-desc') {
    results.sort((a, b) => (b.volume ?? -1) - (a.volume ?? -1) || (b.number ?? -1) - (a.number ?? -1));
  } else if (order === 'title') {
    results.sort((a, b) => a.title.localeCompare(b.title));
  } else if (order === 'title-desc') {
    results.sort((a, b) => b.title.localeCompare(a.title));
  } else if (order === 'preached') {
    const date = item => preachingDate(item) || '9999';
    results.sort((a, b) => date(a).localeCompare(date(b)) || (a.number ?? 9999) - (b.number ?? 9999));
  } else if (order === 'preached-desc') {
    const date = item => preachingDate(item) || '0000';
    results.sort((a, b) => date(b).localeCompare(date(a)) || (b.number ?? -1) - (a.number ?? -1));
  } else if (order === 'shortest') {
    results.sort((a, b) => (a.words || 999999) - (b.words || 999999) || (a.number ?? 9999) - (b.number ?? 9999));
  } else if (order === 'longest') {
    results.sort((a, b) => (b.words || 0) - (a.words || 0) || (a.number ?? 9999) - (b.number ?? 9999));
  }
  return results;
}

function drawResults(timeline) {
  const target = document.querySelector('#results');
  if (!target) return;
  const found = filterResults(timeline);
  const offset = selected.page * pageSize;
  const shown = found.slice(offset, offset + pageSize);
  document.querySelector('#count').textContent = `${found.length.toLocaleString()} ${found.length === 1 ? 'entry' : 'entries'}`;
  target.innerHTML = shown.length ? `<div class="results">${shown.map(item => row(item, timeline)).join('')}</div>` : '<p class="message">No matching sermons.</p>';
  document.querySelector('#pagination').innerHTML = found.length > pageSize ? `<button data-action="prev" ${offset ? '' : 'disabled'}>← Previous</button><small>${offset + 1}–${Math.min(offset + pageSize, found.length)} of ${found.length.toLocaleString()}</small><button data-action="next" ${offset + pageSize < found.length ? '' : 'disabled'}>Next →</button>` : '';
  const batch = document.querySelector('#volume-download');
  if (batch) batch.hidden = !selected.volume || selected.volume === 'supplement';
  const epub = document.querySelector('#volume-epub');
  if (epub) {
    epub.hidden = batch.hidden || localMobile;
    epub.href = url(`/api/volumes/${selected.volume}.epub`);
  }
  const epubLibrary = document.querySelector('#epub-library');
  if (epubLibrary) epubLibrary.hidden = Boolean(selected.volume) || !hasLibraryExport;
  const progress = document.querySelector('#volume-progress');
  if (progress && selected.volume && selected.volume !== 'supplement') {
    const volume = items.filter(item => item.volume === Number(selected.volume));
    const read = volume.filter(item => value(item.id, 'readDone')).length;
    const listened = volume.filter(item => value(item.id, 'listenDone')).length;
    const withAudio = volume.filter(item => audioComplete.has(item.id)).length;
    const audioLink = withAudio
      ? ` · <button type="button" class="link-inline" data-action="filter-audio">${withAudio} with audio</button>`
      : ' · 0 with audio';
    progress.innerHTML = `${read} of ${volume.length} read · ${listened} listened${audioLink}`;
    progress.hidden = false;
  } else if (progress) progress.hidden = true;
}

function searchResults(timeline) {
  clearTimeout(searchTimer);
  const generation = ++searchGeneration;
  if (!selected.fullText || !selected.q.trim()) { drawResults(timeline); return; }
  document.querySelector('#results').innerHTML = '<p class="message">Searching sermon text…</p>';
  document.querySelector('#pagination').innerHTML = '';
  searchTimer = setTimeout(async () => {
    try {
      const result = await request(`/api/search?q=${encodeURIComponent(selected.q)}`);
      if (generation !== searchGeneration || !document.querySelector('#results')) return;
      selected.hits = new Set(result.ids);
      drawResults(timeline);
    } catch {
      if (generation !== searchGeneration || !document.querySelector('#results')) return;
      document.querySelector('#results').innerHTML = '<p class="message">Full-text search needs a connection to the library server. Title and Scripture search is available offline.</p>';
    }
  }, 240);
}

function durationLabel(seconds) {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} min`;
  const hours = minutes / 60;
  if (hours < 48) return `${Math.round(hours)} hr`;
  const days = hours / 24;
  if (days < 365) return `${Math.round(days)} days`;
  return `${(days / 365.25).toFixed(1)} years`;
}

function narrationPanel() {
  return `<section class="panel narration-progress" id="narration-progress" aria-labelledby="narration-heading">
    <div class="narration-heading"><h2 id="narration-heading">Narration progress</h2><div class="narration-heading-actions"><strong id="narration-count" role="status">Checking the queue…</strong><a class="button quiet" href="#leaderboard">Leaderboard</a><button type="button" class="quiet" data-action="volunteer">Volunteer your machine →</button>${isAdmin && !needsSignIn ? '<button type="button" class="quiet" data-action="admin">Admin panel</button>' : ''}</div></div>
    <progress id="narration-total-bar" aria-label="Sermons with completed audio" hidden></progress>
    <p id="narration-current" class="muted"></p>
    <progress id="narration-current-bar" aria-label="Segments finished for the current sermon" hidden></progress>
    <div id="narration-workers" class="narration-workers" hidden></div>
    <p id="narration-timing" class="muted"></p>
  </section>`;
}

async function refreshNarration() {
  const panel = document.querySelector('#narration-progress');
  if (!panel || document.hidden) return;
  try {
    const status = await request('/api/narration-status');
    if (!panel.isConnected) return;
    if (status.done !== audioComplete.size) refreshAudioIndex(true);
    const count = panel.querySelector('#narration-count');
    const pct = status.total ? ((status.done / status.total) * 100).toFixed(1) : '0.0';
    const label = `${status.done.toLocaleString()} of ${status.total.toLocaleString()} finished (${pct}%)`;
    if (count.textContent !== label) count.textContent = label;
    const total = panel.querySelector('#narration-total-bar');
    total.max = status.total;
    total.value = status.done;
    total.hidden = false;

    const current = panel.querySelector('#narration-current');
    const bar = panel.querySelector('#narration-current-bar');
    const workersEl = panel.querySelector('#narration-workers');
    if (Array.isArray(status.workers) && status.workers.length) {
      current.textContent = `${status.workers.length} active narration ${status.workers.length === 1 ? 'worker' : 'workers'}:`;
      bar.hidden = true;
      workersEl.innerHTML = status.workers.map(w => {
        const vol = w.volume ? `Vol. ${w.volume} · ` : '';
        const wPct = w.total ? Math.round((w.done / w.total) * 100) : 0;
        return `<div class="narration-worker">
          <div class="narration-worker-row"><strong>${escape(w.worker)}</strong><span>${vol}${escape(w.title)} · ${w.done} / ${w.total} segments (${wPct}%)</span></div>
          <progress max="${w.total}" value="${w.done}" aria-label="${escape(w.worker)} progress"></progress>
        </div>`;
      }).join('');
      workersEl.hidden = false;
    } else if (status.current) {
      const sermon = status.current;
      current.textContent = `Rendering ${sermon.title} · ${sermon.done} of ${sermon.total} segments finished`;
      bar.max = sermon.total;
      bar.value = sermon.done;
      bar.hidden = false;
      workersEl.hidden = true;
    } else {
      current.textContent = {
        complete: 'All recordings are available.',
        running: 'Qwen is preparing the next sermon.',
        stopped: 'The narration worker is stopped.',
        idle: 'No narration worker is currently active.',
      }[status.state];
      bar.hidden = true;
      workersEl.hidden = true;
    }
    const timing = [];
    if (status.elapsedSeconds != null) timing.push(`Queue running ${durationLabel(status.elapsedSeconds)}`);
    if (status.paceSecondsPerSegment) timing.push(`Recent pace ${clockLabel(status.paceSecondsPerSegment)} per segment`);
    if (status.estimatedSecondsRemaining != null) timing.push(`Rough estimate at this pace ${durationLabel(status.estimatedSecondsRemaining)} remaining`);
    else if (status.state === 'running' && !status.workers?.length) timing.push('Waiting for enough completed segments to estimate the remaining time');
    panel.querySelector('#narration-timing').textContent = timing.join(' · ');
  } catch {
    if (panel.isConnected) panel.querySelector('#narration-timing').textContent = 'Live status unavailable. Retrying automatically.';
  }
}

function renderLibrary(timeline) {
  const volumes = [...new Set(items.map(item => item.volume).filter(Boolean))];
  const featured = ['preach-the-gospel', 'the-immutability-of-god', 'compel-them-to-come-in'].map(id => byId.get(id)).find(Boolean);
  const volumeOptions = [['', 'All volumes'], ...volumes.map(n => [String(n), `Volume ${n}`]), ['supplement', 'Supplemental material']];
  const sortOptions = [
    ['audio', 'Audio available first'],
    ['printed', 'Volume order (1 → 63)'],
    ['printed-desc', 'Volume order (63 → 1)'],
    ['preached', 'Preached date (oldest)'],
    ['preached-desc', 'Preached date (newest)'],
    ['title', 'Title (A → Z)'],
    ['title-desc', 'Title (Z → A)'],
    ['shortest', 'Shortest first'],
    ['longest', 'Longest first'],
  ];
  main.innerHTML = `<div class="stack">${timeline ? '' : `<section class="hero"><div><span class="eyebrow">Charles Haddon Spurgeon · 1834–1892</span><h1>Spurgeon's<br><em>Sermons</em></h1><p>Read the New Park Street and Metropolitan Tabernacle sermons, with your place and notes always close at hand.</p><div class="actions"><a class="button primary" href="#browse">Browse all volumes ↓</a><button type="button" data-action="filter-audio">Listen to available audio</button>${featured ? `<a class="button" href="${sermonLink(featured.id)}">Read a sermon</a>` : ''}</div></div><figure class="portrait"><img src="/assets/spurgeon.jpg" width="204" height="242" alt="Historic photographic portrait of Charles Haddon Spurgeon"><figcaption>Charles Haddon Spurgeon, c. 1870s</figcaption></figure></section>${localNarration ? narrationPanel() : ''}${continueCards()}`}
      <section id="browse"><div class="heading">${timeline ? '<h1>Preaching timeline</h1>' : '<h2>The sermon library</h2>'}<small id="count" aria-live="polite"></small></div>${timeline ? '<p class="muted">Source-reported preaching dates. Entries without a confirmed date follow the dated sermons.</p>' : ''}
      <div class="filters"><label class="field search"><span>Search</span><input type="search" id="query" placeholder="Title, Scripture, or sermon number" value="${escape(selected.q)}"></label><label class="field"><span>Volume</span><select id="volume">${options(volumeOptions, selected.volume)}</select></label>${timeline ? '' : `<label class="field"><span>Order</span><select id="sort">${options(sortOptions, selected.order)}</select></label>`}</div>
      <div class="toolbar search-options"><div class="filter-checks">${localMobile ? '' : `<label><input id="audio-only" type="checkbox" ${selected.audioOnly ? 'checked' : ''}> Audio available only <span id="audio-only-count" class="muted"></span></label><label><input id="full-text" type="checkbox" ${selected.fullText ? 'checked' : ''}> Search full sermon text</label>`}</div><div class="actions"><button id="volume-download" data-action="volume-download" hidden>Save volume text offline</button><a class="button" id="volume-epub" data-action="export-epub" href="#" hidden>Download EPUB</a><a class="button" id="epub-library" href="${url('/exports/spurgeons-sermons-epub-library.zip')}" download hidden>Download EPUB library</a></div></div><p id="volume-progress" class="muted" hidden></p><div class="toolbar" id="batch-status" aria-live="polite" hidden></div><div id="results"></div><div class="toolbar" id="pagination"></div></section></div>`;
  updateAudioFilterLabels();
  searchResults(timeline);
  if (localNarration && !timeline) refreshNarration();
  document.querySelector('#audio-only')?.addEventListener('change', event => {
    selected.audioOnly = event.target.checked;
    selected.page = 0;
    searchResults(timeline);
  });
  document.querySelector('#full-text')?.addEventListener('change', event => {
    selected.fullText = event.target.checked;
    selected.page = 0;
    searchResults(timeline);
  });
  for (const [id, key, event] of [['query', 'q', 'input'], ['volume', 'volume', 'change'], ['sort', 'order', 'change']]) {
    document.querySelector(`#${id}`)?.addEventListener(event, e => { selected[key] = e.target.value; selected.page = 0; searchResults(timeline); });
  }
  if (location.hash === '#browse') document.querySelector('#browse').scrollIntoView();
}

async function renderCollection(mode, current) {
  const downloaded = mode === 'downloads' ? new Set(await listDownloads()) : new Set();
  if (current !== renderId) return;
  const noted = new Set(Object.values(personal.entries).filter(entry => entry.value && entry.key.includes('/note/')).map(entry => entry.key.split('/')[0]));
  const filters = [['all', 'All saved'], ['favorite', 'Favorites'], ['readDone', 'Read'], ['listenDone', 'Listened'], ['note', 'With notes']];
  const matches = {
    all: id => noted.has(id) || value(id, 'favorite') || value(id, 'readDone') || value(id, 'listenDone'),
    note: id => noted.has(id),
  };
  const filter = matches[myLibraryFilter] || (id => value(id, myLibraryFilter));
  const saved = items.filter(item => mode === 'downloads' ? downloaded.has(item.id) : filter(item.id));
  const controls = mode === 'saved' ? `<div class="switches" role="group" aria-label="Filter your library">${filters.map(([key, label]) => `<button type="button" data-action="saved-filter" data-filter="${key}" aria-pressed="${key === myLibraryFilter}">${label}</button>`).join('')}</div>` : '';
  const empty = mode === 'downloads' ? 'Sermons you save for offline use will appear here.' : myLibraryFilter === 'all' ? 'Favorites, completed sermons, and sermons with notes will appear here.' : 'No sermons match this filter.';
  main.innerHTML = `<div class="heading"><h1>${mode === 'downloads' ? 'Downloads' : 'My library'}</h1><small>${saved.length} ${saved.length === 1 ? 'sermon' : 'sermons'}</small></div><div class="stack">${mode === 'saved' ? continueCards() : ''}${controls}${saved.length ? `<div class="results">${saved.map(item => row(item, false, mode === 'downloads')).join('')}</div>` : `<p class="message">${empty}</p>`}</div>`;
}

function notesFor(id) {
  return Object.values(personal.entries).filter(entry => entry.key.startsWith(`${id}/note/`) && entry.value).sort((a, b) => b.changed - a.changed);
}

function currentAnchor() {
  const paragraphs = [...main.querySelectorAll('.prose [id]')];
  if (!paragraphs.length) return null;
  return (paragraphs.find(node => node.getBoundingClientRect().bottom > 90) || paragraphs.at(-1)).id;
}

function notesMarkup(id) {
  const notes = notesFor(id);
  const draftKey = `spurgeon-draft/${profileKey()}/${id}`;
  const draft = localStorage.getItem(draftKey) || '';
  return `<h2>Private notes</h2><form id="notes-form" data-draft="${escape(draftKey)}"><label class="field"><span>Note</span><textarea maxlength="6000" name="note" required placeholder="Write a note about this sermon…">${escape(draft)}</textarea></label><p><button data-action="save-note" class="primary">Save note</button></p></form>${notes.map(note => `<div class="note"><small>${note.value.conflict ? 'Conflicting edit · ' : ''}${dateString(note.changed)}${note.value.seconds !== null ? ` · ${Math.floor(note.value.seconds / 60)}:${String(Math.floor(note.value.seconds % 60)).padStart(2, '0')}` : ''}</small><p>${escape(note.value.text)}</p><div class="actions">${note.value.anchor ? `<a class="button quiet" href="${sermonLink(id, note.value.anchor)}">Go to passage</a>` : ''}${note.value.seconds !== null ? `<button class="quiet" data-action="note-play" data-seconds="${note.value.seconds}" data-id="${id}">Play here</button>` : ''}<button class="quiet" data-action="edit-note" data-key="${note.key}">Edit</button><button class="quiet" data-action="delete-note" data-key="${note.key}">Delete</button></div></div>`).join('')}`;
}

function drawNotes(id) {
  const panel = document.querySelector('#notes');
  if (!panel) return;
  panel.innerHTML = notesMarkup(id);
  const form = panel.querySelector('form');
  form.note.addEventListener('focus', () => {
    if (form.dataset.editKey || form.dataset.noteAnchor !== undefined) return;
    captureNoteLocation(form, id);
  });
  form.note.addEventListener('input', () => {
    if (!form.dataset.editKey) localStorage.setItem(form.dataset.draft, form.note.value);
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const text = form.note.value.trim();
    if (!text) return;
    const key = form.dataset.editKey || `note/${crypto.randomUUID()}`;
    const existing = value(id, key);
    form.querySelector('button').disabled = true;
    const captured = form.dataset.noteSeconds;
    const anchor = existing ? existing.anchor : (form.dataset.noteAnchor || currentAnchor());
    const seconds = existing ? existing.seconds : captured === undefined ? null : Number(captured);
    await store(id, key, { text, anchor, seconds }, form.dataset.base);
    if (!form.dataset.editKey) localStorage.removeItem(form.dataset.draft);
    drawNotes(id);
    notify('Note saved');
  });
}

function captureNoteLocation(form, id) {
  const point = playing?.id === id ? playing.recording.paragraphs?.findLast(entry => entry.seconds <= audio.currentTime) : null;
  form.dataset.noteAnchor = point?.anchor || currentAnchor() || '';
  if (playing?.id === id && Number.isFinite(audio.currentTime)) form.dataset.noteSeconds = audio.currentTime;
}

async function openSermon(id, anchor, current) {
  const item = byId.get(id);
  if (!item) { main.innerHTML = '<p class="message">Sermon unavailable. <a href="#library">Return to the library</a></p>'; return; }
  main.innerHTML = `<p class="message">Opening ${escape(item.title)}…</p>`;
  const local = await download(id);
  const [sermon, recording] = await Promise.all([
    local?.text || content(`/library/sermons/${id}.json`).catch(() => null),
    media(id, local)
  ]);
  if (current !== renderId) return;
  const edition = sermon?.edition;
  const serial = items.indexOf(item);
  const previous = items[serial - 1];
  const next = items[serial + 1];
  const favorite = Boolean(value(id, 'favorite'));
  const readDone = Boolean(value(id, 'readDone'));
  const listenDone = Boolean(value(id, 'listenDone'));
  const savedTime = recording ? resumePosition(recording, value(id, 'listen')) : 0;
  const playLabel = recording?.excerpt ? 'Hear narration preview' : savedTime > 0 ? 'Resume listening' : 'Play sermon';
  const when = sermon?.dates?.preachedOn || preachingDate(item) || (item.dateEvidence ? null : sermon?.preachedOn);
  const published = item.publishedOn ? dateString(item.publishedOn) : item.publicationYear;
  const sourceSummary = [item.scripture, when ? `Preached ${dateString(when)}` : 'Preached date unknown', published ? `Published ${published}` : '', estimatedTime(item)].filter(Boolean).map(escape).join(' · ');
  const textActions = sermon ? `<button data-action="download" data-id="${id}">${local?.text ? 'Saved offline' : 'Save text offline'}</button>
    <button data-action="export-text" data-id="${id}">Download text</button>` : '';
  const audioActions = recording ? `<button data-action="download-audio" data-id="${id}">${local?.audio && local.recording?.edition === recording.edition ? 'Audio saved offline' : 'Save audio offline'}</button>
    <button data-action="export-audio" data-id="${id}">${recording.excerpt ? 'Download preview MP3' : 'Download MP3'}</button>
    <button data-action="current-passage">Current audio passage</button>` : '';
  main.innerHTML = `<a class="button quiet" href="#library">← Library</a><header class="reader-head">
    <p class="eyebrow">${escape(volumeName(item))}${item.number != null ? ` · Sermon ${escape(issueNumber(item))}` : ''}</p>
    <h1>${escape(item.title)}</h1>
    <p class="muted">${sourceSummary}</p>
    <div class="actions">
      <button class="star" data-action="favorite" data-id="${id}" aria-label="Favorite" aria-pressed="${favorite}">${favorite ? '★' : '☆'}</button>
      <button data-action="focus-notes">Notes</button>${textActions}
    </div></header>
    ${recording ? `<section class="panel listening-panel" aria-label="Listen to this sermon">
      <div><h2>Listen</h2><p class="muted">${recording.excerpt ? 'Narration preview' : recording.draft ? 'Full sermon · AI narration draft' : 'Full sermon · AI narration'} · ${clockLabel(recording.seconds)}</p>
      <p class="muted" id="saved-audio-position">${savedTime > 0 ? `Saved position ${clockLabel(savedTime)}` : 'Your listening position saves automatically.'}</p></div>
      <div class="actions"><button class="primary" data-action="play" data-id="${id}">${playLabel}</button>${audioActions}</div>
    </section>` : ''}
    <div class="reading-grid"><article class="prose" aria-label="Sermon text">${sermon ? sermon.blocks.map(block => { const tag = { heading: 'h2', quote: 'blockquote' }[block.type] || 'p'; return `<${tag} id="${escape(block.id)}">${escape(block.text)}</${tag}>`; }).join('') : `<p class="message">The transcript is unavailable on this device. If you're online, <a href="${escape(item.source)}" target="_blank" rel="noopener">read the archive copy ↗</a>.</p>`}</article>
    <aside class="reader-side"><section class="panel"><h2>Reading settings</h2><label class="field"><span>Text size</span><select id="font-size">${options([['18','Small'],['21','Medium'],['25','Large'],['30','Extra large']], localStorage.getItem('spurgeon-font') || '21')}</select></label><p><button class="quiet" data-action="theme">◐ Change theme</button></p><div class="switches"><button data-action="readDone" data-id="${id}" aria-pressed="${readDone}">${readDone ? '✓ Read' : 'Mark read'}</button><button data-action="listenDone" data-id="${id}" aria-pressed="${listenDone}">${listenDone ? '✓ Listened' : 'Mark listened'}</button></div></section><section class="panel" id="notes"></section><section class="panel"><h2>Edition</h2><p>${escape(item.collection || 'Supplemental collection')}</p>${edition?.publisher ? `<p>${escape(edition.publisher)}</p>` : ''}<a href="${escape(item.source)}" target="_blank" rel="noopener">View transcription source ↗</a>${recording ? '<p>AI narration inspired by accounts of Spurgeon’s preaching. Audio released under CC0.</p>' : '<p class="muted">Narration is awaiting production.</p>'}</section></aside></div>
    <div class="reader-footer">${previous ? `<a class="button" href="${sermonLink(previous.id)}">← Previous sermon</a>` : ''}${next ? `<a class="button" href="${sermonLink(next.id)}">Next sermon →</a>` : ''}</div>`;
  reading = { id, sermon, recording, anchor: null, changed: false };
  drawNotes(id);
  document.querySelector('#font-size').addEventListener('change', event => {
    localStorage.setItem('spurgeon-font', event.target.value);
    applyFont();
  });
  const target = anchor || value(id, 'read')?.anchor;
  if (target) requestAnimationFrame(() => document.getElementById(target)?.scrollIntoView());
}

function applyFont() {
  const sizes = { 18: '18px', 21: '21px', 25: '25px', 30: '30px' };
  document.documentElement.style.setProperty('--reading-size', sizes[localStorage.getItem('spurgeon-font')] || '21px');
}

function saveReading() {
  if (!reading?.sermon || !reading.changed) return;
  const anchor = currentAnchor();
  if (anchor && anchor !== reading.anchor && anchor !== value(reading.id, 'read')?.anchor) {
    reading.anchor = anchor;
    store(reading.id, 'read', { anchor }).catch(() => {});
  }
  const last = main.querySelector('.prose :last-child');
  if (last && last.getBoundingClientRect().bottom < window.innerHeight * 0.84 && !reading.finished && !value(reading.id, 'readDone')) {
    reading.finished = true;
    store(reading.id, 'readDone', true).then(() => {
      const button = main.querySelector('[data-action=readDone]');
      if (button?.dataset.id === reading?.id) {
        button.setAttribute('aria-pressed', 'true');
        button.textContent = '✓ Read';
      }
    }).catch(() => {});
  }
}

async function render() {
  saveReading();
  searchGeneration++;
  document.title = "Spurgeon's Sermons";
  const current = ++renderId;
  reading = null;
  const [, directId] = /^\/sermon\/([a-z0-9-]+)\/?$/.exec(location.pathname) || [];
  const [raw, id, anchor] = (location.hash.slice(1) || (directId ? `sermon/${directId}` : 'library')).split('/');
  const page = ['timeline', 'saved', 'downloads', 'sermon', 'admin', 'leaderboard'].includes(raw) ? raw : 'library';
  document.querySelectorAll('nav a').forEach(node => node.dataset.nav === page ? node.setAttribute('aria-current','page') : node.removeAttribute('aria-current'));
  if (raw !== 'browse') {
    history.scrollRestoration = 'manual';
    window.scrollTo(0, 0);
  }
  if (page === 'sermon') {
    if (byId.has(id)) document.title = `${byId.get(id).title} · Spurgeon's Sermons`;
    await openSermon(id, anchor, current);
  } else if (page === 'admin') {
    document.title = "Admin · Spurgeon's Sermons";
    await renderAdminPage(current);
  } else if (page === 'leaderboard') {
    document.title = "Leaderboard · Spurgeon's Sermons";
    await renderLeaderboardPage(current);
  } else if (page === 'saved' || page === 'downloads') await renderCollection(page, current);
  else renderLibrary(page === 'timeline');
}

async function saveText(id) {
  const text = await download(id).then(item => item?.text) || (reading?.id === id ? reading.sermon : null) || await content(`/library/sermons/${id}.json`);
  return saveDownload(id, { text });
}

async function saveFile(blob, filename) {
  const native = window.Capacitor;
  if (native?.isNativePlatform() && native.isPluginAvailable('Filesystem') && native.isPluginAvailable('Share')) {
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    const file = await native.Plugins.Filesystem.writeFile({ path: filename, data, directory: 'CACHE' });
    await native.Plugins.Share.share({ title: filename, files: [file.uri] });
    return;
  }
  const source = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = source;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(source), 1000);
}

function exportText(sermon) {
  const text = [sermon.title, sermon.collection, sermon.scripture, ...sermon.blocks.map(block => block.text), sermon.source].filter(Boolean).join('\n\n');
  return saveFile(new Blob([text], { type: 'text/plain;charset=utf-8' }), `${sermon.id}.txt`);
}

async function fetchAudio(id, recording) {
  const response = await fetch(url(audioPath(id, recording)));
  if (!response.ok) throw new Error('Audio download failed');
  const blob = await response.blob();
  if (recording.bytes && recording.bytes !== blob.size) throw new Error('The audio download was incomplete');
  return blob;
}

async function downloadVolume() {
  if (downloadTask) { downloadTask.cancelled = true; return; }
  const target = items.filter(item => item.volume === Number(selected.volume));
  const state = downloadTask = { cancelled: false, done: 0, failed: 0 };
  const status = document.querySelector('#batch-status');
  status.hidden = false;
  status.innerHTML = '<small role="status"></small><button data-action="volume-download">Stop</button>';
  const progress = status.querySelector('small');
  let index = 0;
  async function worker() {
    while (!state.cancelled && index < target.length) {
      const item = target[index++];
      try { await saveText(item.id); state.done++; } catch { state.failed++; }
      progress.textContent = `${state.done} of ${target.length} saved${state.failed ? ` · ${state.failed} unavailable` : ''}`;
    }
  }
  try {
    await Promise.all([worker(), worker(), worker()]);
    status.querySelector('button').remove();
    notify(`${state.done} sermons saved for offline reading${state.failed ? `; ${state.failed} unavailable` : ''}`);
  } finally { downloadTask = null; }
}

async function startAudio(id, seconds) {
  const local = await download(id);
  const recording = (reading?.id === id ? reading.recording : null) || await media(id, local);
  if (!recording) { notify('Narration is awaiting production'); return; }
  if (playing?.id !== id || playing.recording.edition !== recording.edition) {
    checkpointAudio(true);
    if (playing?.blob) URL.revokeObjectURL(playing.blob);
    const blob = local?.audio && local.recording?.edition === recording.edition ? URL.createObjectURL(local.audio) : null;
    playing = { id, recording, blob };
    const saved = value(id, 'listen');
    const at = seconds ?? resumePosition(recording, saved);
    audio.src = blob || url(audioPath(id, recording));
    audio.currentTime = at;
    audio.playbackRate = Number(speed.value);
    listenSaved = at;
    document.querySelector('#player-title').textContent = `${byId.get(id).title}${recording.excerpt ? ' · Preview' : recording.draft ? ' · Draft' : ''}`;
    player.hidden = false;
    document.body.classList.add('playing');
    if ('mediaSession' in navigator && 'MediaMetadata' in window) {
      navigator.mediaSession.metadata = new MediaMetadata({ title: byId.get(id).title, artist: 'Charles Haddon Spurgeon · AI narration', album: 'Spurgeon’s Sermons' });
      for (const [action, offset] of [['seekbackward', -15], ['seekforward', 15]]) {
        try { navigator.mediaSession.setActionHandler(action, event => seekAudio(event.seekOffset ? Math.sign(offset) * event.seekOffset : offset)); } catch { /* Media Session support varies. */ }
      }
    }
  } else if (seconds !== undefined) audio.currentTime = seconds;
  await audio.play();
}

function resumePosition(recording, saved) {
  if (!saved || !Number.isFinite(saved.seconds)) return 0;
  let seconds = saved.seconds;
  if (saved.edition !== recording.edition && saved.anchor) {
    const paragraphs = recording.paragraphs || [];
    const index = paragraphs.findIndex(point => point.anchor === saved.anchor);
    if (index >= 0) {
      const start = paragraphs[index].seconds;
      const end = paragraphs[index + 1]?.seconds ?? recording.seconds;
      seconds = Math.min(start + (saved.offset || 0), end);
    }
  }
  return seconds >= recording.seconds - 1 ? 0 : Math.max(0, seconds);
}

function seekAudio(offset) {
  if (!playing || !Number.isFinite(audio.duration)) return;
  audio.currentTime = Math.max(0, Math.min(audio.duration, audio.currentTime + offset));
}

function checkSleepTimer() {
  if (!sleepDeadline) return;
  const remaining = sleepDeadline - Date.now();
  if (remaining <= 0) {
    audio.pause();
    setSleepTimer(0);
  } else {
    const status = document.querySelector('#sleep-status');
    status.textContent = `Pauses in ${Math.ceil(remaining / 60000)} min`;
    status.hidden = false;
  }
}

function setSleepTimer(minutes) {
  clearTimeout(sleepTimeout);
  sleepDeadline = minutes ? Date.now() + minutes * 60000 : 0;
  if (minutes) {
    sleepTimeout = setTimeout(checkSleepTimer, minutes * 60000);
    checkSleepTimer();
  } else {
    sleepTimer.value = '0';
    document.querySelector('#sleep-status').hidden = true;
  }
}

function checkpointAudio(force = false) {
  if (!playing || !audio.readyState || !Number.isFinite(audio.currentTime)) return;
  if (force || Math.abs(audio.currentTime - listenSaved) >= 2) {
    listenSaved = audio.currentTime;
    const point = playing.recording.paragraphs?.findLast(entry => entry.seconds <= listenSaved);
    store(playing.id, 'listen', { seconds: listenSaved, edition: playing.recording.edition,
      anchor: point?.anchor, offset: point ? listenSaved - point.seconds : undefined }).catch(() => {});
    if (force && reading?.id === playing.id) {
      const status = document.querySelector('#saved-audio-position');
      if (status && listenSaved > 0) status.textContent = `Saved position ${clockLabel(listenSaved)}`;
    }
  }
}

function markAudioPassage() {
  const point = playing && playing.id === reading?.id ? playing.recording.paragraphs?.findLast(entry => entry.seconds <= audio.currentTime) : null;
  const paragraph = point ? document.getElementById(point.anchor) : null;
  if (paragraph !== markedParagraph) {
    markedParagraph?.removeAttribute('data-playing');
    paragraph?.setAttribute('data-playing', '');
    markedParagraph = paragraph;
  }
}

function renderAccount() {
  if (localMobile) {
    accountBody.innerHTML = '<h2 id="account-title">On this device</h2><p>Progress, favorites, and notes are saved locally. Account sync will be available in the connected mobile build.</p><button data-action="export-activity">Export my library</button>';
    dialog.showModal();
    return;
  }
  const actionButtons = `<div class="actions"><button data-action="volunteer" class="primary">Volunteer your machine</button>${isAdmin ? '<button data-action="admin">Admin panel</button>' : ''}<button data-action="sync">Sync now</button><button data-action="logout">Sign out</button><button data-action="export-activity">Export my library</button><button class="quiet" data-action="delete-account">Delete account</button></div>`;
  const signIn = `<h2 id="account-title">Sync your library</h2><p class="muted">${needsSignIn ? 'Sign in again to send the changes saved on this device.' : 'Sign in to sync progress, favorites, and private notes.'}</p><form id="signin" class="stack"><label class="field"><span>Email</span><input name="email" type="email" required autocomplete="email" value="${escape(email)}"></label><label class="field"><span>Password</span><input name="password" type="password" minlength="10" maxlength="128" required autocomplete="current-password"></label><label><input name="merge" type="checkbox" checked> Include guest activity from this device</label><div class="actions"><button class="primary" name="action" value="login">Sign in</button><button name="action" value="signup">Create account</button><button type="button" class="quiet" data-action="export-activity">Export my library</button></div><p id="account-error" role="status"></p></form>`;
  accountBody.innerHTML = email && !needsSignIn ? `<h2 id="account-title">Your account</h2><p>${escape(email)}</p><p class="muted">${personal.pending.length ? `${personal.pending.length} changes waiting to sync.` : 'Your notes, favorites, and progress sync on this server.'}</p>${actionButtons}` : signIn;
  const form = document.querySelector('#signin');
  if (form) {
    form.merge.style.width = 'auto';
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const inputs = Object.fromEntries(new FormData(form));
      const buttons = [...form.querySelectorAll('button')];
      buttons.forEach(button => { button.disabled = true; });
      try {
        const result = await request(`/api/${event.submitter?.value || 'login'}`, { email: inputs.email, password: inputs.password });
        checkpointAudio(true);
        saveReading();
        reading = null;
        closeAudio();
        email = result.email;
        isAdmin = Boolean(result.isAdmin);
        needsSignIn = false;
        localStorage.setItem('spurgeon-profile', email);
        if (inputs.merge) await mergeGuest(email);
        personal = await profile(email);
        await synchronize();
        updateAccountStatus();
        dialog.close();
        await render();
      } catch (error) { document.querySelector('#account-error').textContent = error.message; }
      finally { buttons.forEach(button => { button.disabled = false; }); }
    });
  }
  if (!dialog.open) dialog.showModal();
}

async function exportActivity() {
  await synchronize();
  const saved = await profile(profileKey());
  const entries = Object.values(saved.entries).filter(entry => entry.value !== null);
  const data = JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), entries }, null, 2);
  await saveFile(new Blob([data], { type: 'application/json' }), 'spurgeons-sermons-library.json');
}

async function renderVolunteer(createdKey = null) {
  if (!email || needsSignIn) {
    accountBody.innerHTML = `<h2 id="account-title">Volunteer your machine</h2>
      <p>Help render Spurgeon's sermons on your Windows or Linux computer (GPU or CPU). Sign in or create an account so every sermon your machine finishes is linked to you.</p>
      <div class="actions"><button type="button" class="primary" data-action="account">Sign in or create account</button></div>`;
    dialog.showModal();
    return;
  }
  accountBody.innerHTML = `<h2 id="account-title">Volunteer your machine</h2><p class="muted">Loading your volunteer status…</p>`;
  dialog.showModal();
  try {
    const info = await request('/api/volunteer/status');
    const handle = (info.email || 'volunteer').split('@')[0].replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 20) || 'volunteer';
    const workerTag = createdKey ? `${handle}-${(createdKey.label || 'pc').replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 20)}` : '';
    const winCmd = createdKey ? `$env:SPURGEON_WORKER_TOKEN='${createdKey.token}'; $env:SPURGEON_WORKER_NAME='${workerTag}'; irm 'https://raw.githubusercontent.com/DWAA1660/spurgeon-sermons/main/worker/join.ps1' | iex` : '';
    const linCmd = createdKey ? `SPURGEON_WORKER_TOKEN='${createdKey.token}' SPURGEON_WORKER_NAME='${workerTag}' curl -LsSf https://raw.githubusercontent.com/DWAA1660/spurgeon-sermons/main/worker/join.sh | bash` : '';
    const keyBox = createdKey ? `<div class="volunteer-new-key">
      <strong>Personal key created for ${escape(createdKey.label)} (linked to ${escape(info.email)} — shown once):</strong>
      <label class="field"><span>Windows (PowerShell — no admin needed)</span><div class="copy-row"><input type="text" readonly value="${escape(winCmd)}"><button type="button" data-action="copy-text" data-copy="${escape(winCmd)}">Copy</button></div></label>
      <label class="field"><span>Linux (Bash — no root needed)</span><div class="copy-row"><input type="text" readonly value="${escape(linCmd)}"><button type="button" data-action="copy-text" data-copy="${escape(linCmd)}">Copy</button></div></label>
      <div class="actions"><button type="button" data-action="download-colab" data-token="${escape(createdKey.token)}" data-label="${escape(createdKey.label)}">Download linked Colab (.ipynb)</button></div>
      <p class="muted">Prefer a Windows file? Copy token <code>${escape(createdKey.token)}</code> and run <a href="https://raw.githubusercontent.com/DWAA1660/spurgeon-sermons/main/worker/SpurgeonWorker.bat" download>SpurgeonWorker.bat</a>.</p>
    </div>` : '';
    const keyList = info.keys.length ? `<div class="volunteer-keys"><h3>Your linked machines</h3>${info.keys.map(k => `<div class="volunteer-key-row"><div><strong>${escape(k.label)}</strong><small class="muted">${k.sermons_done} ${k.sermons_done === 1 ? 'sermon' : 'sermons'} rendered · Created ${dateString(k.created_at)}${k.last_seen_at ? ` · Last active ${dateString(k.last_seen_at)}` : ''}</small></div><button type="button" class="quiet" data-action="revoke-volunteer" data-id="${k.id}">Revoke</button></div>`).join('')}</div>` : '';
    accountBody.innerHTML = `<div class="stack">
      <div><h2 id="account-title">Volunteer your machine</h2><p class="muted">Signed in as <strong>${escape(info.email)}</strong> · <strong>${info.sermonsDone.toLocaleString()}</strong> ${info.sermonsDone === 1 ? 'sermon' : 'sermons'} contributed${(info.paidSermons || info.unpaidSermons) ? ` · <strong>${(info.paidSermons || 0).toLocaleString()}</strong> paid · <strong>${(info.unpaidSermons || 0).toLocaleString()}</strong> unpaid` : ''}</p></div>
      ${keyBox}
      <div class="volunteer-section">
        <h3>Option 1: Google Colab (Easiest — Free or Pro GPU)</h3>
        <ol class="volunteer-steps">
          <li>Click the button below to automatically create a personal key linked to <strong>${escape(info.email)}</strong> and download your ready-to-run <code>.ipynb</code> file (no token pasting needed).</li>
          <li>Open <a href="https://colab.research.google.com/" target="_blank" rel="noopener">colab.research.google.com</a> → click <strong>Upload</strong> and select the downloaded <code>.ipynb</code> file.</li>
          <li>Click <strong>Runtime → Change runtime type → GPU</strong> (T4, L4, or A100), then click <strong>Runtime → Run all</strong>. Every finished sermon is automatically credited to your account.</li>
        </ol>
        <div class="actions"><button type="button" class="primary" data-action="quick-colab">Download Account-Linked Colab (.ipynb)</button></div>
      </div>
      <div class="volunteer-section">
        <h3>Option 2: Your Windows or Linux PC</h3>
        <p class="muted">Needs a 6+ GiB NVIDIA GPU or 10+ GiB RAM. Runs at low priority in the background. Enter a name below to generate your linked command:</p>
        <form id="volunteer-form" class="volunteer-form"><label class="field"><span>Machine name</span><input name="label" maxlength="64" placeholder="e.g. Home PC or Gaming GPU" required></label><button type="submit">Generate linked PC command</button></form>
      </div>
      ${keyList}
    </div>`;
    document.querySelector('#volunteer-form')?.addEventListener('submit', async event => {
      event.preventDefault();
      const label = new FormData(event.target).get('label');
      const created = await request('/api/volunteer/token', { label });
      await renderVolunteer(created);
    });
  } catch (error) {
    accountBody.innerHTML = `<h2 id="account-title">Volunteer your machine</h2><p class="message">${escape(error.message || 'Unable to load volunteer status.')}</p>`;
  }
}

function buildLinkedColabNotebook(token, label, ownerEmail = email) {
  const handle = (ownerEmail || 'colab').split('@')[0].replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 18) || 'colab';
  const suffix = (token || '').slice(-4);
  const safeLabel = suffix ? `${handle}-colab-${suffix}` : `${handle}-colab`;
  return JSON.stringify({
    nbformat: 4,
    nbformat_minor: 0,
    metadata: {
      colab: { provenance: [], gpuType: 'A100' },
      kernelspec: { name: 'python3', display_name: 'Python 3' },
      accelerator: 'GPU',
    },
    cells: [
      {
        cell_type: 'markdown',
        metadata: {},
        source: [
          `# Spurgeon's Sermons — Linked Colab GPU Worker (${label || 'Volunteer'})\n\n`,
          'This notebook is pre-linked to your account on `https://spurgeon.faithcentral.app`.\n',
          '1. Select **Runtime → Change runtime type → GPU** (T4, L4, or A100).\n',
          '2. Click **Runtime → Run all**. (Keep this file private — it contains your personal volunteer key, which you can revoke anytime on the website.)\n',
          '\nHalf of each GPU\'s worker slots repair queued paragraphs in published audio first (each take is checked with Whisper before upload), and render new sermons whenever that queue is empty. Set `SPURGEON_PATCH_WORKERS=0` to only render new sermons.\n',
        ],
      },
      {
        cell_type: 'code',
        execution_count: null,
        metadata: {},
        outputs: [],
        source: [
          '# Cell 1: Clone repo and install Qwen3-TTS dependencies\n',
          '!rm -rf /content/spurgeon-sermons\n',
          '!git clone --depth 1 https://github.com/DWAA1660/spurgeon-sermons.git /content/spurgeon-sermons\n',
          '!pip uninstall -y -q qwen-tts-hf >/dev/null 2>&1 || true\n',
          '!pip install -q -r /content/spurgeon-sermons/requirements-audio.txt faster-qwen3-tts==0.3.2\n',
          '!nvidia-smi --query-gpu=name,memory.total --format=csv,noheader\n',
        ],
      },
      {
        cell_type: 'code',
        execution_count: null,
        metadata: {},
        outputs: [],
        source: [
          '# Cell 2: Launch optimized multi-worker GPU runner linked to your account (CUDA MPS + auto-restart + 30s dashboard)\n',
          'import os, subprocess\n\n',
          "subprocess.run(['git', '-C', '/content/spurgeon-sermons', 'pull', '--ff-only'], check=False)\n",
          `os.environ['SPURGEON_WORKER_TOKEN'] = ${JSON.stringify(token)}\n`,
          `os.environ['SPURGEON_WORKER_PREFIX'] = ${JSON.stringify(safeLabel)}\n`,
          '!python -u /content/spurgeon-sermons/colab/runner.py\n',
        ],
      },
    ],
  }, null, 2);
}

async function renderLeaderboardPage(current = renderId) {
  if (dialog.open) dialog.close();
  main.innerHTML = `<div class="stack"><div class="heading"><div><a class="button quiet" href="#library">← Library</a><h1>Volunteer leaderboard</h1></div></div><p class="message">Loading top contributors…</p></div>`;
  try {
    const data = await request('/api/leaderboard');
    if (current !== renderId) return;
    const medal = rank => rank === 1 ? '🥇' : rank === 2 ? '🥈' : rank === 3 ? '🥉' : `#${rank}`;
    const rows = data.contributors.length
      ? `<div class="volunteer-keys">${data.contributors.map(c => `<div class="volunteer-key-row"><div><strong>${medal(c.rank)} ${escape(c.name)}</strong>${c.lastSeenAt ? `<small class="muted">Last active ${dateString(c.lastSeenAt)}</small>` : ''}</div><strong>${c.sermonsDone.toLocaleString()} ${c.sermonsDone === 1 ? 'sermon' : 'sermons'}</strong></div>`).join('')}</div>`
      : '<p class="muted">No volunteer sermons rendered yet — be the first to contribute!</p>';
    main.innerHTML = `<div class="stack">
      <div class="heading"><div><a class="button quiet" href="#library">← Library</a><h1>Volunteer leaderboard</h1></div><div class="actions"><button type="button" class="primary" data-action="volunteer">Volunteer your machine →</button></div></div>
      <section class="panel">
        <div class="narration-heading"><h2>Top contributors</h2><small class="muted">${data.totalVolunteerSermons.toLocaleString()} sermons rendered by ${data.contributors.length.toLocaleString()} ${data.contributors.length === 1 ? 'volunteer' : 'volunteers'}</small></div>
        ${rows}
      </section>
    </div>`;
  } catch (error) {
    if (current !== renderId) return;
    main.innerHTML = `<div class="stack"><div class="heading"><div><a class="button quiet" href="#library">← Library</a><h1>Volunteer leaderboard</h1></div></div><p class="message">${escape(error.message || 'Unable to load leaderboard.')}</p></div>`;
  }
}

let gapRepairTimer = null;
let adminVerifyTimer = null;
const adminVerifyUi = {
  filter: 'issues',
  search: '',
  backupFilter: '',
  expanded: new Set(),
  form: {
    mode: 'fast',
    slugs: '',
    minGap: '2.0',
    thresholdDb: '-38',
    minWpm: '95',
    maxWpm: '225',
    model: 'small.en',
    device: 'cpu',
    beamSize: '3',
    shard: '',
    skipHashes: false,
    resume: true,
    autoBackup: true,
  },
  compare: null, // { slug, backupId, source: 'current'|'backup', startSec: 0, label: '' }
  lastReport: null,
  lastBackups: { backups: [], totalCount: 0, totalBytes: 0 },
};

function fmtBytes(n) {
  const b = Number(n || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtSec(sec) {
  const s = Math.max(0, Math.round(Number(sec || 0)));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m >= 60
    ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(r).padStart(2, '0')}`
    : `${m}:${String(r).padStart(2, '0')}`;
}

function captureVerifyForm() {
  const f = adminVerifyUi.form;
  const g = (sel) => document.querySelector(sel);
  if (g('#verify-mode-input')) f.mode = g('#verify-mode-input').value;
  if (g('#verify-slugs-input')) f.slugs = g('#verify-slugs-input').value;
  if (g('#verify-mingap-input')) f.minGap = g('#verify-mingap-input').value;
  if (g('#verify-db-input')) f.thresholdDb = g('#verify-db-input').value;
  if (g('#verify-minwpm-input')) f.minWpm = g('#verify-minwpm-input').value;
  if (g('#verify-maxwpm-input')) f.maxWpm = g('#verify-maxwpm-input').value;
  if (g('#verify-model-input')) f.model = g('#verify-model-input').value;
  if (g('#verify-device-input')) f.device = g('#verify-device-input').value;
  if (g('#verify-beam-input')) f.beamSize = g('#verify-beam-input').value;
  if (g('#verify-shard-input')) f.shard = g('#verify-shard-input').value;
  if (g('#verify-skiphashes-input')) f.skipHashes = g('#verify-skiphashes-input').checked;
  if (g('#verify-resume-input')) f.resume = g('#verify-resume-input').checked;
  if (g('#verify-autobackup-input')) f.autoBackup = g('#verify-autobackup-input').checked;
}

function renderComparePlayer() {
  const c = adminVerifyUi.compare;
  if (!c) return '';
  const slugBackups = (adminVerifyUi.lastBackups?.backups || []).filter(b => b.slug === c.slug);
  const activeBackupId = c.backupId || slugBackups[0]?.id || '';
  const cacheBust = Date.now();
  const srcUrl = c.source === 'backup' && activeBackupId
    ? url(`/api/admin/backups/${encodeURIComponent(c.slug)}/${encodeURIComponent(activeBackupId)}/audio.mp3?t=${cacheBust}`)
    : url(`/api/admin/audio/${encodeURIComponent(c.slug)}.mp3?t=${cacheBust}`);
  const activeLabel = c.source === 'backup' && activeBackupId
    ? `Backup (${escape(activeBackupId)})`
    : 'Current (live)';
  return `<div class="verify-compare" id="verify-compare-player">
    <div class="verify-compare-head">
      <div><strong>A/B Audio Test:</strong> <a href="#sermon/${encodeURIComponent(c.slug)}">${escape(c.slug)}</a> <span class="muted">· Playing: ${activeLabel}${c.startSec > 0 ? ` @ ${fmtSec(c.startSec)}` : ''}</span></div>
      <div class="actions">
        <button type="button" class="${c.source === 'current' ? 'primary' : 'quiet'}" data-action="admin-compare-switch" data-source="current">Current (live)</button>
        ${slugBackups.length
          ? `<button type="button" class="${c.source === 'backup' ? 'primary' : 'quiet'}" data-action="admin-compare-switch" data-source="backup" data-backup-id="${escape(activeBackupId)}">Backup (before)</button>
             <select id="verify-compare-backup-select" aria-label="Choose backup version">
               ${slugBackups.map(b => `<option value="${escape(b.id)}" ${b.id === activeBackupId ? 'selected' : ''}>${escape(b.reason)} · ${new Date(b.createdAt).toLocaleString()} (${fmtSec(b.seconds)})</option>`).join('')}
             </select>
             <button type="button" class="quiet" data-action="admin-backup-restore" data-id="${escape(c.slug)}" data-backup-id="${escape(activeBackupId)}">Restore this backup</button>`
          : `<span class="muted" style="font-size:12px">No backup yet</span>`}
        <button type="button" class="quiet" data-action="admin-compare-close">Close</button>
      </div>
    </div>
    <audio id="verify-compare-audio" controls preload="metadata" src="${srcUrl}" data-start-sec="${c.startSec || 0}"></audio>
  </div>`;
}

function wireCompareAudio() {
  const el = document.querySelector('#verify-compare-audio');
  if (!el) return;
  const startSec = Number(el.dataset.startSec || 0);
  if (startSec > 0) {
    el.addEventListener('loadedmetadata', () => {
      try { el.currentTime = Math.min(startSec, Math.max(0, el.duration - 0.5)); } catch {}
      el.play().catch(() => {});
    }, { once: true });
  }
  const sel = document.querySelector('#verify-compare-backup-select');
  if (sel) {
    sel.addEventListener('change', () => {
      if (!adminVerifyUi.compare) return;
      adminVerifyUi.compare.backupId = sel.value;
      adminVerifyUi.compare.source = 'backup';
      adminVerifyUi.compare.startSec = el.currentTime || 0;
      const host = document.querySelector('#verify-compare-player');
      if (host) {
        host.outerHTML = renderComparePlayer();
        wireCompareAudio();
      }
    });
  }
}

function issueSummaryChips(r) {
  const chips = [];
  if (r.gapCount > 0) chips.push(`<span class="v-chip v-chip-warn">${r.gapCount} gap${r.gapCount === 1 ? '' : 's'} (max ${r.maxGap}s)</span>`);
  const wf = r.whisperFindings || [];
  const repCount = wf.filter(f => (f.categories || []).includes('repetition')).length;
  const tailCount = wf.filter(f => (f.categories || []).includes('cut_off_tail')).length;
  const missCount = wf.filter(f => (f.categories || []).includes('missing_phrase') || (f.categories || []).includes('empty_transcript')).length;
  const critCount = wf.filter(f => (f.categories || []).includes('critical_word_mismatch')).length;
  if (repCount) chips.push(`<span class="v-chip v-chip-fail">${repCount} repeat${repCount === 1 ? '' : 's'}</span>`);
  if (tailCount) chips.push(`<span class="v-chip v-chip-fail">${tailCount} cut-off</span>`);
  if (missCount) chips.push(`<span class="v-chip v-chip-fail">${missCount} missing</span>`);
  if (critCount) chips.push(`<span class="v-chip v-chip-fail">${critCount} word flip</span>`);
  if (r.flaggedParagraphs?.length) chips.push(`<span class="v-chip v-chip-warn">${r.flaggedParagraphs.length} DSP para</span>`);
  for (const it of r.issues || []) {
    if (['audio_hash_mismatch', 'source_hash_mismatch', 'duration_mismatch', 'corrupt_mp3', 'missing_mp3', 'missing_json', 'missing_paragraph_anchors', 'bad_paragraph_timestamps', 'clipping', 'nearly_silent_audio'].includes(it.type)) {
      chips.push(`<span class="v-chip v-chip-fail">${escape(it.type.replaceAll('_', ' '))}</span>`);
    }
  }
  if (!chips.length && r.status === 'pass') chips.push(`<span class="v-chip v-chip-pass">${r.tier === 'whisper' ? 'Verified (Whisper)' : 'Clean (DSP)'}</span>`);
  return chips.join(' ');
}

function renderVerifyResults(report, backupsInfo, patchRunning) {
  const items = report?.items || [];
  const backupsBySlug = new Map();
  for (const b of backupsInfo?.backups || []) {
    if (!backupsBySlug.has(b.slug)) backupsBySlug.set(b.slug, []);
    backupsBySlug.get(b.slug).push(b);
  }
  const s = report?.summary || { total: 0, pass: 0, warn: 0, fail: 0, gaps: 0, repetitions: 0, cutoffs: 0, whisperChecked: 0 };
  const filters = [
    ['issues', `Issues (${(s.fail || 0) + (s.warn || 0)})`],
    ['fail', `FAIL (${s.fail || 0})`],
    ['warn', `WARN (${s.warn || 0})`],
    ['gaps', `Gaps (${s.gaps || 0})`],
    ['repetitions', `Repeats (${s.repetitions || 0})`],
    ['cutoffs', `Cut-offs (${s.cutoffs || 0})`],
    ['whisper', `Whisper (${s.whisperChecked || 0})`],
    ['pass', `PASS (${s.pass || 0})`],
    ['all', `All (${s.total || 0})`],
  ];
  const gapSlugs = items.filter(r => r.gapCount > 0).map(r => r.slug);
  const patchItems = items
    .map(r => ({ slug: r.slug, anchors: [...new Set([...(r.patchAnchors || []), ...(r.flaggedAnchors || [])])] }))
    .filter(x => x.anchors.length);

  const rowsHtml = items.length
    ? items.map(r => {
        const isOpen = adminVerifyUi.expanded.has(r.slug);
        const slugBackups = backupsBySlug.get(r.slug) || [];
        const allAnchors = [...new Set([...(r.patchAnchors || []), ...(r.flaggedAnchors || [])])];
        const gapIssue = (r.issues || []).find(it => it.type === 'silence_gaps');
        const detailHtml = isOpen
          ? `<div class="verify-row-detail">
              ${gapIssue?.gaps?.length ? `<div class="verify-sub"><strong>Silence gaps (${gapIssue.gaps.length})</strong><div class="verify-mini-list">${gapIssue.gaps.slice(0, 30).map(g => `<div class="verify-mini-row"><span>${fmtSec(g.start)} → ${fmtSec(g.end)} (${g.duration}s)</span><button type="button" class="quiet" data-action="admin-compare-play" data-id="${escape(r.slug)}" data-start="${Math.max(0, g.start - 1.5)}">▶ Play</button></div>`).join('')}</div></div>` : ''}
              ${r.flaggedParagraphs?.length ? `<div class="verify-sub"><strong>DSP-flagged paragraphs (${r.flaggedParagraphs.length})</strong><div class="verify-mini-list">${r.flaggedParagraphs.map(p => `<div class="verify-mini-row"><span><strong>${escape(p.anchor)}</strong> · ${escape(p.reasons.join(', '))} · ${p.wpm} WPM · ${p.words}w · ${p.activeSeconds}s active / ${p.silentSeconds}s silent</span><button type="button" class="quiet" data-action="admin-compare-play" data-id="${escape(r.slug)}" data-start="${Math.max(0, p.start - 0.5)}">▶ Play</button></div>`).join('')}</div></div>` : ''}
              ${r.whisperFindings?.length ? `<div class="verify-sub"><strong>Whisper findings (${r.whisperFindings.length})</strong><div class="verify-mini-list">${r.whisperFindings.map(f => `<div class="verify-whisper-card">
                <div class="verify-mini-row"><span><strong>${escape(f.anchor)}</strong> · <span class="v-chip v-chip-fail">${escape((f.categories || []).join(', '))}</span> · match ${Math.round((f.ratio ?? 1) * 100)}%</span><button type="button" class="quiet" data-action="admin-compare-play" data-id="${escape(r.slug)}" data-start="${Math.max(0, f.start - 0.5)}">▶ Play</button></div>
                ${f.repetitions?.length ? `<div class="verify-diff-line"><strong>Repeated:</strong> ${f.repetitions.map(rep => `"${escape(rep.phrase)}" ×${rep.count} (expected ${rep.expectedCount})`).join('; ')}</div>` : ''}
                ${f.criticalFlips?.length ? `<div class="verify-diff-line"><strong>Critical word flip:</strong> ${f.criticalFlips.map(cf => `${escape(cf.words.join('/'))} (exp: "${escape(cf.expected)}" vs heard: "${escape(cf.heard)}")`).join('; ')}</div>` : ''}
                <div class="verify-diff-grid"><div><small class="muted">Expected</small><p>${escape(f.expected || '')}</p></div><div><small class="muted">Heard (Whisper)</small><p>${escape(f.heard || '(empty)')}</p></div></div>
              </div>`).join('')}</div></div>` : ''}
              ${(r.issues || []).filter(it => it.type !== 'silence_gaps' && it.type !== 'flagged_paragraphs_dsp').length
                ? `<div class="verify-sub"><strong>Integrity / technical issues</strong><pre class="gap-repair-log">${escape(JSON.stringify((r.issues || []).filter(it => it.type !== 'silence_gaps' && it.type !== 'flagged_paragraphs_dsp'), null, 2))}</pre></div>`
                : ''}
              ${slugBackups.length ? `<div class="verify-sub"><small class="muted">Backups for this sermon: ${slugBackups.length} (latest: ${escape(slugBackups[0].reason)} · ${new Date(slugBackups[0].createdAt).toLocaleString()})</small></div>` : ''}
            </div>`
          : '';
        return `<div class="verify-row verify-row-${escape(r.status)}">
          <div class="verify-row-main">
            <div class="verify-row-info">
              <span class="v-status v-status-${escape(r.status)}">${escape(r.status.toUpperCase())}</span>
              <a href="#sermon/${encodeURIComponent(r.slug)}"><strong>${escape(r.slug)}</strong></a>
              <small class="muted">${fmtSec(r.seconds || 0)}${slugBackups.length ? ` · ${slugBackups.length} backup${slugBackups.length === 1 ? '' : 's'}` : ''}</small>
              <div class="verify-chips">${issueSummaryChips(r)}</div>
            </div>
            <div class="actions verify-row-actions">
              <button type="button" class="quiet" data-action="admin-verify-toggle" data-id="${escape(r.slug)}">${isOpen ? 'Hide' : 'Details'}</button>
              <button type="button" class="quiet" data-action="admin-compare-play" data-id="${escape(r.slug)}" data-start="0">A/B Play</button>
              <button type="button" class="quiet" data-action="admin-verify-one-fast" data-id="${escape(r.slug)}">Re-check</button>
              <button type="button" class="quiet" data-action="admin-verify-one-whisper" data-id="${escape(r.slug)}">Whisper</button>
              ${r.gapCount > 0 ? `<button type="button" data-action="admin-gap-fix-one" data-id="${escape(r.slug)}">Fix gaps</button>` : ''}
              ${allAnchors.length ? `<button type="button" data-action="admin-patch-sermon" data-id="${escape(r.slug)}" data-anchors="${escape(allAnchors.join(','))}">Patch (${allAnchors.length})</button>` : ''}
              <button type="button" class="quiet" data-action="admin-backup-create-one" data-id="${escape(r.slug)}">Backup</button>
              <button type="button" class="quiet" data-action="admin-requeue-sermon" data-id="${escape(r.slug)}">Re-queue</button>
            </div>
          </div>
          ${detailHtml}
        </div>`;
      }).join('')
    : `<p class="muted" style="margin-top:8px">${s.total ? 'No sermons match this filter.' : 'No verification results yet. Click "Run verification" above to scan.'}</p>`;

  return `<div class="verify-results-wrap" id="verify-results-wrap">
    <div class="verify-filter-bar">
      <div class="switches">${filters.map(([key, label]) => `<button type="button" class="quiet" data-action="admin-verify-filter" data-filter="${key}" aria-pressed="${adminVerifyUi.filter === key}">${label}</button>`).join('')}</div>
      <input id="verify-search-input" type="search" placeholder="Filter by slug…" value="${escape(adminVerifyUi.search)}">
    </div>
    ${(gapSlugs.length || patchItems.length) ? `<div class="actions" style="margin:8px 0">
      ${gapSlugs.length ? `<button type="button" data-action="admin-gap-fix-batch" data-slugs="${escape(gapSlugs.join(','))}">Fix gaps on ${gapSlugs.length} shown</button>` : ''}
      ${patchItems.length ? `<button type="button" class="primary" data-action="admin-patch-all" data-items="${escape(JSON.stringify(patchItems))}">Patch paragraphs on ${patchItems.length} shown</button>` : ''}
    </div>` : ''}
    <div class="verify-list">${rowsHtml}</div>
  </div>`;
}

function renderVerifySection(verify, backupSummary, patchStatus = null) {
  adminVerifyUi.patchRunning = Boolean(patchStatus?.running);
  const f = adminVerifyUi.form;
  const s = verify?.summary || { total: 0, pass: 0, warn: 0, fail: 0, gaps: 0, repetitions: 0, cutoffs: 0, dspFlaggedParagraphs: 0, whisperChecked: 0 };
  const caps = verify?.capabilities || {};
  const pct = verify?.total ? Math.round((verify.processed / verify.total) * 100) : 0;
  const statusBadge = verify?.running
    ? `<span class="badge-owed">${escape(verify.mode)}… ${verify.processed} / ${verify.total} (${pct}%)</span>`
    : (s.fail > 0 ? `<span class="badge-owed">${s.fail} FAIL · ${s.warn} WARN</span>` : s.total > 0 ? `<span class="badge-paid">${s.pass} / ${s.total} PASS</span>` : '<span class="muted">Not run yet</span>');

  const capsHtml = caps.fasterWhisper
    ? `<span class="v-chip v-chip-pass">Whisper ready (${caps.cuda ? 'CUDA GPU' : 'CPU'})</span>`
    : `<span class="v-chip v-chip-warn">Whisper not installed on server (Tier 1 DSP ready; install: pip install faster-whisper numpy imageio-ffmpeg)</span>`;

  const progressHtml = (verify?.running || verify?.finishedAt)
    ? `<div class="gap-repair-progress">
        <div class="narration-worker-row">
          <strong>${verify.running ? `Verifying (${escape(verify.mode)}): ${escape(verify.currentSlug || 'starting…')}` : `Last verification finished (${escape(verify.mode || 'fast')})`}</strong>
          <span>${verify.processed} / ${verify.total} (${pct}%)</span>
        </div>
        <progress max="${Math.max(1, verify.total || 1)}" value="${verify.processed || 0}"></progress>
        ${verify.lastError ? `<small style="color:var(--accent-deep)">Error: ${escape(verify.lastError)}</small>` : ''}
      </div>`
    : '';

  const logHtml = verify?.recentLog?.length
    ? `<details class="gap-repair-details" ${verify.running ? 'open' : ''}><summary>Verification log (${verify.recentLog.length})</summary><pre class="gap-repair-log">${escape(verify.recentLog.join('\n'))}</pre></details>`
    : '';

  return `<section class="panel" id="admin-verify">
    <div class="narration-heading"><h2>Full sermon verification suite</h2><div class="actions" style="gap:8px;align-items:center">${capsHtml}${statusBadge}</div></div>
    <p class="muted">Checks every finished MP3 for <strong>(1) long silence gaps</strong>, <strong>(2) missing/cut-off paragraphs</strong>, <strong>(3) repeated words/loops</strong>, plus hashes, duration, clipping, and timestamps. All fixes automatically create backups first so you can A/B test and restore anytime.</p>

    <div class="admin-stats verify-stats">
      <div class="admin-stat"><strong>${s.total.toLocaleString()}</strong><span>Checked</span></div>
      <div class="admin-stat"><strong>${s.pass.toLocaleString()}</strong><span>PASS</span></div>
      <div class="admin-stat${s.warn ? ' admin-stat-owed' : ''}"><strong>${s.warn.toLocaleString()}</strong><span>WARN</span></div>
      <div class="admin-stat${s.fail ? ' admin-stat-owed' : ''}"><strong>${s.fail.toLocaleString()}</strong><span>FAIL</span></div>
      <div class="admin-stat"><strong>${s.gaps.toLocaleString()}</strong><span>With gaps</span></div>
      <div class="admin-stat"><strong>${s.repetitions.toLocaleString()}</strong><span>Repeats</span></div>
      <div class="admin-stat"><strong>${s.cutoffs.toLocaleString()}</strong><span>Cut-offs</span></div>
      <div class="admin-stat"><strong>${(backupSummary?.totalCount || 0).toLocaleString()}</strong><span>Backups (${fmtBytes(backupSummary?.totalBytes || 0)})</span></div>
    </div>

    <div class="verify-controls">
      <label class="gap-repair-field"><span>Mode</span>
        <select id="verify-mode-input" ${verify?.running ? 'disabled' : ''}>
          <option value="fast" ${f.mode === 'fast' ? 'selected' : ''}>Fast scan (Tier 1: integrity, gaps, WPM)</option>
          <option value="whisper-targeted" ${f.mode === 'whisper-targeted' ? 'selected' : ''}>Whisper targeted (flagged paragraphs only)</option>
          <option value="whisper" ${f.mode === 'whisper' ? 'selected' : ''}>Whisper full (Tier 2: repeats, cut-offs, diffs)</option>
        </select>
      </label>
      <label class="gap-repair-field gap-repair-slug"><span>Slug(s) (blank = all, comma-separated)</span><input id="verify-slugs-input" type="text" placeholder="e.g. the-remembrance-of-christ" value="${escape(f.slugs)}" ${verify?.running ? 'disabled' : ''}></label>
      <label class="gap-repair-field"><span>Min gap (s)</span><input id="verify-mingap-input" type="number" step="0.1" min="1.2" max="10" value="${escape(f.minGap)}" ${verify?.running ? 'disabled' : ''}></label>
      <label class="gap-repair-field"><span>Silence dB</span><input id="verify-db-input" type="number" step="1" min="-60" max="-15" value="${escape(f.thresholdDb)}" ${verify?.running ? 'disabled' : ''}></label>
      <label class="gap-repair-field"><span>Min WPM</span><input id="verify-minwpm-input" type="number" step="5" min="40" max="150" value="${escape(f.minWpm)}" ${verify?.running ? 'disabled' : ''}></label>
      <label class="gap-repair-field"><span>Max WPM</span><input id="verify-maxwpm-input" type="number" step="5" min="160" max="350" value="${escape(f.maxWpm)}" ${verify?.running ? 'disabled' : ''}></label>
    </div>

    <details class="gap-repair-details">
      <summary>Whisper &amp; advanced options</summary>
      <div class="verify-controls" style="margin-top:8px">
        <label class="gap-repair-field"><span>Whisper model</span>
          <select id="verify-model-input" ${verify?.running ? 'disabled' : ''}>
            ${['tiny.en', 'base.en', 'small.en', 'medium.en', 'distil-large-v3', 'large-v3-turbo'].map(m => `<option value="${m}" ${f.model === m ? 'selected' : ''}>${m}</option>`).join('')}
          </select>
        </label>
        <label class="gap-repair-field"><span>Device</span>
          <select id="verify-device-input" ${verify?.running ? 'disabled' : ''}>
            <option value="cpu" ${f.device === 'cpu' ? 'selected' : ''}>CPU</option>
            <option value="cuda" ${f.device === 'cuda' ? 'selected' : ''}>CUDA GPU</option>
          </select>
        </label>
        <label class="gap-repair-field"><span>Beam size</span><input id="verify-beam-input" type="number" min="1" max="8" value="${escape(f.beamSize)}" ${verify?.running ? 'disabled' : ''}></label>
        <label class="gap-repair-field"><span>Shard (optional)</span><input id="verify-shard-input" type="text" placeholder="e.g. 1/4" value="${escape(f.shard)}" ${verify?.running ? 'disabled' : ''}></label>
        <div class="filter-checks">
          <label><input id="verify-skiphashes-input" type="checkbox" ${f.skipHashes ? 'checked' : ''} ${verify?.running ? 'disabled' : ''}> Skip SHA-256</label>
          <label><input id="verify-resume-input" type="checkbox" ${f.resume ? 'checked' : ''} ${verify?.running ? 'disabled' : ''}> Resume checkpoint</label>
          <label><input id="verify-autobackup-input" type="checkbox" ${f.autoBackup ? 'checked' : ''}> Auto-backup before fixes</label>
        </div>
      </div>
    </details>

    <div class="actions" style="margin-top:10px">
      ${verify?.running
        ? `<button type="button" class="primary" data-action="admin-verify-cancel" ${verify.cancelRequested ? 'disabled' : ''}>${verify.cancelRequested ? 'Cancelling…' : 'Cancel verification'}</button>`
        : `<button type="button" class="primary" data-action="admin-verify-start">Run verification</button>
           <button type="button" data-action="admin-verify-recheck-failed" ${(s.fail + s.warn) ? '' : 'disabled'}>Re-verify failed/warn</button>`}
      <a class="button quiet" href="${escape(url('/api/admin/verify/export?format=report'))}" download="verification-report.json">Export report</a>
      <a class="button quiet" href="${escape(url('/api/admin/verify/export?format=patch-queue'))}" download="patch-queue.json">Export patch queue</a>
      <button type="button" class="quiet" data-action="admin-verify-clear" ${s.total && !verify?.running ? '' : 'disabled'}>Clear report</button>
    </div>

    ${progressHtml}
    ${logHtml}
    ${renderComparePlayer()}
    ${renderVerifyResults(adminVerifyUi.lastReport, adminVerifyUi.lastBackups, Boolean(patchStatus?.running))}
  </section>`;
}

function renderBackupsSection(backupsInfo) {
  const all = backupsInfo?.backups || [];
  const q = adminVerifyUi.backupFilter.trim().toLowerCase();
  const list = q ? all.filter(b => b.slug.toLowerCase().includes(q) || b.reason.toLowerCase().includes(q)) : all;
  return `<section class="panel" id="admin-backups">
    <div class="narration-heading"><h2>Audio backups &amp; restore (${backupsInfo?.totalCount || 0})</h2><span class="muted">Disk used: <strong>${fmtBytes(backupsInfo?.totalBytes || 0)}</strong></span></div>
    <p class="muted">Backups are saved automatically before gap repairs, paragraph patches, re-queues, and restores. Use A/B Play to compare any backup against the live file before keeping or restoring.</p>
    <div class="verify-controls">
      <label class="gap-repair-field gap-repair-slug"><span>Manual backup slug</span><input id="backup-slug-input" type="text" placeholder="the-remembrance-of-christ"></label>
      <label class="gap-repair-field"><span>Label</span><input id="backup-reason-input" type="text" value="manual"></label>
      <button type="button" data-action="admin-backup-create">Create backup</button>
      <label class="gap-repair-field"><span>Filter backups</span><input id="backup-filter-input" type="search" placeholder="Search slug or reason…" value="${escape(adminVerifyUi.backupFilter)}"></label>
      <button type="button" class="quiet" data-action="admin-backup-prune" ${all.length ? '' : 'disabled'}>Prune (keep latest 1/sermon)</button>
    </div>
    ${list.length
      ? `<div class="gap-repair-list" style="max-height:280px;margin-top:10px">${list.slice(0, 150).map(b => `<div class="gap-repair-row">
          <div><a href="#sermon/${encodeURIComponent(b.slug)}"><strong>${escape(b.slug)}</strong></a> <span class="v-chip">${escape(b.reason)}</span> <small class="muted">${new Date(b.createdAt).toLocaleString()} · ${fmtSec(b.seconds)} · ${fmtBytes(b.bytes)}${b.audioHash ? ` · ${escape(b.audioHash.slice(0, 8))}` : ''}</small></div>
          <div class="actions">
            <button type="button" class="quiet" data-action="admin-compare-play-backup" data-id="${escape(b.slug)}" data-backup-id="${escape(b.id)}">A/B Play</button>
            <button type="button" data-action="admin-backup-restore" data-id="${escape(b.slug)}" data-backup-id="${escape(b.id)}">Restore</button>
            <button type="button" class="quiet" data-action="admin-backup-delete" data-id="${escape(b.slug)}" data-backup-id="${escape(b.id)}">Delete</button>
          </div>
        </div>`).join('')}</div>`
      : `<p class="muted" style="margin-top:8px">No backups saved yet.</p>`}
  </section>`;
}

async function refreshAdminVerifyPanel() {
  if (location.hash !== '#admin') return;
  captureVerifyForm();
  const [statusData, reportData, backupsData] = await Promise.all([
    request('/api/admin/verify/status'),
    request(`/api/admin/verify/report?filter=${encodeURIComponent(adminVerifyUi.filter)}&search=${encodeURIComponent(adminVerifyUi.search)}&limit=200`),
    request('/api/admin/backups'),
  ]);
  adminVerifyUi.lastReport = reportData;
  adminVerifyUi.lastBackups = backupsData;
  const host = document.querySelector('#admin-verify');
  if (host && location.hash === '#admin') {
    host.outerHTML = renderVerifySection(statusData.verify, statusData.backupSummary, statusData.patchStatus);
    wireAdminVerifyInputs();
    wireCompareAudio();
  }
  const bHost = document.querySelector('#admin-backups');
  if (bHost && location.hash === '#admin') {
    bHost.outerHTML = renderBackupsSection(backupsData);
    wireAdminBackupInputs();
  }
  scheduleAdminVerifyPoll(Boolean(statusData.verify?.running || statusData.gapRepair?.running || statusData.patchStatus?.running));
}

function wireAdminVerifyInputs() {
  const s = document.querySelector('#verify-search-input');
  if (s) {
    let t = null;
    s.addEventListener('input', () => {
      adminVerifyUi.search = s.value;
      clearTimeout(t);
      t = setTimeout(() => refreshAdminVerifyPanel().catch(() => {}), 250);
    });
  }
  const m = document.querySelector('#verify-mode-input');
  if (m) m.addEventListener('change', () => { adminVerifyUi.form.mode = m.value; });
}

function wireAdminBackupInputs() {
  const f = document.querySelector('#backup-filter-input');
  if (f) {
    f.addEventListener('input', () => {
      adminVerifyUi.backupFilter = f.value;
      const bHost = document.querySelector('#admin-backups');
      if (bHost) {
        const pos = f.selectionStart;
        bHost.outerHTML = renderBackupsSection(adminVerifyUi.lastBackups);
        wireAdminBackupInputs();
        const next = document.querySelector('#backup-filter-input');
        if (next) { next.focus(); try { next.setSelectionRange(pos, pos); } catch {} }
      }
    });
  }
}

function scheduleAdminVerifyPoll(running) {
  if (adminVerifyTimer) {
    clearTimeout(adminVerifyTimer);
    adminVerifyTimer = null;
  }
  if (!running || location.hash !== '#admin') return;
  adminVerifyTimer = setTimeout(() => {
    refreshAdminVerifyPanel().catch(() => scheduleAdminVerifyPoll(false));
  }, 2500);
}

const patchDetailsOpen = new Set(['now']);
document.addEventListener('toggle', event => {
  const key = event.target?.dataset?.patchDetails;
  if (!key) return;
  if (event.target.open) patchDetailsOpen.add(key); else patchDetailsOpen.delete(key);
}, true);
const patchOpen = key => `data-patch-details="${key}" ${patchDetailsOpen.has(key) ? 'open' : ''}`;

function patchAgo(ms) {
  const secs = Math.max(0, Math.round((Date.now() - Number(ms || 0)) / 1000));
  if (secs < 90) return `${secs}s ago`;
  if (secs < 5400) return `${Math.round(secs / 60)} min ago`;
  return `${Math.round(secs / 3600)} h ago`;
}

function renderPatchProgress(ps) {
  const live = ps.live || null;
  const done = ps.processed || 0;
  const remaining = live ? live.remainingSermons : Math.max(0, (ps.total || 0) - done);
  const total = done + remaining;
  const pct = total ? Math.round((done / total) * 1000) / 10 : 0;
  const eta = live?.etaHours == null ? '' : live.etaHours < 1 ? ` · about ${Math.max(1, Math.round(live.etaHours * 60))} min left` : ` · about ${live.etaHours < 48 ? `${live.etaHours} h` : `${Math.round(live.etaHours / 24)} days`} left`;
  const inProgress = live?.inProgress || [];
  const workers = live?.workers || [];
  const all = live?.overall;
  const allPct = all?.totalSermons ? Math.round((all.finishedSermons / all.totalSermons) * 1000) / 10 : 0;
  const allParas = all ? all.repairedParagraphs + all.remainingParagraphs : 0;
  const totalHtml = all ? `<div class="narration-worker-row">
        <strong>Total repair progress</strong>
        <span>${all.finishedSermons.toLocaleString()} / ${all.totalSermons.toLocaleString()} sermons (${allPct}%)</span>
      </div>
      <progress max="${Math.max(1, all.totalSermons)}" value="${all.finishedSermons}"></progress>
      <small class="muted">Paragraphs repaired: <strong>${all.repairedParagraphs.toLocaleString()}</strong> of ${allParas.toLocaleString()} · Still queued: <strong>${all.remainingParagraphs.toLocaleString()}</strong> paragraphs in ${remaining.toLocaleString()} sermons</small>
      <hr>` : '';
  return `<div class="gap-repair-progress">
      ${totalHtml}
      <div class="narration-worker-row">
        <strong>${remaining || inProgress.length ? 'Current repair queue' : 'Paragraph repairs finished'}</strong>
        <span>${done.toLocaleString()} / ${total.toLocaleString()} sermons (${pct}%)</span>
      </div>
      <progress max="${Math.max(1, total)}" value="${done}"></progress>
      <small class="muted">Repaired: <strong>${(ps.patched || 0).toLocaleString()}</strong>${ps.errors ? ` · Failed: <strong>${ps.errors}</strong>` : ''}${live ? ` · Remaining: <strong>${remaining.toLocaleString()}</strong> sermons (${live.remainingAnchors.toLocaleString()} paragraphs) · Last hour: <strong>${live.repairedLastHour}</strong>${live.repairedLastDay != null ? ` (24 h: ${live.repairedLastDay})` : ''}${eta} · Active workers: <strong>${live.activeWorkers}</strong>` : ''}</small>
      ${inProgress.length ? `<details class="gap-repair-details" ${patchOpen('now')}><summary>Repairing now (${inProgress.length})</summary><div class="gap-repair-list">${inProgress.map(job => `<div class="gap-repair-row"><div><a href="#sermon/${encodeURIComponent(job.slug)}">${escape(job.slug)}</a> <small class="muted">${escape(job.anchors.join(', '))}</small></div><small class="muted">${escape(job.worker || '')} · started ${patchAgo(job.since)}</small></div>`).join('')}</div></details>` : ''}
      ${workers.length ? `<details class="gap-repair-details" ${patchOpen('workers')}><summary>Workers (${workers.filter(w => w.active).length} active)</summary><div class="gap-repair-list">${workers.map(w => `<div class="gap-repair-row"><div><strong>${escape(w.worker)}</strong> <small class="muted">${w.active ? (w.current ? `on ${escape(w.current)}` : 'waiting') : 'idle'}</small></div><small class="muted">${w.repaired} repaired${w.errors ? ` · ${w.errors} failed` : ''} · ${patchAgo(w.lastSeen)}</small></div>`).join('')}</div></details>` : ''}
      ${ps.log?.length ? `<details class="gap-repair-details" ${patchOpen('log')}><summary>Patch log (${ps.log.length})</summary><pre class="gap-repair-log">${escape(ps.log.join('\n'))}</pre></details>` : ''}
    </div>`;
}

function renderGapRepairSection(narration, gr, patchStatus = null) {
  const completed = Number(narration?.completed ?? narration?.done ?? 0);
  const eligible = Number(narration?.eligible ?? narration?.total ?? 0);
  const remaining = Number(narration?.remaining ?? Math.max(0, eligible - completed));
  const n = { completed, eligible, remaining };
  const allDone = n.eligible > 0 && n.remaining === 0;
  const pct = gr.total ? Math.round((gr.processed / gr.total) * 100) : 0;
  const statusBadge = gr.running
    ? `<span class="badge-owed">${gr.mode === 'apply' ? 'Repairing…' : 'Scanning…'} ${gr.processed.toLocaleString()} / ${gr.total.toLocaleString()} (${pct}%)</span>`
    : patchStatus?.running
      ? `<span class="badge-owed">Patching paragraphs… ${patchStatus.processed || 0} / ${patchStatus.total || 0}</span>`
      : allDone
        ? `<span class="badge-paid">All ${n.eligible.toLocaleString()} sermons narrated — ready</span>`
        : `<span class="muted">${n.completed.toLocaleString()} / ${n.eligible.toLocaleString()} narrated (${n.remaining.toLocaleString()} remaining)</span>`;

  const progressHtml = (gr.running || gr.finishedAt)
    ? `<div class="gap-repair-progress">
        <div class="narration-worker-row">
          <strong>${gr.running ? `${gr.mode === 'apply' ? 'Repairing' : 'Scanning'}: ${escape(gr.currentSlug || 'starting…')}` : `Last ${gr.mode === 'apply' ? 'repair' : 'scan'} finished`}</strong>
          <span>${gr.processed.toLocaleString()} / ${gr.total.toLocaleString()} (${pct}%)</span>
        </div>
        <progress max="${Math.max(1, gr.total)}" value="${gr.processed}"></progress>
        <small class="muted">Clean: <strong>${gr.clean.toLocaleString()}</strong> · ${gr.mode === 'apply' ? `Repaired: <strong>${gr.repaired.toLocaleString()}</strong> · Skipped (already fixed): <strong>${gr.alreadyRepaired.toLocaleString()}</strong> · Dead air removed: <strong>${(gr.secondsRemoved / 60).toFixed(1)} min</strong>` : `Needs repair: <strong>${gr.needsRepair.toLocaleString()}</strong> (${gr.totalGaps.toLocaleString()} gaps)`} · Silent paragraphs: <strong>${gr.silentParagraphSermons.length}</strong>${gr.errors ? ` · Errors: <strong>${gr.errors}</strong>` : ''}</small>
      </div>`
    : '';

  const topHtml = gr.topAffected?.length
    ? `<details class="gap-repair-details"><summary>Top affected sermons (${gr.topAffected.length})</summary>
        <div class="gap-repair-list">${gr.topAffected.map(item => `<div class="gap-repair-row"><a href="#sermon/${encodeURIComponent(item.slug)}">${escape(item.slug)}</a><small class="muted">${item.gapCount} gap${item.gapCount === 1 ? '' : 's'} · max ${item.maxGap}s · total ${item.totalGapSeconds}s${item.secondsRemoved ? ` · fixed -${item.secondsRemoved}s` : ''}</small></div>`).join('')}</div>
      </details>`
    : '';

  const silentHtml = gr.silentParagraphSermons?.length
    ? `<details class="gap-repair-details" open><summary>Sermons with silent or truncated paragraphs (${gr.silentParagraphSermons.length})</summary>
        <div class="actions" style="margin:6px 0">
          <button type="button" class="primary" data-action="admin-patch-all" data-items="${escape(JSON.stringify(gr.silentParagraphSermons.map(item => ({ slug: item.slug, anchors: item.paragraphs.map(p => p.anchor) }))))}">Patch all ${gr.silentParagraphSermons.length} on server</button>
          <button type="button" class="quiet" data-action="admin-requeue-all" data-slugs="${escape(gr.silentParagraphSermons.map(item => item.slug).join(','))}">Re-queue all</button>
        </div>
        <div class="gap-repair-list">${gr.silentParagraphSermons.map(item => `<div class="gap-repair-row"><div><a href="#sermon/${encodeURIComponent(item.slug)}">${escape(item.slug)}</a> <small class="muted">${item.paragraphs.map(p => `${p.anchor} (${p.kind || 'silent'}, ${p.duration}s)`).join(', ')}</small></div><div class="actions"><button type="button" data-action="admin-patch-sermon" data-id="${escape(item.slug)}" data-anchors="${escape(item.paragraphs.map(p => p.anchor).join(','))}">Patch on server</button><button type="button" class="quiet" data-action="admin-requeue-sermon" data-id="${escape(item.slug)}">Re-queue</button></div></div>`).join('')}</div>
      </details>`
    : '';

  const patchHtml = (patchStatus && (patchStatus.running || patchStatus.finishedAt || patchStatus.live?.remainingSermons))
    ? renderPatchProgress(patchStatus)
    : '';

  const logHtml = gr.recentLog?.length
    ? `<pre class="gap-repair-log">${escape(gr.recentLog.join('\n'))}</pre>`
    : '';

  return `<section class="panel" id="admin-gap-repair" data-remaining="${n.remaining}">
    <div class="narration-heading"><h2>Audio silence gap repair</h2>${statusBadge}</div>
    <p class="muted">Scans finished MP3s for long dead-air gaps (&ge; threshold), trims them down to natural pulpit pauses with smooth fades, and updates each sermon&rsquo;s paragraph timestamps and audio hash. Wait until narration is complete before running the full-library repair, or enter a single slug to test.</p>
    <div class="gap-repair-controls">
      <label class="gap-repair-field"><span>Min gap (sec)</span><input id="gap-min-input" type="number" step="0.1" min="1.2" max="10" value="${gr.minGap || 2.0}" ${gr.running ? 'disabled' : ''}></label>
      <label class="gap-repair-field gap-repair-slug"><span>Single sermon slug (optional)</span><input id="gap-slug-input" type="text" placeholder="Leave blank for all sermons" ${gr.running ? 'disabled' : ''}></label>
      <div class="actions">
        ${gr.running
          ? `<button type="button" class="primary" data-action="admin-gap-cancel" ${gr.cancelRequested ? 'disabled' : ''}>${gr.cancelRequested ? 'Cancelling…' : 'Cancel job'}</button>`
          : `<button type="button" data-action="admin-gap-scan">Scan library (dry-run)</button>
             <button type="button" class="primary" data-action="admin-gap-apply">Run gap repair</button>`}
      </div>
    </div>
    ${progressHtml}
    ${patchHtml}
    ${topHtml}
    ${silentHtml}
    ${logHtml}
  </section>`;
}

function scheduleGapRepairPoll(running) {
  if (gapRepairTimer) {
    clearTimeout(gapRepairTimer);
    gapRepairTimer = null;
  }
  if (!running || location.hash !== '#admin') return;
  gapRepairTimer = setTimeout(async () => {
    if (location.hash !== '#admin') return;
    try {
      const data = await request('/api/admin/gap-repair');
      const host = document.querySelector('#admin-gap-repair');
      if (host && location.hash === '#admin') {
        const minVal = document.querySelector('#gap-min-input')?.value;
        const slugVal = document.querySelector('#gap-slug-input')?.value;
        host.outerHTML = renderGapRepairSection(data.narration, data.gapRepair, data.patchStatus);
        if (minVal && document.querySelector('#gap-min-input')) document.querySelector('#gap-min-input').value = minVal;
        if (slugVal && document.querySelector('#gap-slug-input')) document.querySelector('#gap-slug-input').value = slugVal;
      }
      scheduleGapRepairPoll(Boolean(data.gapRepair?.running || data.patchStatus?.running));
    } catch {
      scheduleGapRepairPoll(false);
    }
  }, 2500);
}

async function renderAdminPage(current = renderId) {
  if (dialog.open) dialog.close();
  main.innerHTML = `<div class="stack"><div class="heading"><h1>Admin panel</h1><a class="button quiet" href="#library">← Library</a></div><p class="message">Loading fleet and contributor stats…</p></div>`;
  try {
    const data = await request('/api/admin/overview');
    if (current !== renderId) return;
    const s = data.summary;
    const stats = `<section class="admin-stats admin-stats-page">
      <div class="admin-stat"><strong>${s.totalVolunteerSermons.toLocaleString()}</strong><span>Volunteer sermons</span></div>
      <div class="admin-stat"><strong>${s.totalPaidSermons.toLocaleString()}</strong><span>Already paid</span></div>
      <div class="admin-stat${s.totalUnpaidSermons > 0 ? ' admin-stat-owed' : ''}"><strong>${s.totalUnpaidSermons.toLocaleString()}</strong><span>Unpaid / owed</span></div>
      <div class="admin-stat"><strong>${s.totalVolunteers.toLocaleString()}</strong><span>Contributors</span></div>
      <div class="admin-stat"><strong>${data.activeWorkers.length.toLocaleString()}</strong><span>Live workers</span></div>
      <div class="admin-stat"><strong>${s.totalAccounts.toLocaleString()}</strong><span>Total accounts</span></div>
    </section>`;

    const leadersHtml = data.leaderboard.length
      ? `<section class="panel"><div class="narration-heading"><h2>Contributors &amp; payouts</h2><small class="muted">Total progress is never reset when recording payouts.</small></div>
        <div class="admin-table-list">${data.leaderboard.map((row, idx) => `<div class="admin-contributor-row">
          <div class="admin-contributor-info">
            <div class="admin-contributor-head"><strong>#${idx + 1} ${escape(row.email)}</strong>${row.unpaidSermons > 0 ? `<span class="badge-owed">${row.unpaidSermons.toLocaleString()} unpaid</span>` : '<span class="badge-paid">All paid</span>'}</div>
            <small class="muted">Total done: <strong>${row.sermonsDone.toLocaleString()}</strong> · Paid: <strong>${row.paidSermons.toLocaleString()}</strong> · ${row.activeKeys} active ${row.activeKeys === 1 ? 'key' : 'keys'}${row.lastSeenAt ? ` · Last active ${dateString(row.lastSeenAt)}` : ''}</small>
          </div>
          <div class="admin-payout-controls">
            ${row.unpaidSermons > 0 ? `<button type="button" class="primary" data-action="admin-payout-all" data-id="${row.id}">Mark all paid (+${row.unpaidSermons})</button>` : ''}
            <form class="admin-payout-form" data-account-id="${row.id}">
              <input type="number" name="amount" min="1" max="100000" value="${row.unpaidSermons > 0 ? row.unpaidSermons : 1}" aria-label="Sermons paid for ${escape(row.email)}">
              <button type="submit" name="mode" value="add">+ Add paid</button>
              <button type="submit" name="mode" value="set" class="quiet">Set total paid</button>
            </form>
          </div>
        </div>`).join('')}</div></section>`
      : `<section class="panel"><h2>Contributors &amp; payouts</h2><p class="muted">No volunteer accounts yet.</p></section>`;

    const activeHtml = `<section class="panel"><div class="narration-heading"><h2>Live workers right now (${data.activeWorkers.length})</h2></div>
      ${data.activeWorkers.length
        ? `<div class="narration-workers">${data.activeWorkers.map(w => {
            const pct = w.total ? Math.round((w.done / w.total) * 100) : 0;
            return `<div class="narration-worker">
              <div class="narration-worker-row"><strong>${escape(w.worker)}${w.account ? ` <span class="muted">(${escape(w.account)})</span>` : ''}</strong><span>${escape(w.slug)} · ${w.done} / ${w.total} segments (${pct}%)</span></div>
              <progress max="${w.total}" value="${w.done}"></progress>
            </div>`;
          }).join('')}</div>`
        : '<p class="muted">No live workers reporting heartbeats right now.</p>'}</section>`;

    const keysHtml = `<section class="panel"><h2>All volunteer machines (${data.keys.length})</h2>
      ${data.keys.length
        ? `<div class="volunteer-keys">${data.keys.map(k => `<div class="volunteer-key-row"><div><strong>${escape(k.label)}</strong> <small class="muted">(${escape(k.email)})</small><small class="muted">${k.sermonsDone.toLocaleString()} sermons · Created ${dateString(k.createdAt)}${k.lastSeenAt ? ` · Last active ${dateString(k.lastSeenAt)}` : ''}${k.revoked ? ' · Revoked' : ''}</small></div>${k.revoked ? '<small class="muted">Revoked</small>' : `<button type="button" class="quiet" data-action="admin-revoke" data-id="${k.id}">Revoke</button>`}</div>`).join('')}</div>`
        : '<p class="muted">No volunteer machines registered yet.</p>'}</section>`;

    const [reportData, backupsData] = await Promise.all([
      request(`/api/admin/verify/report?filter=${encodeURIComponent(adminVerifyUi.filter)}&search=${encodeURIComponent(adminVerifyUi.search)}&limit=200`).catch(() => ({ summary: {}, items: [] })),
      request('/api/admin/backups').catch(() => ({ backups: [], totalCount: 0, totalBytes: 0 })),
    ]);
    adminVerifyUi.lastReport = reportData;
    adminVerifyUi.lastBackups = backupsData;
    const verifyHtml = renderVerifySection(data.verify, data.backupSummary, data.patchStatus);
    const backupsHtml = renderBackupsSection(backupsData);
    const gapRepairHtml = renderGapRepairSection(data.narration, data.gapRepair || { running: false, total: 0, processed: 0, clean: 0, needsRepair: 0, repaired: 0, alreadyRepaired: 0, errors: 0, totalGaps: 0, secondsRemoved: 0, topAffected: [], silentParagraphSermons: [], recentLog: [] }, data.patchStatus);

    main.innerHTML = `<div class="stack">
      <div class="heading"><div><a class="button quiet" href="#library">← Library</a><h1>Admin panel</h1></div><div class="actions"><button type="button" data-action="admin-refresh">Refresh</button></div></div>
      ${stats}
      ${verifyHtml}
      ${backupsHtml}
      ${gapRepairHtml}
      ${leadersHtml}
      ${activeHtml}
      ${keysHtml}
    </div>`;
    wireAdminVerifyInputs();
    wireAdminBackupInputs();
    wireCompareAudio();
    scheduleAdminVerifyPoll(Boolean(data.verify?.running || data.gapRepair?.running || data.patchStatus?.running));
    scheduleGapRepairPoll(Boolean(data.gapRepair?.running || data.patchStatus?.running));

    main.querySelectorAll('.admin-payout-form').forEach(form => {
      form.addEventListener('submit', async event => {
        event.preventDefault();
        const accountId = Number(form.dataset.accountId);
        const mode = event.submitter?.value || 'add';
        const amount = Number(new FormData(form).get('amount'));
        if (!Number.isSafeInteger(amount) || amount < 0) return;
        await request('/api/admin/payout', { accountId, mode, amount });
        notify(mode === 'set' ? `Set paid sermons to ${amount}` : `Added ${amount} paid sermons`);
        await renderAdminPage(renderId);
      });
    });
  } catch (error) {
    if (current !== renderId) return;
    main.innerHTML = `<div class="stack"><div class="heading"><h1>Admin panel</h1><a class="button quiet" href="#library">← Library</a></div><p class="message">${escape(error.message || 'Admin access required.')}</p></div>`;
  }
}

function showAccountDeletion() {
  accountBody.innerHTML = `<h2 id="account-title">Delete account</h2><p>This removes the notes, favorites, and progress for ${escape(email)} from the server and this device.</p><form id="delete-account" class="stack"><label class="field"><span>Confirm password</span><input type="password" name="password" required autocomplete="current-password"></label><div class="actions"><button type="submit" class="primary">Permanently delete account</button><button type="button" data-action="account">Cancel</button></div><p id="account-error" role="status"></p></form>`;
  const form = document.querySelector('#delete-account');
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const owner = email;
    const password = new FormData(form).get('password');
    const submit = form.querySelector('button[type=submit]');
    submit.disabled = true;
    deletingAccount = true;
    try {
      await request('/api/delete-account', { password });
      reading = null;
      closeAudio();
      email = null;
      isAdmin = false;
      needsSignIn = false;
      localStorage.removeItem('spurgeon-profile');
      const draftPrefix = `spurgeon-draft/${owner}/`;
      for (const key of Object.keys(localStorage)) if (key.startsWith(draftPrefix)) localStorage.removeItem(key);
      await forgetProfile(owner);
      personal = await profile('guest');
      updateAccountStatus();
      dialog.close();
      await render();
      notify('Account deleted');
    } catch (error) { form.querySelector('#account-error').textContent = error.message; }
    finally { deletingAccount = false; submit.disabled = false; }
  });
}

function closeAudio() {
  if (!playing) return;
  checkpointAudio(true);
  const blob = playing.blob;
  playing = null;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  if (blob) URL.revokeObjectURL(blob);
  player.hidden = true;
  setSleepTimer(0);
  markAudioPassage();
  document.body.classList.remove('playing');
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
}

document.addEventListener('click', async event => {
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const { action, id, key } = button.dataset;
  if (action === 'save-note') return;
  event.preventDefault();
  try {
    if (action === 'favorite' || action === 'readDone' || action === 'listenDone') {
      const next = !value(id, action);
      await store(id, action, next);
      button.setAttribute('aria-pressed', next);
      button.textContent = action === 'favorite' ? (next ? '★' : '☆') : action === 'readDone' ? (next ? '✓ Read' : 'Mark read') : (next ? '✓ Listened' : 'Mark listened');
      if (location.hash === '#saved') await render();
    } else if (action === 'next' || action === 'prev') {
      selected.page += action === 'next' ? 1 : -1;
      drawResults(location.hash === '#timeline');
      document.querySelector('#results').scrollIntoView({ block: 'start' });
      document.querySelector('#results .title')?.focus({ preventScroll: true });
    } else if (action === 'theme') {
      const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = theme;
      localStorage.setItem('spurgeon-theme', theme);
    } else if (action === 'download') {
      await saveText(id);
      button.textContent = 'Saved offline';
      navigator.storage?.persist?.().catch(() => {});
      notify('Sermon text saved for offline reading');
    } else if (action === 'export-text' && reading?.sermon) await exportText(reading.sermon);
    else if (action === 'export-epub') {
      const volume = selected.volume;
      const response = await fetch(button.href);
      if (!response.ok) throw new Error('The EPUB is available after all indexed texts for this volume are imported');
      await saveFile(await response.blob(), `spurgeon-volume-${volume}.epub`);
    }
    else if (action === 'volume-download') await downloadVolume();
    else if (action === 'remove-download') { await removeDownload(id); await render(); }
    else if (action === 'play' || action === 'note-play') await startAudio(id, action === 'note-play' ? Number(button.dataset.seconds) : undefined);
    else if (action === 'focus-notes' || action === 'player-note') {
      if (action === 'player-note' && playing?.id !== reading?.id) {
        if (!playing) return;
        history.replaceState(null, '', sermonLink(playing.id));
        await render();
      }
      const form = document.querySelector('#notes-form');
      if (form && reading) {
        if (!form.dataset.editKey && form.dataset.noteAnchor === undefined) captureNoteLocation(form, reading.id);
        form.note.focus();
      }
    } else if (action === 'current-passage') {
      markAudioPassage();
      if (markedParagraph) markedParagraph.scrollIntoView({ block: 'center' });
      else notify('Start this sermon to jump to the audio passage');
    }
    else if (action === 'close-player') closeAudio();
    else if (action === 'playback-options') { checkSleepTimer(); playbackDialog.showModal(); }
    else if (action === 'audio-skip') seekAudio(Number(button.dataset.offset));
    else if (action === 'saved-filter') {
      myLibraryFilter = button.dataset.filter;
      await renderCollection('saved', renderId);
      main.querySelector(`[data-filter="${myLibraryFilter}"]`)?.focus({ preventScroll: true });
    }
    else if (action === 'download-audio' || action === 'export-audio') {
      button.disabled = true;
      try {
        const local = await download(id);
        const recording = (reading?.id === id ? reading.recording : null) || await media(id, local);
        if (!recording) throw new Error('No available narration');
        const blob = local?.audio && local.recording?.edition === recording.edition ? local.audio : await fetchAudio(id, recording);
        if (action === 'export-audio') {
          await saveFile(blob, `${id}${recording.excerpt ? '-preview' : ''}.mp3`);
          return;
        }
        await saveDownload(id, { audio: blob, recording });
        button.textContent = 'Audio saved offline';
        navigator.storage?.persist?.().catch(() => {});
        notify('Narration saved for offline listening');
      } finally { button.disabled = false; }
    } else if (action === 'edit-note') {
      const note = personal.entries[key];
      const form = document.querySelector('#notes-form');
      form.dataset.editKey = key.split('/').slice(1).join('/');
      form.dataset.base = note.version;
      form.note.value = note.value.text;
      form.note.focus();
    } else if (action === 'delete-note') {
      const [sermon, ...kind] = key.split('/');
      await store(sermon, kind.join('/'), null);
      drawNotes(sermon);
      notify('Note deleted');
    } else if (action === 'filter-audio') {
      selected.audioOnly = true;
      selected.page = 0;
      const box = document.querySelector('#audio-only');
      if (box) box.checked = true;
      drawResults(location.hash === '#timeline');
      document.querySelector('#browse')?.scrollIntoView({ behavior: 'smooth' });
    } else if (action === 'account') renderAccount();
    else if (action === 'volunteer') await renderVolunteer();
    else if (action === 'admin') {
      if (dialog.open) dialog.close();
      if (location.hash === '#admin') await renderAdminPage(renderId);
      else location.hash = '#admin';
    } else if (action === 'admin-refresh') await renderAdminPage(renderId);
    else if (action === 'admin-payout-all') {
      await request('/api/admin/payout', { accountId: Number(id), mode: 'mark-all-paid' });
      notify('Marked all unpaid sermons as paid');
      await renderAdminPage(renderId);
    } else if (action === 'admin-revoke') {
      await request('/api/admin/revoke', { id: Number(id) });
      notify('Volunteer key revoked');
      await renderAdminPage(renderId);
    } else if (action === 'admin-verify-start' || action === 'admin-verify-recheck-failed' || action === 'admin-verify-one-fast' || action === 'admin-verify-one-whisper') {
      captureVerifyForm();
      const f = adminVerifyUi.form;
      const slugList = action === 'admin-verify-one-fast' || action === 'admin-verify-one-whisper'
        ? [id]
        : f.slugs.split(',').map(s => s.trim()).filter(Boolean);
      const mode = action === 'admin-verify-one-fast'
        ? 'fast'
        : action === 'admin-verify-one-whisper'
          ? 'whisper'
          : f.mode;
      await request('/api/admin/verify/start', {
        mode,
        slugs: slugList.length ? slugList : undefined,
        onlyFailedFromReport: action === 'admin-verify-recheck-failed',
        minGap: Number(f.minGap) || 2.0,
        thresholdDb: Number(f.thresholdDb) || -38,
        minWpm: Number(f.minWpm) || 95,
        maxWpm: Number(f.maxWpm) || 225,
        model: f.model,
        device: f.device,
        beamSize: Number(f.beamSize) || 3,
        shard: f.shard || undefined,
        skipHashes: f.skipHashes,
        resume: f.resume,
      });
      notify(`Started ${mode} verification${slugList.length === 1 ? ` for ${slugList[0]}` : ''}`);
      await refreshAdminVerifyPanel();
    } else if (action === 'admin-verify-cancel') {
      await request('/api/admin/verify/cancel', {});
      notify('Cancelling verification…');
      await refreshAdminVerifyPanel();
    } else if (action === 'admin-verify-clear') {
      if (!window.confirm('Clear the saved verification report? Backups will NOT be deleted.')) return;
      await request('/api/admin/verify/clear', {});
      adminVerifyUi.expanded.clear();
      notify('Cleared verification report');
      await refreshAdminVerifyPanel();
    } else if (action === 'admin-verify-filter') {
      adminVerifyUi.filter = button.dataset.filter || 'all';
      await refreshAdminVerifyPanel();
    } else if (action === 'admin-verify-toggle') {
      if (adminVerifyUi.expanded.has(id)) adminVerifyUi.expanded.delete(id);
      else adminVerifyUi.expanded.add(id);
      const wrap = document.querySelector('#verify-results-wrap');
      if (wrap) {
        wrap.outerHTML = renderVerifyResults(adminVerifyUi.lastReport, adminVerifyUi.lastBackups, Boolean(adminVerifyUi.patchRunning));
        wireAdminVerifyInputs();
      }
    } else if (action === 'admin-compare-play' || action === 'admin-compare-play-backup') {
      const slugBackups = (adminVerifyUi.lastBackups?.backups || []).filter(b => b.slug === id);
      const chosenBackup = action === 'admin-compare-play-backup' ? button.dataset.backupId : (slugBackups[0]?.id || '');
      adminVerifyUi.compare = {
        slug: id,
        backupId: chosenBackup,
        source: action === 'admin-compare-play-backup' ? 'backup' : 'current',
        startSec: Number(button.dataset.start || 0),
      };
      const host = document.querySelector('#verify-compare-player');
      if (host) {
        host.outerHTML = renderComparePlayer();
      } else {
        const resWrap = document.querySelector('#verify-results-wrap');
        if (resWrap) resWrap.insertAdjacentHTML('beforebegin', renderComparePlayer());
      }
      wireCompareAudio();
      document.querySelector('#verify-compare-player')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } else if (action === 'admin-compare-switch') {
      if (!adminVerifyUi.compare) return;
      const curTime = document.querySelector('#verify-compare-audio')?.currentTime || 0;
      adminVerifyUi.compare.source = button.dataset.source || 'current';
      if (button.dataset.backupId) adminVerifyUi.compare.backupId = button.dataset.backupId;
      adminVerifyUi.compare.startSec = curTime;
      const host = document.querySelector('#verify-compare-player');
      if (host) {
        host.outerHTML = renderComparePlayer();
        wireCompareAudio();
      }
    } else if (action === 'admin-compare-close') {
      adminVerifyUi.compare = null;
      document.querySelector('#verify-compare-player')?.remove();
    } else if (action === 'admin-gap-fix-one' || action === 'admin-gap-fix-batch') {
      captureVerifyForm();
      const slugs = action === 'admin-gap-fix-batch' ? (button.dataset.slugs || '').split(',').filter(Boolean) : [id];
      const minGap = Number(adminVerifyUi.form.minGap) || 2.0;
      const backup = adminVerifyUi.form.autoBackup !== false;
      if (!slugs.length) return;
      await request('/api/admin/gap-repair', { action: 'start', mode: 'apply', minGap, slugs, force: true, backup });
      notify(`Fixing gaps on ${slugs.length} sermon(s)${backup ? ' (auto-backup enabled)' : ''}`);
      scheduleGapRepairPoll(true);
      await refreshAdminVerifyPanel();
    } else if (action === 'admin-backup-create' || action === 'admin-backup-create-one') {
      const slug = action === 'admin-backup-create-one' ? id : (document.querySelector('#backup-slug-input')?.value || '').trim();
      const reason = action === 'admin-backup-create-one' ? 'manual' : ((document.querySelector('#backup-reason-input')?.value || '').trim() || 'manual');
      if (!slug) { notify('Enter a sermon slug to back up'); return; }
      await request('/api/admin/backups/create', { slug, reason });
      notify(`Backed up ${slug} (${reason})`);
      await refreshAdminVerifyPanel();
    } else if (action === 'admin-backup-restore') {
      const backupId = button.dataset.backupId;
      if (!backupId || !window.confirm(`Restore ${id} from backup ${backupId}? Current audio will be saved as a pre-restore backup first.`)) return;
      await request('/api/admin/backups/restore', { slug: id, backupId, safetyBackup: true });
      notify(`Restored ${id} from ${backupId}. Click "Re-check" or "A/B Play" to verify.`);
      await refreshAdminVerifyPanel();
    } else if (action === 'admin-backup-delete') {
      const backupId = button.dataset.backupId;
      if (!backupId || !window.confirm(`Permanently delete backup ${backupId} for ${id}?`)) return;
      await request('/api/admin/backups/delete', { slug: id, backupId });
      notify(`Deleted backup ${backupId}`);
      await refreshAdminVerifyPanel();
    } else if (action === 'admin-backup-prune') {
      if (!window.confirm('Delete older backups and keep only the latest 1 backup per sermon?')) return;
      const res = await request('/api/admin/backups/prune', { keepPerSermon: 1 });
      notify(`Pruned ${res.deleted} old backup(s), freed ${fmtBytes(res.bytesFreed)}`);
      await refreshAdminVerifyPanel();
    } else if (action === 'admin-gap-scan' || action === 'admin-gap-apply') {
      captureVerifyForm();
      const mode = action === 'admin-gap-apply' ? 'apply' : 'scan';
      const minGap = Number(document.querySelector('#gap-min-input')?.value) || 2.0;
      const slug = (document.querySelector('#gap-slug-input')?.value || '').trim();
      const remaining = Number(document.querySelector('#admin-gap-repair')?.dataset.remaining || 0);
      if (mode === 'apply' && !slug && remaining > 0) {
        const ok = window.confirm(`Narration is not finished yet (${remaining.toLocaleString()} sermons remaining). Run full-library gap repair anyway?`);
        if (!ok) return;
      }
      const res = await request('/api/admin/gap-repair', { action: 'start', mode, minGap, slug: slug || undefined, backup: adminVerifyUi.form.autoBackup !== false });
      notify(mode === 'apply' ? 'Gap repair started (auto-backup enabled)' : 'Gap scan started');
      const host = document.querySelector('#admin-gap-repair');
      if (host) {
        const statusData = await request('/api/admin/gap-repair');
        host.outerHTML = renderGapRepairSection(statusData.narration, res.gapRepair || statusData.gapRepair);
        scheduleGapRepairPoll(true);
      }
    } else if (action === 'admin-gap-cancel') {
      await request('/api/admin/gap-repair', { action: 'cancel' });
      notify('Cancelling gap repair job…');
      scheduleGapRepairPoll(true);
    } else if (action === 'admin-patch-sermon' || action === 'admin-patch-all') {
      const items = action === 'admin-patch-all'
        ? JSON.parse(button.dataset.items || '[]')
        : [{ slug: id, anchors: (button.dataset.anchors || '').split(',').filter(Boolean) }];
      if (!items.length) return;
      const res = await request('/api/admin/patch-paragraphs', { items, backup: adminVerifyUi.form.autoBackup !== false });
      notify(`Queued ${items.length} sermon(s) for server-side paragraph patching`);
      const host = document.querySelector('#admin-gap-repair');
      if (host) {
        const statusData = await request('/api/admin/gap-repair');
        host.outerHTML = renderGapRepairSection(statusData.narration, statusData.gapRepair, res.patchStatus || statusData.patchStatus);
        scheduleGapRepairPoll(true);
      }
    } else if (action === 'admin-requeue-sermon') {
      if (!window.confirm(`Move ${id} out of the library so active workers re-render it cleanly?`)) return;
      const res = await request('/api/admin/requeue-sermon', { slug: id, backup: adminVerifyUi.form.autoBackup !== false });
      notify(res.requeued?.length ? `Re-queued ${id} for re-render` : `${id} was already removed`);
      button.disabled = true;
      button.textContent = 'Re-queued';
    } else if (action === 'admin-requeue-all') {
      const slugs = (button.dataset.slugs || '').split(',').filter(Boolean);
      if (!slugs.length) return;
      if (!window.confirm(`Move ${slugs.length} flagged sermon(s) out of the library so active workers re-render them cleanly?`)) return;
      const res = await request('/api/admin/requeue-sermon', { slugs, backup: adminVerifyUi.form.autoBackup !== false });
      notify(`Re-queued ${(res.requeued || []).length} sermon(s) for re-render`);
      await renderAdminPage(renderId);
    }
    else if (action === 'copy-text') {
      await navigator.clipboard.writeText(button.dataset.copy || '');
      notify('Copied to clipboard');
    } else if (action === 'download-colab') {
      const nb = buildLinkedColabNotebook(button.dataset.token || '', button.dataset.label || 'Colab GPU', email);
      const handle = (email || 'worker').split('@')[0].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'worker';
      await saveFile(new Blob([nb], { type: 'application/x-ipynb+json' }), `spurgeon-colab-${handle}.ipynb`);
      notify('Downloaded account-linked Colab notebook');
    } else if (action === 'quick-colab') {
      const inputLabel = document.querySelector('#volunteer-form input[name="label"]')?.value.trim();
      const label = inputLabel || 'Colab GPU';
      const created = await request('/api/volunteer/token', { label });
      const nb = buildLinkedColabNotebook(created.token, created.label, email);
      const handle = (email || 'worker').split('@')[0].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'worker';
      await saveFile(new Blob([nb], { type: 'application/x-ipynb+json' }), `spurgeon-colab-${handle}.ipynb`);
      notify('Created account key and downloaded linked Colab notebook');
      await renderVolunteer(created);
    } else if (action === 'revoke-volunteer') {
      await request('/api/volunteer/revoke', { id: Number(id) });
      notify('Volunteer key revoked');
      await renderVolunteer();
    }
    else if (action === 'sync') { await synchronize(); renderAccount(); }
    else if (action === 'export-activity') await exportActivity();
    else if (action === 'delete-account') showAccountDeletion();
    else if (action === 'logout') {
      saveReading();
      reading = null;
      closeAudio();
      await synchronize();
      await request('/api/logout', {});
      email = null;
      isAdmin = false;
      needsSignIn = false;
      localStorage.removeItem('spurgeon-profile');
      personal = await profile('guest');
      updateAccountStatus();
      dialog.close();
      await render();
    }
  } catch (error) { notify(error.message || 'That action is unavailable'); }
});

window.addEventListener('scroll', () => { if (reading) reading.changed = true; }, { passive: true });
window.addEventListener('hashchange', () => render().catch(error => notify(error.message)));
window.addEventListener('online', synchronize);
window.addEventListener('pagehide', () => { saveReading(); checkpointAudio(true); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { saveReading(); checkpointAudio(true); }
  else { checkSleepTimer(); synchronize(); refreshNarration(); }
});
setInterval(saveReading, 1100);
setInterval(synchronize, 30000);
if (localNarration) setInterval(refreshNarration, 15000);
audio.addEventListener('timeupdate', () => { checkpointAudio(); markAudioPassage(); if (sleepDeadline && Date.now() >= sleepDeadline) checkSleepTimer(); });
audio.addEventListener('pause', () => checkpointAudio(true));
audio.addEventListener('seeked', () => checkpointAudio(true));
audio.addEventListener('ended', () => {
  checkpointAudio(true);
  if (playing && !playing.recording.excerpt) store(playing.id, 'listenDone', true).catch(() => {});
});
speed.addEventListener('change', () => { audio.playbackRate = Number(speed.value); localStorage.setItem('spurgeon-speed', speed.value); });
sleepTimer.addEventListener('change', () => setSleepTimer(Number(sleepTimer.value)));

async function initialize() {
  document.documentElement.dataset.theme = localStorage.getItem('spurgeon-theme') || 'light';
  applyFont();
  const savedSpeed = localStorage.getItem('spurgeon-speed');
  if ([...speed.options].some(option => option.value === savedSpeed)) speed.value = savedSpeed;
  if (!apiOrigin && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  personal = await profile(profileKey());
  updateAccountStatus();
  const data = await content('/library/catalog.json').catch(() => download(catalogKey).then(result => result?.text));
  if (!data?.items) throw new Error('The sermon catalog is unavailable. Connect to the library server and try again.');
  items = data.items;
  byId = new Map(items.map(item => [item.id, item]));
  saveDownload(catalogKey, { text: data }).catch(() => {});
  await refreshAudioIndex(false);
  await render();
  if (!localMobile) {
    fetch(url('/exports/spurgeons-sermons-epub-library.zip'), { method: 'HEAD', signal: AbortSignal.timeout(5000) }).then(response => {
      hasLibraryExport = response.ok && response.headers.get('content-type') === 'application/zip';
      const link = document.querySelector('#epub-library');
      if (link) link.hidden = Boolean(selected.volume) || !hasLibraryExport;
    }).catch(() => {});
  }
  const session = await request('/api/session').catch(() => null);
  const wasAdmin = isAdmin;
  isAdmin = Boolean(session?.isAdmin);
  if ((session?.email && session.email !== email) || isAdmin !== wasAdmin) {
    email = session?.email || email;
    needsSignIn = false;
    if (email) localStorage.setItem('spurgeon-profile', email);
    personal = await profile(profileKey());
    updateAccountStatus();
    await render();
  }
  await synchronize();
}

initialize().catch(error => { main.innerHTML = `<p class="message">${escape(error.message)}</p>`; });
