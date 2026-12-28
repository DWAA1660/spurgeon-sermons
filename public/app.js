import { apiOrigin } from './config.js';
import * as S from './store.js';
import { BOOKS, bookFromSlug, hue, clock, cleanTitle, cover, dailyPick, dateString, escape, hoursLabel, issueNumber, minutes, parseScripture, preachingDate, preachingYear, locale, relativeTime, slugBook, testament, volumeCover, volumeName } from './data.js';
import { createPlayer } from './player.js';
import { chooseLanguage, isEnglish, language, languageList, refreshTitles, startLanguage, t, titles } from './i18n.js';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const main = $('#main');
const native = Boolean(window.Capacitor?.isNativePlatform?.());
const plugins = window.Capacitor?.Plugins || {};
const publicOrigin = apiOrigin || location.origin;
const artwork = `${publicOrigin}/assets/icon-512.png`;
const icon = (name, cls = 'i') => `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

// ───────────────────────── State ─────────────────────────
let items = [];
let byId = new Map();
let order = new Map();
let audioIdx = {};
let email = localStorage.getItem('spurgeon-profile') || null;
let personal = { entries: {}, pending: [], cursor: 0 };
let needsSignIn = false;
let lastSync = Number(localStorage.getItem('spurgeon-last-sync')) || 0;
let syncPromise = null;
let syncTimer = null;
let syncDue = 0;
let renderId = 0;
let reading = null;
let downloaded = new Set();
const downloading = new Map();
const manifests = new Map();
const scrollMemory = new Map();
let lastHash = location.hash;
let listenTally = 0;
let tallyTimer = null;
let lastTick = 0;
let lastManualScroll = 0;
let objectUrl = null;
let lastPlayKey = '';
let lastTitleKey = '';
let liveKey = '';
let markedParagraph = null;
let toastTimer;
let sheetCleanup = null;
const textCache = new Map();
const search = { q: '', full: false, status: 'any', length: 'any', sort: 'relevance', hits: null, generation: 0 };
let libraryTab = 'progress';
let browseTab = localStorage.getItem('spurgeon-browse-tab') || 'volumes';

const defaults = { theme: 'system', textSize: matchMedia('(max-width: 600px)').matches ? 19 : 20, rate: 1, skipBack: 15, skipFwd: 30, autoplay: true, continueVolume: true, followAlong: true };
const syncedSettingKeys = ['rate', 'skipBack', 'skipFwd', 'autoplay', 'continueVolume', 'followAlong'];
let settings = { ...defaults, ...safeJson(localStorage.getItem('spurgeon-settings')) };

function safeJson(text) { try { return JSON.parse(text) || {}; } catch { return {}; } }
const profileKey = () => email || 'guest';
const entry = (id, kind) => personal.entries[`${id}/${kind}`];
const val = (id, kind) => entry(id, kind)?.value;
const isSaved = id => Boolean(val(id, 'favorite'));
const isDone = id => Boolean(val(id, 'listenDone') || val(id, 'readDone'));
const hasAudio = id => Object.keys(audioIdx).length ? Boolean(audioIdx[id]) : true;
const titleOf = item => titles[item?.id]?.[0] || cleanTitle(item?.title);
const refOf = item => titles[item?.id]?.[1] || item?.scripture;
let readOriginal = false;
const textLanguage = id => !isEnglish() && !readOriginal && titles[id] ? language.code : 'eng';
const durationOf = id => audioIdx[id]?.[0] || val(id, 'listen')?.duration || Math.round(((byId.get(id)?.words || 6500) / 145) * 60);
const listenedSeconds = id => Math.max(0, Number(val(id, 'listen')?.seconds) || 0);
const progressOf = id => Math.min(1, listenedSeconds(id) / (durationOf(id) || 1));
const inProgress = id => !isDone(id) && listenedSeconds(id) > 20 && progressOf(id) < 0.985;
const queue = () => (Array.isArray(val('account', 'queue')) ? val('account', 'queue') : []).filter(id => byId.has(id));
const days = () => (val('account', 'days') && typeof val('account', 'days') === 'object' ? val('account', 'days') : {});
const today = (offset = 0) => { const d = new Date(Date.now() - offset * 86400000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const sermonLink = (id, anchor) => `#sermon/${id}${anchor ? `/${anchor}` : ''}`;
const metaLine = (item, { volume = true, date = false } = {}) => [
  refOf(item),
  volume && (item.volume ? `Vol. ${item.volume}${item.number != null ? ` · No. ${issueNumber(item)}` : ''}` : item.collection ? 'Supplement' : ''),
  date && (preachingDate(item) ? dateString(preachingDate(item)) : 'Date unknown'),
].filter(Boolean).map(escape).join(' · ');

// ───────────────────────── UI helpers ─────────────────────────
function toast(message, action) {
  const el = $('#toast');
  clearTimeout(toastTimer);
  el.innerHTML = `<span>${escape(message)}</span>${action ? `<button type="button" class="link" data-toast-action>${escape(action.label)}</button>` : ''}`;
  el.hidden = false;
  requestAnimationFrame(() => el.classList.add('show'));
  if (action) el.querySelector('[data-toast-action]').onclick = () => { action.run(); el.classList.remove('show'); };
  toastTimer = setTimeout(() => { el.classList.remove('show'); setTimeout(() => { el.hidden = true; }, 250); }, action ? 5000 : 3000);
}

function openSheet(html, onMount) {
  const wrap = $('#sheet');
  $('#sheet-body').innerHTML = html;
  wrap.hidden = false;
  document.body.classList.add('sheet-open');
  requestAnimationFrame(() => wrap.classList.add('open'));
  sheetCleanup = onMount?.($('#sheet-body')) || null;
  ($('#sheet-body [autofocus]') || $('#sheet-body button, #sheet-body input'))?.focus({ preventScroll: true });
}
function closeSheet() {
  const wrap = $('#sheet');
  if (wrap.hidden) return false;
  wrap.classList.remove('open');
  document.body.classList.remove('sheet-open');
  if (typeof sheetCleanup === 'function') sheetCleanup();
  sheetCleanup = null;
  setTimeout(() => { if (!wrap.classList.contains('open')) wrap.hidden = true; }, 220);
  return true;
}

function confirmSheet({ title, body, confirm, danger }) {
  return new Promise(resolve => {
    openSheet(`<h2 id="sheet-title">${escape(title)}</h2><p class="muted">${escape(body)}</p><div class="sheet-actions"><button type="button" class="btn ghost" data-cancel>Cancel</button><button type="button" class="btn ${danger ? 'danger' : 'primary'}" data-ok>${escape(confirm)}</button></div>`, root => {
      root.querySelector('[data-cancel]').onclick = () => { closeSheet(); resolve(false); };
      root.querySelector('[data-ok]').onclick = () => { closeSheet(); resolve(true); };
    });
  });
}

function applyTheme() {
  const theme = settings.theme === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : settings.theme;
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('spurgeon-theme', settings.theme);
  document.documentElement.style.setProperty('--reading-size', `${settings.textSize}px`);
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  $$('meta[name="theme-color"]').forEach(meta => meta.setAttribute('content', bg || '#f7f3ea'));
  try { plugins.SystemBars?.setStyle?.({ style: theme === 'dark' ? 'DARK' : 'LIGHT' }); } catch {}
}

function saveSettings(patch, { sync = true } = {}) {
  settings = { ...settings, ...patch };
  localStorage.setItem('spurgeon-settings', JSON.stringify(settings));
  if ('theme' in patch || 'textSize' in patch) applyTheme();
  if ('rate' in patch) player.setRate(settings.rate);
  updateSkipLabels();
  if (sync && syncedSettingKeys.some(key => key in patch)) {
    put('account', 'settings', Object.fromEntries(syncedSettingKeys.map(key => [key, settings[key]])));
  }
}

function adoptSyncedSettings() {
  const remote = entry('account', 'settings');
  if (!remote?.value || remote.version === localStorage.getItem('spurgeon-settings-version')) return;
  localStorage.setItem('spurgeon-settings-version', remote.version);
  const patch = Object.fromEntries(syncedSettingKeys.filter(key => key in remote.value).map(key => [key, remote.value[key]]));
  saveSettings(patch, { sync: false });
}

// ───────────────────────── Persistence & sync ─────────────────────────
async function put(id, kind, value, urgency = 'soon', base) {
  const owner = profileKey();
  const updated = await S.saveActivity(owner, `${id}/${kind}`, value, base);
  if (profileKey() !== owner) return;
  personal = updated;
  if (email) scheduleSync(urgency === 'lazy' ? 25000 : 800);
  updateChrome();
}

function scheduleSync(delay) {
  const due = Date.now() + delay;
  if (syncTimer && syncDue <= due) return;
  clearTimeout(syncTimer);
  syncDue = due;
  syncTimer = setTimeout(() => { syncTimer = null; synchronize(); }, delay);
}

function synchronize() {
  if (!email || syncPromise || !navigator.onLine) return syncPromise;
  clearTimeout(syncTimer);
  syncTimer = null;
  const owner = email;
  let remoteChanges = false;
  syncPromise = (async () => {
    for (let round = 0; round < 25; round++) {
      const local = await S.profile(owner);
      const sent = local.pending.slice(0, 200);
      const reply = await S.request('/api/sync', { operations: sent, since: local.cursor || 0 });
      if (email !== owner) return;
      const mine = new Set(sent.map(op => op.version));
      if (reply.entries.some(row => !mine.has(row.version) && personal.entries[row.key]?.version !== row.version)) remoteChanges = true;
      personal = await S.applySync(owner, sent, reply);
      needsSignIn = false;
      lastSync = Date.now();
      localStorage.setItem('spurgeon-last-sync', String(lastSync));
      if (!personal.pending.length) break;
    }
  })().catch(error => {
    if (error.status === 401 && email === owner) needsSignIn = true;
  }).finally(() => {
    syncPromise = null;
    updateChrome();
    if (remoteChanges) {
      adoptSyncedSettings();
      refreshAfterRemoteChange();
    }
  });
  return syncPromise;
}

function refreshAfterRemoteChange() {
  const { page } = parseRoute();
  if (['home', 'library', 'queue'].includes(page) && !main.contains(document.activeElement?.closest('input, textarea'))) render({ keepScroll: true });
  else refreshRows();
}

function tallyListening() {
  // Count real listening time for the daily log and streaks.
  const now = Date.now();
  if (player.playing && lastTick) {
    const delta = (now - lastTick) / 1000;
    if (delta > 0 && delta < 10) listenTally += delta;
  }
  lastTick = player.playing ? now : 0;
  if (listenTally >= 60 || (!player.playing && listenTally > 5)) flushTally();
}
function flushTally() {
  if (listenTally < 1) return;
  const log = { ...days() };
  const key = today();
  log[key] = Math.min(86400, Math.round((log[key] || 0) + listenTally));
  listenTally = 0;
  const keys = Object.keys(log).sort();
  while (keys.length > 400) delete log[keys.shift()];
  put('account', 'days', log, 'lazy');
}

function streak() {
  const log = days();
  let count = 0;
  for (let offset = log[today()] ? 0 : 1; offset < 400; offset++) {
    if ((log[today(offset)] || 0) >= 60) count++;
    else break;
  }
  return count;
}

function stats() {
  const result = { finished: 0, seconds: 0, saved: 0, notes: 0, progress: 0, week: 0 };
  const weekAgo = Date.now() - 7 * 86400000;
  for (const item of Object.values(personal.entries)) {
    if (item.value === null || item.value === false) continue;
    const [id, kind] = item.key.split('/');
    if (!byId.has(id)) continue;
    if (kind === 'listenDone' || (kind === 'readDone' && !val(id, 'listenDone'))) {
      result.finished++;
      result.seconds += durationOf(id);
      if (item.changed > weekAgo) result.week++;
    } else if (kind === 'listen' && !isDone(id)) {
      result.seconds += listenedSeconds(id);
      if (inProgress(id)) result.progress++;
    } else if (kind === 'favorite') result.saved++;
    else if (kind === 'note') result.notes++;
  }
  return result;
}

// ───────────────────────── Player ─────────────────────────
const player = createPlayer({
  audio: $('#audio'),
  onProgress(id, seconds, length, force) {
    const info = audioIdx[id];
    const manifest = manifests.get(id);
    const point = manifest?.paragraphs?.findLast(p => p.seconds <= seconds);
    put(id, 'listen', {
      seconds: Math.round(seconds * 10) / 10,
      edition: info?.[1] || manifest?.edition || '',
      duration: Math.round(length || durationOf(id)),
      ...(point ? { anchor: point.anchor, offset: Math.round((seconds - point.seconds) * 10) / 10 } : {}),
    }, force ? 'soon' : 'lazy');
    if (length > 120 && seconds >= length - 25 && !isDone(id)) put(id, 'listenDone', true);
  },
  onEnded(id, { stopHere }) {
    flushTally();
    if (!isDone(id)) put(id, 'listenDone', true);
    refreshRows([id]);
    if (stopHere) { toast('Sleep timer: paused at the end of the sermon'); return; }
    if (!settings.autoplay) return;
    const next = nextAfter(id);
    if (next) play(next, { autoplay: true });
  },
  onChange: () => updatePlayerUI(),
  onError: error => toast(error.name === 'NotAllowedError' ? 'Tap play to start listening' : error.message || 'Playback failed'),
});
player.setRate(settings.rate);
player.bindRemote({
  nexttrack: () => { const next = nextAfter(player.state.id); if (next) play(next); },
  previoustrack: () => player.seek(0),
});

async function getManifest(id) {
  if (manifests.has(id)) return manifests.get(id);
  const local = await S.download(id).catch(() => null);
  const manifest = local?.recording?.paragraphs ? local.recording : await S.content(`/audio/${id}.json`).catch(() => null);
  if (manifest) manifests.set(id, manifest);
  return manifest;
}

function nextAfter(id) {
  const upcoming = queue().filter(other => other !== id);
  if (upcoming.length) return upcoming[0];
  if (!settings.continueVolume) return null;
  const item = byId.get(id);
  if (!item) return null;
  const start = order.get(id);
  for (let i = start + 1; i < items.length; i++) {
    const other = items[i];
    if ((other.volume ?? null) !== (item.volume ?? null)) break;
    if (hasAudio(other.id) && !isDone(other.id)) return other.id;
  }
  return null;
}

async function resumeAt(id, duration, edition) {
  const saved = val(id, 'listen');
  if (!saved?.seconds) return 0;
  let seconds = saved.seconds;
  if (saved.edition && edition && saved.edition !== edition && saved.anchor) {
    const manifest = await getManifest(id);
    const paragraphs = manifest?.paragraphs || [];
    const index = paragraphs.findIndex(p => p.anchor === saved.anchor);
    if (index >= 0) seconds = Math.min(paragraphs[index].seconds + (saved.offset || 0), paragraphs[index + 1]?.seconds ?? duration);
  }
  if (seconds >= duration - 30) return 0;
  return Math.max(0, seconds - 2);
}

async function play(id, { at, autoplay = true } = {}) {
  if (player.state.id === id && at === undefined) return player.toggle();
  const item = byId.get(id);
  if (!item) return;
  let info = audioIdx[id];
  if (!info) {
    const manifest = await getManifest(id);
    if (!manifest) { toast('Audio isn’t available for this sermon yet'); return; }
    info = [manifest.seconds, manifest.edition];
  }
  const [duration, edition] = info;
  if (player.state.id === id) { player.seek(at); if (autoplay) player.play(); return; }
  const local = downloaded.has(id) ? await S.download(id).catch(() => null) : null;
  if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; }
  let src = S.url(`/audio/${id}.mp3?v=${encodeURIComponent(edition)}`);
  if (local?.audio && (!local.recording?.edition || local.recording.edition === edition)) src = objectUrl = URL.createObjectURL(local.audio);
  else if (!navigator.onLine) { toast('You’re offline. Download sermons to listen without a connection.'); return; }
  const start = at ?? await resumeAt(id, duration, edition);
  if (queue().includes(id)) put('account', 'queue', queue().filter(other => other !== id));
  flushTally();
  await player.load({ id, src, title: titleOf(item), subtitle: [t(volumeName(item)), refOf(item)].filter(Boolean).join(' · '), duration, at: start, autoplay, artwork });
  getManifest(id).then(() => updateLiveTranscript(true));
  refreshRows();
}

function setQueue(list) {
  put('account', 'queue', [...new Set(list)].filter(id => byId.has(id)).slice(0, 500));
}
function addToQueue(id, { next = false } = {}) {
  const list = queue().filter(other => other !== id);
  if (next) list.unshift(id); else list.push(id);
  setQueue(list);
  toast(next ? 'Will play next' : 'Added to Up next', { label: 'Undo', run: () => setQueue(queue().filter(other => other !== id)) });
}

function updatePlayerUI() {
  const st = player.state;
  const mini = $('#mini');
  const active = Boolean(st.id);
  if (mini.hidden === active) {
    mini.hidden = !active;
    document.body.classList.toggle('has-player', active);
  }
  if (!active) { if (!$('#np').hidden) closeNowPlaying(); lastPlayKey = ''; return; }
  const item = byId.get(st.id);
  const time = player.time;
  const length = player.length || durationOf(st.id);
  const playing = player.playing;
  const titleKey = st.id;
  if (titleKey !== lastTitleKey) {
    lastTitleKey = titleKey;
    $('#mini-title').textContent = titleOf(item);
    $('#mini-sub').textContent = st.subtitle;
    $('#mini-cover').innerHTML = cover(item, 'xs');
    $('#np-title').textContent = titleOf(item);
    $('#np-sub').innerHTML = `${item.scripture ? `<a href="#book/${slugBook(parseScripture(item.scripture)?.book || '')}" data-close-np>${escape(refOf(item))}</a> · ` : ''}<a href="#volume/${item.volume || 'supplement'}" data-close-np>${escape(volumeName(item))}</a>${item.number != null ? ` · No. ${escape(issueNumber(item))}` : ''}`;
    $('#np-art').innerHTML = cover(item, 'xl');
    $('#np-eyebrow').textContent = preachingDate(item) ? `${t('Preached')} ${dateString(preachingDate(item), 'long')}` : 'Now playing';
    renderNpActions();
  }
  const pct = length ? Math.min(100, (time / length) * 100) : 0;
  $('#mini-bar').style.width = `${pct}%`;
  const range = $('#np-range');
  if (!range.matches(':active')) {
    range.value = String(Math.round(pct * 10));
    range.style.setProperty('--fill', `${pct}%`);
    $('#np-elapsed').textContent = clock(time);
    $('#np-left').textContent = `-${clock(Math.max(0, length - time))}`;
  }
  const playKey = `${st.id}:${playing}:${st.loading}`;
  if (playKey !== lastPlayKey) {
    lastPlayKey = playKey;
    for (const button of $$('[data-action="toggle"]')) {
      button.innerHTML = st.loading && !playing ? '<span class="spinner"></span>' : icon(playing ? 'pause' : 'play');
      button.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    }
    document.body.classList.toggle('is-playing', playing);
    refreshPlayButtons();
  }
  $$('[data-speed-label]').forEach(el => { const text = `${Number(st.rate.toFixed(2))}×`; if (el.textContent !== text) el.textContent = text; });
  const sleepText = st.sleepEnd ? 'End' : st.sleepAt ? clock((st.sleepAt - Date.now()) / 1000) : '';
  $$('[data-sleep-label]').forEach(el => { if (el.textContent !== sleepText) el.textContent = sleepText; });
  if (!$('#np').hidden) updateLiveTranscript();
  followAlong();
  tallyListening();
}

function updateSkipLabels() {
  $$('[data-skip-back]').forEach(el => { el.textContent = settings.skipBack; });
  $$('[data-skip-fwd]').forEach(el => { el.textContent = settings.skipFwd; });
  $$('[data-action="skip-back"]').forEach(el => el.setAttribute('aria-label', `Back ${settings.skipBack} seconds`));
  $$('[data-action="skip-fwd"]').forEach(el => el.setAttribute('aria-label', `Forward ${settings.skipFwd} seconds`));
}

function refreshPlayButtons() {
  const st = player.state;
  for (const button of $$('[data-row] .row-play, [data-card-play]')) {
    const id = button.dataset.id;
    const on = st.id === id && player.playing;
    const iconEl = button.querySelector('.row-play-icon, .card-play-icon');
    if (iconEl) iconEl.innerHTML = icon(on ? 'pause' : 'play');
    button.closest('[data-row]')?.classList.toggle('is-current', st.id === id);
  }
  const hero = $('[data-hero]');
  if (hero) updateHeroPlay(hero.dataset.hero);
}

function renderNpActions() {
  const id = player.state.id;
  if (!id) return;
  const saved = isSaved(id);
  const done = isDone(id);
  $('#np-actions').innerHTML = `
    <button type="button" class="np-act" data-action="save" data-id="${id}" aria-pressed="${saved}">${icon(saved ? 'bookmark-fill' : 'bookmark')}<span>${saved ? 'Saved' : 'Save'}</span></button>
    <button type="button" class="np-act" data-action="done" data-id="${id}" aria-pressed="${done}">${icon(done ? 'check-circle' : 'check')}<span>${done ? 'Finished' : 'Mark finished'}</span></button>
    <a class="np-act" href="${sermonLink(id)}" data-close-np>${icon('text')}<span>Transcript</span></a>
    <a class="np-act" href="#queue" data-close-np>${icon('queue')}<span>Up next${queue().length ? ` (${queue().length})` : ''}</span></a>`;
  const next = nextAfter(id);
  const nextItem = next && byId.get(next);
  $('#np-next').innerHTML = nextItem ? `<span class="np-next-label">${queue().length ? 'Up next' : 'Next in this volume'}</span><button type="button" class="np-next-item" data-action="play" data-id="${next}" data-at="resume">${cover(nextItem, 'xs')}<span><strong>${escape(titleOf(nextItem))}</strong><small>${metaLine(nextItem)}</small></span>${icon('play')}</button>` : '';
}

async function updateLiveTranscript(force = false) {
  const id = player.state.id;
  const panel = $('#np-live');
  const manifest = id && manifests.get(id);
  if (!manifest?.paragraphs?.length) { panel.hidden = true; return; }
  const point = manifest.paragraphs.findLast(p => p.seconds <= player.time) || manifest.paragraphs[0];
  const key = `${id}/${point.anchor}`;
  if (key === liveKey && !force) return;
  liveKey = key;
  const text = await sermonText(id);
  if (player.state.id !== id) return;
  const block = text?.blocks?.find(b => b.id === point.anchor);
  panel.hidden = !block;
  if (block) Object.assign($('#np-live-text'), { textContent: block.text, ...direction(text) });
}

// Redraws the page when newly published translations concern it, but never while something is being typed.
const staleTitle = () => reading && JSON.stringify(titles[reading.id]) !== reading.titled;
function titlesChanged() {
  if (!document.body.classList.contains('ready') || (reading && !staleTitle())) return;
  if (document.activeElement?.matches('input, textarea') || $$('textarea').some(field => field.value.trim())) return;
  render({ keepScroll: true });
}
const checkTranslations = () => refreshTitles().then(changed => { if (changed || staleTitle()) titlesChanged(); });

const direction = text => (text?.language === language.code ? { lang: language.tag, dir: language.dir } : { lang: 'en', dir: 'ltr' });

// The reader's language when it has been translated, otherwise the English.
async function sermonText(id, code = textLanguage(id)) {
  const key = `${code}/${id}`;
  if (textCache.has(key)) return textCache.get(key);
  const local = downloaded.has(id) || !navigator.onLine ? await S.download(id).catch(() => null) : null;
  const kept = local?.text && (local.text.language || 'eng') === code ? local.text : null;
  const text = kept || await S.content(`/library/texts/${code}/${id}.json`).catch(() => null) ||
    (code === 'eng' ? await S.content(`/library/sermons/${id}.json`).catch(() => null) : await sermonText(id, 'eng'));
  // The English shown while a translation can't be reached is not kept in its place.
  if (text && (text.language || 'eng') === code) {
    textCache.set(key, text);
    if (textCache.size > 12) textCache.delete(textCache.keys().next().value);
  }
  return text;
}

function openNowPlaying() {
  if (!player.state.id) return;
  const np = $('#np');
  np.hidden = false;
  document.body.classList.add('np-open');
  requestAnimationFrame(() => np.classList.add('open'));
  lastTitleKey = '';
  updatePlayerUI();
  updateLiveTranscript(true);
  if (!history.state?.np) history.pushState({ np: true }, '', location.href);
}
function closeNowPlaying(fromHistory = false) {
  const np = $('#np');
  if (np.hidden) return false;
  np.classList.remove('open');
  document.body.classList.remove('np-open');
  setTimeout(() => { if (!np.classList.contains('open')) np.hidden = true; }, 260);
  if (!fromHistory && history.state?.np) history.back();
  return true;
}

function speedSheet() {
  const presets = [0.8, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
  openSheet(`<h2 id="sheet-title">Playback speed</h2>
    <div class="speed-big"><button type="button" class="icon-btn" data-step="-0.05" aria-label="Slower">−</button><output id="speed-out">${player.state.rate.toFixed(2)}×</output><button type="button" class="icon-btn" data-step="0.05" aria-label="Faster">+</button></div>
    <input type="range" id="speed-range" min="0.5" max="3" step="0.05" value="${player.state.rate}" aria-label="Playback speed">
    <div class="chips">${presets.map(p => `<button type="button" class="chip" data-rate="${p}" aria-pressed="${Math.abs(player.state.rate - p) < 0.001}">${p}×</button>`).join('')}</div>
    <p class="muted small">Your speed is remembered${email ? ' and synced to your other devices' : ''}.</p>`, root => {
    const set = rate => {
      rate = Math.round(Math.min(3, Math.max(0.5, rate)) * 100) / 100;
      saveSettings({ rate });
      root.querySelector('#speed-out').textContent = `${rate.toFixed(2)}×`;
      root.querySelector('#speed-range').value = rate;
      root.querySelectorAll('[data-rate]').forEach(b => b.setAttribute('aria-pressed', Math.abs(rate - Number(b.dataset.rate)) < 0.001));
    };
    root.querySelector('#speed-range').oninput = e => set(Number(e.target.value));
    root.querySelectorAll('[data-rate]').forEach(b => { b.onclick = () => set(Number(b.dataset.rate)); });
    root.querySelectorAll('[data-step]').forEach(b => { b.onclick = () => set(player.state.rate + Number(b.dataset.step)); });
  });
}

function sleepSheet() {
  const st = player.state;
  const choices = [[0, 'Off'], [5, '5 minutes'], [10, '10 minutes'], [15, '15 minutes'], [30, '30 minutes'], [45, '45 minutes'], [60, '1 hour'], ['end', 'End of this sermon']];
  const current = st.sleepEnd ? 'end' : st.sleepAt ? 'timer' : 0;
  openSheet(`<h2 id="sheet-title">Sleep timer</h2>${st.sleepAt ? `<p class="muted">Pausing in ${clock((st.sleepAt - Date.now()) / 1000)}</p>` : ''}
    <div class="menu">${choices.map(([value, label]) => `<button type="button" class="menu-item" data-sleep="${value}" aria-pressed="${String(value) === String(current)}">${icon(value === 0 ? 'close' : 'timer')}<span>${label}</span>${String(value) === String(current) ? icon('check', 'i trail') : ''}</button>`).join('')}</div>`, root => {
    root.querySelectorAll('[data-sleep]').forEach(b => {
      b.onclick = () => {
        const value = b.dataset.sleep === 'end' ? 'end' : Number(b.dataset.sleep);
        player.setSleep(value);
        closeSheet();
        toast(value === 0 ? 'Sleep timer off' : value === 'end' ? 'Will pause at the end of this sermon' : `Will pause in ${value} minutes`);
      };
    });
  });
}

// ───────────────────────── Rows & lists ─────────────────────────
function row(item, opts = {}) {
  const id = item.id;
  const done = isDone(id);
  const saved = isSaved(id);
  const audio = hasAudio(id);
  const current = player.state.id === id;
  const on = current && player.playing;
  const p = progressOf(id);
  const started = inProgress(id);
  const length = durationOf(id);
  const time = started ? `${minutes(length - listenedSeconds(id))} left` : audio ? minutes(length) : `${Math.max(1, Math.round((item.words || 0) / 230))} min read`;
  const dl = downloaded.has(id);
  const lead = opts.rank != null ? `<span class="row-rank">${opts.rank}</span>` : '';
  return `<div class="row${done ? ' is-done' : ''}${current ? ' is-current' : ''}" data-row="${id}">${lead}
    ${audio ? `<button type="button" class="row-play" data-action="play" data-id="${id}" aria-label="${t(on ? 'Pause' : 'Play')} ${escape(titleOf(item))}">${cover(item, 'sm')}<span class="row-play-icon">${icon(on ? 'pause' : 'play')}</span></button>` : `<a class="row-play" href="${sermonLink(id)}" aria-hidden="true" tabindex="-1">${cover(item, 'sm')}<span class="row-play-icon">${icon('text')}</span></a>`}
    <a class="row-main" href="${sermonLink(id)}">
      <span class="row-title">${escape(titleOf(item))}</span>
      <span class="row-meta">${metaLine(item, opts)}</span>
      <span class="row-status">${started ? `<span class="bar" aria-label="${Math.round(p * 100)}% listened"><span style="width:${(p * 100).toFixed(1)}%"></span></span>` : ''}<span class="row-time">${done ? `${icon('check-circle', 'i tiny ok')}Finished` : escape(time)}</span>${saved ? icon('bookmark-fill', 'i tiny accent') : ''}${dl ? icon('downloaded', 'i tiny') : ''}</span>
    </a>
    <div class="row-side">${opts.queue ? `<button type="button" class="icon-btn sm" data-action="queue-up" data-id="${id}" aria-label="Move up">${icon('up')}</button><button type="button" class="icon-btn sm" data-action="queue-down" data-id="${id}" aria-label="Move down">${icon('down')}</button><button type="button" class="icon-btn sm" data-action="queue-remove" data-id="${id}" aria-label="Remove from Up next">${icon('close')}</button>` : `<button type="button" class="icon-btn sm" data-action="menu" data-id="${id}" aria-label="${t('More options')}: ${escape(titleOf(item))}">${icon('more')}</button>`}</div>
  </div>`;
}

function refreshRows(ids) {
  const wanted = ids ? new Set(ids) : null;
  for (const el of $$('[data-row]')) {
    const id = el.dataset.row;
    if (wanted && !wanted.has(id)) continue;
    const item = byId.get(id);
    if (!item) continue;
    const opts = safeJson(el.closest('[data-list-opts]')?.dataset.listOpts);
    const rank = el.querySelector('.row-rank')?.textContent;
    el.outerHTML = row(item, { ...opts, ...(rank ? { rank } : {}) });
  }
  const hero = $('[data-hero]');
  if (hero && (!wanted || wanted.has(hero.dataset.hero))) renderHeroActions(hero.dataset.hero);
  if (player.state.id) renderNpActions();
}

// Renders long lists in pages as the reader scrolls.
function mountList(container, ids, opts = {}) {
  if (!container) return;
  container.dataset.listOpts = JSON.stringify(opts);
  container.innerHTML = '';
  if (!ids.length) { container.innerHTML = `<div class="empty">${opts.empty || 'Nothing here yet.'}</div>`; return; }
  const list = document.createElement('div');
  list.className = 'rows';
  container.append(list);
  let shown = 0;
  const step = 40;
  const sentinel = document.createElement('div');
  sentinel.className = 'sentinel';
  const more = () => {
    const slice = ids.slice(shown, shown + step);
    list.insertAdjacentHTML('beforeend', slice.map((id, i) => row(byId.get(id), { ...opts, ...(opts.ranked ? { rank: shown + i + 1 } : {}) })).join(''));
    shown += slice.length;
    if (shown >= ids.length) { observer.disconnect(); sentinel.remove(); }
  };
  const observer = new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) more(); }, { rootMargin: '800px' });
  more();
  if (shown < ids.length) { container.append(sentinel); observer.observe(sentinel); }
}

function progressBar(done, total, label) {
  const pct = total ? (done / total) * 100 : 0;
  return `<div class="meter" role="img" aria-label="${escape(label || `${done} of ${total}`)}"><span style="width:${pct.toFixed(1)}%"></span></div>`;
}

function card(item, kind = 'continue') {
  const id = item.id;
  const p = progressOf(id);
  const on = player.state.id === id && player.playing;
  const left = durationOf(id) - listenedSeconds(id);
  return `<div class="card" data-row-card="${id}">
    <button type="button" class="card-art" data-action="play" data-card-play data-id="${id}" aria-label="${t(on ? 'Pause' : 'Play')} ${escape(titleOf(item))}">${cover(item, 'md')}<span class="card-play-icon">${icon(on ? 'pause' : 'play')}</span></button>
    <a class="card-body" href="${sermonLink(id)}"><strong>${escape(titleOf(item))}</strong><small>${kind === 'continue' ? `${minutes(left)} left` : metaLine(item)}</small></a>
    ${kind === 'continue' ? progressBar(p, 1, `${Math.round(p * 100)}% listened`) : ''}
  </div>`;
}

// ───────────────────────── Routing ─────────────────────────
function parseRoute() {
  const path = location.pathname.replace(/\/+$/, '');
  if (!location.hash || location.hash === '#') {
    if (path === '/privacy') return { page: 'privacy' };
    if (path === '/terms') return { page: 'privacy' };
    if (path === '/admin') return { page: 'admin' };
    if (path === '/delete-account') return { page: 'delete-account' };
    const direct = /^\/sermon\/([a-z0-9-]+)$/.exec(path);
    if (direct) return { page: 'sermon', a: direct[1] };
  }
  const [route, query = ''] = location.hash.slice(1).split('?');
  const [page = 'home', a = '', b = ''] = route.split('/');
  return { page: page || 'home', a: decodeURIComponent(a), b: decodeURIComponent(b), params: new URLSearchParams(query) };
}

function setNav(page) {
  const section = { volume: 'browse', book: 'browse', year: 'browse', sermon: null }[page] ?? page;
  $$('[data-nav]').forEach(a => a.dataset.nav === section ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'));
}

async function render({ keepScroll = false } = {}) {
  saveReading();
  const current = ++renderId;
  const route = parseRoute();
  setNav(route.page);
  const views = { home: homeView, browse: browseView, volume: volumeView, book: bookView, year: yearView, search: searchView, library: libraryView, queue: queueView, sermon: sermonView, account: accountView, admin: adminView, translations: translationsView, privacy: privacyView, 'delete-account': deleteAccountView };
  const view = views[route.page] || homeView;
  if (route.page !== 'sermon') reading = null;
  const y = keepScroll ? window.scrollY : route.page === 'sermon' ? 0 : scrollMemory.get(location.hash);
  if (!keepScroll) window.scrollTo(0, 0);
  await view(route, current);
  if (current !== renderId) return;
  if (y) requestAnimationFrame(() => window.scrollTo(0, y));
  main.classList.remove('enter');
  void main.offsetWidth;
  if (!keepScroll) main.classList.add('enter');
}

function pageHead(title, sub = '', extra = '') {
  return `<header class="page-head"><div><h1>${title}</h1>${sub ? `<p class="muted">${sub}</p>` : ''}</div>${extra}</header>`;
}

// ───────────────────────── Views ─────────────────────────
function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Good evening' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

function homeView() {
  document.title = 'Spurgeon’s Sermons';
  const listenable = items.filter(item => hasAudio(item.id));
  const continuing = Object.values(personal.entries)
    .filter(e => e.key.endsWith('/listen') && e.value && inProgress(e.key.split('/')[0]))
    .sort((a, b) => b.changed - a.changed).map(e => byId.get(e.key.split('/')[0])).filter(Boolean).slice(0, 12);
  const upNext = queue().slice(0, 4);
  const st = stats();
  const pick = dailyPick(listenable.filter(item => !isDone(item.id)).length ? listenable.filter(item => !isDone(item.id)) : listenable);
  const streakDays = streak();
  const week = [...Array(7)].map((_, i) => { const key = today(6 - i); return { key, seconds: days()[key] || 0, label: new Date(Date.now() - (6 - i) * 86400000).toLocaleDateString(locale.tag, { weekday: 'narrow' }) }; });
  const weekMax = Math.max(1800, ...week.map(d => d.seconds));
  const weekTotal = week.reduce((sum, d) => sum + d.seconds, 0);
  const recentDone = Object.values(personal.entries).filter(e => e.key.endsWith('/listenDone') && e.value).sort((a, b) => b.changed - a.changed).map(e => e.key.split('/')[0]).filter(id => byId.has(id)).slice(0, 5);
  // Suggest continuing the most recently touched volume.
  const lastVolumeId = Object.values(personal.entries).filter(e => /\/(listen|listenDone)$/.test(e.key) && e.value).sort((a, b) => b.changed - a.changed).map(e => byId.get(e.key.split('/')[0])).find(item => item?.volume);
  const volumeNext = lastVolumeId ? items.find(item => item.volume === lastVolumeId.volume && hasAudio(item.id) && !isDone(item.id) && !inProgress(item.id)) : null;
  const popular = ['Psalms', 'John', 'Isaiah', 'Romans', 'Hebrews', 'Matthew', 'Luke', 'Genesis', 'Song of Solomon', 'Revelation'];
  const sermonOfDay = pick ? `<section class="feature" style="--h:${hue(pick)}">
      <div class="feature-art">${cover(pick, 'lg')}</div>
      <div class="feature-body">
        <span class="eyebrow">${icon('spark', 'i tiny')} Sermon of the day</span>
        <h2><a href="${sermonLink(pick.id)}">${escape(titleOf(pick))}</a></h2>
        <p class="feature-meta">${metaLine(pick, { date: true })}</p>
        <div class="btn-row"><button type="button" class="btn primary" data-action="play" data-id="${pick.id}">${icon('play')} ${inProgress(pick.id) ? 'Resume' : 'Listen'} · ${minutes(durationOf(pick.id))}</button><button type="button" class="btn ghost" data-action="queue-add" data-id="${pick.id}">${icon('queue-add')} Up next</button></div>
      </div></section>` : '';
  main.innerHTML = `
    <header class="home-head">
      <div><p class="eyebrow">${new Date().toLocaleDateString(locale.tag, { weekday: 'long', month: 'long', day: 'numeric' })}</p><h1>${greeting()}</h1></div>
      ${!email && !native ? `<a class="btn ghost sm" href="#account">${icon('sync')} Sign in to sync</a>` : !email ? `<a class="btn ghost sm" href="#account">${icon('user')} Sign in</a>` : ''}
    </header>
    <section class="panel mission"><h2>Every sermon, free for everyone</h2>
      <p>With open AI models and computers lent by volunteers, this project is translating and narrating every published sermon of Charles Spurgeon, and giving it all to the public domain. Anyone may read, hear, copy and share it freely.</p>
      <p class="muted small" data-mission-progress></p><a class="link" href="#translations">See progress or help</a></section>
    ${continuing.length ? `<section class="block"><div class="block-head"><h2>Continue listening</h2><a class="link" href="#library">See all</a></div><div class="cards scroller">${continuing.map(item => card(item)).join('')}</div></section>` : ''}
    <div class="home-grid">
      ${sermonOfDay}
      <section class="panel stats-panel">
        <div class="block-head"><h2>Your listening</h2>${streakDays ? `<span class="pill flame">${icon('flame', 'i tiny')} ${streakDays}-day streak</span>` : ''}</div>
        <div class="stat-row">
          <div class="stat"><strong>${st.finished.toLocaleString()}</strong><small>finished</small></div>
          <div class="stat"><strong>${hoursLabel(st.seconds)}</strong><small>listened</small></div>
          <div class="stat"><strong>${st.progress}</strong><small>in progress</small></div>
        </div>
        ${progressBar(st.finished, items.length, `${st.finished} of ${items.length} sermons finished`)}
        <p class="muted small">${st.finished.toLocaleString()} of ${items.length.toLocaleString()} sermons · ${((st.finished / (items.length || 1)) * 100).toFixed(1)}% of the collection</p>
        <div class="week" aria-label="Listening in the last 7 days: ${minutes(weekTotal)}">${week.map(d => `<div class="week-day${d.key === today() ? ' is-today' : ''}"><span class="week-bar"><span style="height:${Math.max(d.seconds ? 6 : 0, (d.seconds / weekMax) * 100)}%"></span></span><small>${d.label}</small></div>`).join('')}</div>
        <p class="muted small">${weekTotal ? `${minutes(weekTotal)} this week` : 'Listen a little each day to build a streak.'}</p>
      </section>
    </div>
    ${upNext.length ? `<section class="block"><div class="block-head"><h2>Up next</h2><a class="link" href="#queue">Edit</a></div><div data-list="upnext"></div></section>` : ''}
    ${volumeNext ? `<section class="block"><div class="block-head"><h2>Next in Volume ${volumeNext.volume}</h2><a class="link" href="#volume/${volumeNext.volume}">Open volume</a></div><div data-list="volnext"></div></section>` : ''}
    <section class="block"><div class="block-head"><h2>Explore by book</h2><a class="link" href="#browse" data-browse-tab="scripture">All books</a></div>
      <div class="chips">${popular.map(book => `<a class="chip" href="#book/${slugBook(book)}">${escape(book)}</a>`).join('')}</div></section>
    ${recentDone.length ? `<section class="block"><div class="block-head"><h2>Recently finished</h2><a class="link" href="#library/finished">See all</a></div><div data-list="recent"></div></section>` : ''}
    ${!continuing.length && !st.finished ? `<section class="panel welcome"><h2>Welcome</h2><p>All ${items.length.toLocaleString()} of Spurgeon’s published sermons, read aloud. Your place in every sermon is saved automatically. ${native ? '' : 'Sign in to keep your progress on every device.'}</p><div class="btn-row"><a class="btn primary" href="#volume/1">Start with Volume 1</a><a class="btn ghost" href="#browse">Browse the library</a></div></section>` : ''}`;
  const missionProgress = $('[data-mission-progress]');
  languageList().then(({ languages }) => {
    const translated = languages.filter(entry => entry.code !== 'eng' && entry.sermons);
    const count = translated.reduce((sum, entry) => sum + entry.sermons, 0);
    missionProgress.textContent = [listenable.length && `${listenable.length.toLocaleString()} sermons narrated in English`, count && `${count.toLocaleString()} translations published in ${translated.length} languages`].filter(Boolean).join(' · ');
  });
  mountList($('[data-list="upnext"]'), upNext);
  if (volumeNext) mountList($('[data-list="volnext"]'), [volumeNext.id], { volume: false });
  mountList($('[data-list="recent"]'), recentDone);
}

function volumeSummary() {
  const map = new Map();
  for (const item of items) {
    const key = item.volume || 'supplement';
    if (!map.has(key)) map.set(key, { key, volume: item.volume || null, years: new Set(), count: 0, done: 0, seconds: 0, collection: item.collection });
    const v = map.get(key);
    v.count++;
    if (isDone(item.id)) v.done++;
    v.seconds += hasAudio(item.id) ? durationOf(item.id) : 0;
    if (item.publicationYear) v.years.add(item.publicationYear);
  }
  return [...map.values()];
}

function browseView(route) {
  document.title = 'Browse · Spurgeon’s Sermons';
  if (route.a) browseTab = route.a;
  const tabs = [['volumes', 'Volumes'], ['scripture', 'Scripture'], ['years', 'Years']];
  let body = '';
  if (browseTab === 'scripture') {
    const counts = new Map();
    const done = new Map();
    for (const item of items) {
      const ref = parseScripture(item.scripture);
      if (!ref) continue;
      counts.set(ref.book, (counts.get(ref.book) || 0) + 1);
      if (isDone(item.id)) done.set(ref.book, (done.get(ref.book) || 0) + 1);
    }
    const group = name => BOOKS.filter(book => counts.has(book) && testament(book) === name).map(book => `<a class="book" href="#book/${slugBook(book)}"><span class="book-name">${escape(book)}</span><span class="book-count">${counts.get(book)}</span>${done.get(book) ? `<span class="book-done" style="width:${(done.get(book) / counts.get(book)) * 100}%"></span>` : ''}</a>`).join('');
    body = `<section class="block"><h2 class="sub">Old Testament</h2><div class="books">${group('Old Testament')}</div></section><section class="block"><h2 class="sub">New Testament</h2><div class="books">${group('New Testament')}</div></section>`;
  } else if (browseTab === 'years') {
    const years = new Map();
    let undated = 0;
    for (const item of items) {
      const y = preachingYear(item);
      if (!y) { undated++; continue; }
      if (!years.has(y)) years.set(y, { count: 0, done: 0 });
      years.get(y).count++;
      if (isDone(item.id)) years.get(y).done++;
    }
    const sorted = [...years.entries()].sort((a, b) => a[0] - b[0]);
    body = `<p class="muted">Sermons by the year Spurgeon preached them, where the date is recorded.</p><div class="years">${sorted.map(([y, v]) => `<a class="year" href="#year/${y}"><strong>${y}</strong><small>${v.count} sermons</small>${progressBar(v.done, v.count)}</a>`).join('')}<a class="year" href="#year/undated"><strong>Undated</strong><small>${undated} sermons</small></a></div>`;
  } else {
    const volumes = volumeSummary();
    body = `<div class="volumes">${volumes.map(v => `<a class="volume" href="#volume/${v.key}">${volumeCover(v.volume, [...v.years].join('–'))}<span class="volume-body"><strong>${v.volume ? `Volume ${v.volume}` : 'Supplement'}</strong><small>${v.volume ? `${v.volume <= 6 ? 'New Park Street' : 'Metropolitan Tabernacle'} · ${[...v.years][0] || ''}` : escape(v.collection || 'Additional sermons')}</small><small>${v.count} sermons · ${hoursLabel(v.seconds)}</small>${progressBar(v.done, v.count, `${v.done} of ${v.count} finished`)}${v.done ? `<small class="ok">${v.done} of ${v.count} finished</small>` : ''}</span></a>`).join('')}</div>`;
  }
  main.innerHTML = `${pageHead('Browse', `${items.length.toLocaleString()} sermons from the New Park Street and Metropolitan Tabernacle Pulpit`)}
    <div class="segmented" role="tablist">${tabs.map(([key, label]) => `<a role="tab" href="#browse/${key}" aria-selected="${key === browseTab}">${label}</a>`).join('')}</div>${body}`;
  localStorage.setItem('spurgeon-browse-tab', browseTab);
}

function collectionView({ title, eyebrow, sub, ids, sorts, defaultSort, opts = {}, back }) {
  const key = `spurgeon-sort/${location.hash.split('/')[0]}`;
  let sort = localStorage.getItem(key) || defaultSort;
  if (!sorts.some(([k]) => k === sort)) sort = defaultSort;
  let filter = 'all';
  const done = ids.filter(isDone).length;
  const total = ids.reduce((sum, id) => sum + (hasAudio(id) ? durationOf(id) : 0), 0);
  const playable = ids.filter(id => hasAudio(id));
  main.innerHTML = `${back ? `<a class="back" href="${back[0]}">${icon('left')} ${escape(back[1])}</a>` : ''}
    <header class="collection-head">
      <div><p class="eyebrow">${eyebrow}</p><h1>${title}</h1><p class="muted">${sub ? `${sub} · ` : ''}${ids.length} sermons · ${hoursLabel(total)} of audio</p>
      <div class="collection-progress">${progressBar(done, ids.length)}<small>${done} of ${ids.length} finished</small></div></div>
      <div class="btn-row"><button type="button" class="btn primary" data-action="play-collection">${icon('play')} ${playable.some(inProgress) ? 'Continue' : done ? 'Play next unfinished' : 'Play from the start'}</button><button type="button" class="btn ghost" data-action="queue-collection">${icon('queue-add')} Queue unfinished</button></div>
    </header>
    <div class="list-tools">
      <div class="chips" role="group" aria-label="Filter">${[['all', 'All'], ['unfinished', 'Unfinished'], ['progress', 'In progress'], ['finished', 'Finished']].map(([k, l]) => `<button type="button" class="chip" data-filter="${k}" aria-pressed="${k === filter}">${l}</button>`).join('')}</div>
      <label class="select"><span class="sr-only">Sort</span><select id="sort">${sorts.map(([k, l]) => `<option value="${k}" ${k === sort ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    </div>
    <div data-list="collection"></div>`;
  const sorters = {
    printed: (a, b) => order.get(a) - order.get(b),
    'printed-desc': (a, b) => order.get(b) - order.get(a),
    preached: (a, b) => (preachingDate(byId.get(a)) || '9999').localeCompare(preachingDate(byId.get(b)) || '9999') || order.get(a) - order.get(b),
    title: (a, b) => titleOf(byId.get(a)).localeCompare(titleOf(byId.get(b))),
    shortest: (a, b) => durationOf(a) - durationOf(b),
    longest: (a, b) => durationOf(b) - durationOf(a),
    scripture: (a, b) => { const x = parseScripture(byId.get(a).scripture) || {}; const y = parseScripture(byId.get(b).scripture) || {}; return (x.chapter - y.chapter) || (x.verse - y.verse) || order.get(a) - order.get(b); },
  };
  const draw = () => {
    const filters = { all: () => true, unfinished: id => !isDone(id), progress: inProgress, finished: isDone };
    const list = ids.filter(filters[filter]).sort(sorters[sort]);
    mountList($('[data-list="collection"]'), list, { ...opts, empty: filter === 'finished' ? 'You haven’t finished any of these yet.' : 'Nothing matches this filter.' });
  };
  $$('[data-filter]').forEach(b => { b.onclick = () => { filter = b.dataset.filter; $$('[data-filter]').forEach(x => x.setAttribute('aria-pressed', x === b)); draw(); }; });
  $('#sort').onchange = e => { sort = e.target.value; localStorage.setItem(key, sort); draw(); };
  main.dataset.collection = JSON.stringify(ids.slice().sort(sorters[defaultSort]));
  draw();
}

function volumeView(route) {
  const isSupplement = route.a === 'supplement';
  const n = Number(route.a);
  const list = items.filter(item => isSupplement ? !item.volume : item.volume === n);
  if (!list.length) return notFound();
  const years = [...new Set(list.map(i => i.publicationYear).filter(Boolean))];
  document.title = `${isSupplement ? 'Supplement' : `Volume ${n}`} · Spurgeon’s Sermons`;
  collectionView({
    title: isSupplement ? 'Supplemental sermons' : `Volume ${n}`,
    eyebrow: isSupplement ? 'Additional collections' : `${n <= 6 ? 'The New Park Street Pulpit' : 'The Metropolitan Tabernacle Pulpit'}`,
    sub: years.join('–'),
    ids: list.map(i => i.id),
    sorts: [['printed', 'Printed order'], ['printed-desc', 'Printed order (reverse)'], ['preached', 'Date preached'], ['title', 'Title'], ['shortest', 'Shortest first'], ['longest', 'Longest first']],
    defaultSort: 'printed',
    opts: { volume: true },
    back: ['#browse/volumes', 'All volumes'],
  });
}

function bookView(route) {
  const book = bookFromSlug(route.a);
  if (!book) return notFound();
  const list = items.filter(item => parseScripture(item.scripture)?.book === book);
  document.title = `${book} · Spurgeon’s Sermons`;
  collectionView({ title: escape(book), eyebrow: testament(book), sub: '', ids: list.map(i => i.id), sorts: [['scripture', 'Chapter and verse'], ['printed', 'Printed order'], ['preached', 'Date preached'], ['title', 'Title'], ['shortest', 'Shortest first'], ['longest', 'Longest first']], defaultSort: 'scripture', back: ['#browse/scripture', 'All books'] });
}

function yearView(route) {
  const undated = route.a === 'undated';
  const year = Number(route.a);
  const list = items.filter(item => undated ? !preachingYear(item) : preachingYear(item) === year);
  if (!list.length) return notFound();
  document.title = `${undated ? 'Undated' : year} · Spurgeon’s Sermons`;
  collectionView({ title: undated ? 'Undated sermons' : String(year), eyebrow: 'Preached', sub: undated ? 'No recorded preaching date' : `Spurgeon was ${year - 1834} years old`, ids: list.map(i => i.id), sorts: [['preached', 'Date preached'], ['printed', 'Printed order'], ['title', 'Title'], ['shortest', 'Shortest first'], ['longest', 'Longest first']], defaultSort: undated ? 'printed' : 'preached', opts: { date: !undated }, back: ['#browse/years', 'All years'] });
}

function searchView(route) {
  document.title = 'Search · Spurgeon’s Sermons';
  if (route.params?.get('q') != null) search.q = route.params.get('q');
  main.innerHTML = `<div class="search-head">
      <label class="searchbox">${icon('search')}<input type="search" id="q" placeholder="Title, Scripture, sermon number or topic" value="${escape(search.q)}" autocomplete="off" enterkeyhint="search" aria-label="Search sermons"><button type="button" class="icon-btn sm" id="q-clear" aria-label="Clear search" ${search.q ? '' : 'hidden'}>${icon('close')}</button></label>
      <label class="switch"><input type="checkbox" id="q-full" ${search.full ? 'checked' : ''}><span class="switch-ui"></span><span>Search inside sermon text</span></label>
    </div>
    <div class="list-tools">
      <div class="chips" role="group" aria-label="Status">${[['any', 'All'], ['unstarted', 'Not started'], ['progress', 'In progress'], ['finished', 'Finished'], ['saved', 'Saved'], ...(isEnglish() ? [] : [['translated', 'Translated']])].map(([k, l]) => `<button type="button" class="chip" data-status="${k}" aria-pressed="${k === search.status}">${l}</button>`).join('')}</div>
      <div class="tool-selects">
        <label class="select"><span class="sr-only">Length</span><select id="q-length">${[['any', 'Any length'], ['short', 'Under 30 min'], ['medium', '30–45 min'], ['long', 'Over 45 min']].map(([k, l]) => `<option value="${k}" ${k === search.length ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label class="select"><span class="sr-only">Sort</span><select id="q-sort">${[['relevance', 'Best match'], ['printed', 'Volume order'], ['preached', 'Date preached'], ['title', 'Title'], ['shortest', 'Shortest'], ['longest', 'Longest']].map(([k, l]) => `<option value="${k}" ${k === search.sort ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      </div>
    </div>
    <p class="muted small" id="q-count" aria-live="polite"></p>
    <div data-list="search"></div>`;
  const input = $('#q');
  let timer;
  const run = () => runSearch();
  input.oninput = () => {
    search.q = input.value;
    $('#q-clear').hidden = !search.q;
    history.replaceState(history.state, '', search.q ? `#search?q=${encodeURIComponent(search.q)}` : '#search');
    clearTimeout(timer);
    timer = setTimeout(run, search.full ? 350 : 120);
  };
  input.onkeydown = e => { if (e.key === 'Enter') input.blur(); };
  $('#q-clear').onclick = () => { input.value = ''; input.oninput(); input.focus(); };
  $('#q-full').onchange = e => { search.full = e.target.checked; run(); };
  $('#q-length').onchange = e => { search.length = e.target.value; run(); };
  $('#q-sort').onchange = e => { search.sort = e.target.value; run(); };
  $$('[data-status]').forEach(b => { b.onclick = () => { search.status = b.dataset.status; $$('[data-status]').forEach(x => x.setAttribute('aria-pressed', x === b)); run(); }; });
  if (!native || !search.q) setTimeout(() => input.focus({ preventScroll: true }), 50);
  run();
}

async function runSearch() {
  const generation = ++search.generation;
  const q = search.q.trim();
  const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[’']/g, '');
  const terms = norm(q).split(/\s+/).filter(Boolean);
  let ids;
  let scores = new Map();
  if (search.full && q) {
    $('#q-count').textContent = 'Searching the full text…';
    try {
      const result = await S.request(`/api/search?q=${encodeURIComponent(q)}&lang=${language.code}`);
      if (generation !== search.generation) return;
      ids = result.ids.filter(id => byId.has(id));
      ids.forEach((id, i) => scores.set(id, i));
    } catch {
      if (generation !== search.generation) return;
      $('#q-count').textContent = '';
      mountList($('[data-list="search"]'), [], { empty: 'Full-text search needs an internet connection.' });
      return;
    }
  } else if (q) {
    const number = /^\d+$/.test(q) ? Number(q) : null;
    const ref = parseScripture(q);
    ids = [];
    for (const item of items) {
      let score = 0;
      if (number != null && (item.number === number || item.issueAliases?.includes(number))) score = 1000;
      const translated = titles[item.id];
      const title = translated ? `${norm(translated[0])} ${norm(item.title)}` : norm(item.title);
      const scripture = translated ? `${norm(translated[1])} ${norm(item.scripture)}` : norm(item.scripture);
      if (ref && /\d/.test(q) && parseScripture(item.scripture)?.book === ref.book && (!ref.chapter || parseScripture(item.scripture).chapter === ref.chapter)) score += 300;
      if (terms.every(t => title.includes(t) || scripture.includes(t) || norm(item.subtitle).includes(t) || String(preachingYear(item)) === t)) {
        score += title.startsWith(terms.join(' ')) ? 200 : title.includes(terms.join(' ')) ? 120 : 60;
      }
      if (score) { ids.push(item.id); scores.set(item.id, -score); }
    }
  } else {
    ids = items.map(i => i.id);
  }
  const status = { any: () => true, unstarted: id => !isDone(id) && !inProgress(id), progress: inProgress, finished: isDone, saved: isSaved, translated: id => Boolean(titles[id]) }[search.status];
  const length = { any: () => true, short: id => durationOf(id) < 1800, medium: id => durationOf(id) >= 1800 && durationOf(id) <= 2700, long: id => durationOf(id) > 2700 }[search.length];
  ids = ids.filter(id => status(id) && length(id));
  const sorters = {
    relevance: (a, b) => (scores.get(a) ?? 0) - (scores.get(b) ?? 0) || order.get(a) - order.get(b),
    printed: (a, b) => order.get(a) - order.get(b),
    preached: (a, b) => (preachingDate(byId.get(a)) || '9999').localeCompare(preachingDate(byId.get(b)) || '9999'),
    title: (a, b) => titleOf(byId.get(a)).localeCompare(titleOf(byId.get(b))),
    shortest: (a, b) => durationOf(a) - durationOf(b),
    longest: (a, b) => durationOf(b) - durationOf(a),
  };
  ids.sort(sorters[search.sort]);
  $('#q-count').textContent = q ? `${ids.length.toLocaleString()} ${ids.length === 1 ? 'result' : 'results'}` : `${ids.length.toLocaleString()} sermons`;
  mountList($('[data-list="search"]'), ids, { empty: q ? `No sermons match “${escape(q)}”.${search.full ? '' : ' Try searching inside the sermon text.'}` : 'No sermons match these filters.' });
}

async function libraryView(route, current) {
  document.title = 'My library · Spurgeon’s Sermons';
  const tabs = [['progress', 'In progress'], ['saved', 'Saved'], ['finished', 'Finished'], ['history', 'History'], ['notes', 'Notes'], ['downloads', 'Downloads']];
  if (tabs.some(([key]) => key === route.a)) libraryTab = route.a;
  const entries = Object.values(personal.entries);
  const byChange = kind => entries.filter(e => e.key.endsWith(`/${kind}`) && e.value).sort((a, b) => b.changed - a.changed).map(e => e.key.split('/')[0]).filter(id => byId.has(id));
  const st = stats();
  const counts = { progress: st.progress, saved: st.saved, finished: st.finished, notes: st.notes, downloads: downloaded.size };
  main.innerHTML = `${pageHead('My library', email ? `Synced with ${escape(email)}` : native ? 'Saved on this device' : `Saved on this device · <a href="#account">Sign in</a> to sync`)}
    <div class="segmented scrollable" role="tablist">${tabs.map(([k, l]) => `<a role="tab" href="#library/${k}" aria-selected="${k === libraryTab}">${l}${counts[k] ? ` <b>${counts[k]}</b>` : ''}</a>`).join('')}</div>
    <div data-list="library"></div>`;
  // On a phone the tabs are wider than the screen; keep the chosen one in view.
  const bar = $('.segmented', main);
  const chosen = $('[aria-selected="true"]', bar);
  const barBox = bar.getBoundingClientRect();
  const tabBox = chosen.getBoundingClientRect();
  bar.scrollLeft += tabBox.left + tabBox.width / 2 - barBox.left - barBox.width / 2;
  const target = $('[data-list="library"]');
  if (libraryTab === 'progress') mountList(target, byChange('listen').filter(inProgress), { empty: 'Sermons you start will appear here, so you can pick up where you left off.' });
  else if (libraryTab === 'saved') mountList(target, byChange('favorite'), { empty: 'Choose Save on any sermon to keep it here.' });
  else if (libraryTab === 'finished') {
    const ids = [...new Set([...byChange('listenDone'), ...byChange('readDone')])];
    mountList(target, ids, { empty: 'Sermons you finish will be listed here.' });
  } else if (libraryTab === 'history') mountList(target, byChange('listen').slice(0, 300), { empty: 'Your listening history will appear here.' });
  else if (libraryTab === 'notes') {
    const notes = entries.filter(e => e.key.includes('/note/') && e.value?.text).sort((a, b) => b.changed - a.changed);
    target.innerHTML = notes.length ? `<div class="notes-list">${notes.map(n => { const id = n.key.split('/')[0]; const item = byId.get(id); return item ? `<a class="note-card" href="${sermonLink(id, n.value.anchor)}"><small>${escape(titleOf(item))} · ${relativeTime(n.changed)}${n.value.seconds != null ? ` · ${clock(n.value.seconds)}` : ''}</small><p>${escape(n.value.text)}</p></a>` : ''; }).join('')}</div>` : `<div class="empty">Private notes you write on a sermon will be collected here.</div>`;
  } else if (libraryTab === 'downloads') {
    const list = await S.listDownloads();
    const estimate = await navigator.storage?.estimate?.().catch(() => null);
    if (current !== renderId) return; // Another page was opened while the downloads were being counted.
    const saved = list.filter(d => d.audio).length;
    const bytes = list.reduce((sum, d) => sum + d.bytes, 0);
    target.insertAdjacentHTML('beforebegin', `<div class="panel slim"><p>${saved} ${saved === 1 ? 'sermon' : 'sermons'} downloaded · ${(bytes / 1048576).toFixed(0)} MB${estimate?.quota ? ` · ${((estimate.quota - estimate.usage) / 1073741824).toFixed(1)} GB free` : ''}</p>${list.length ? '<button type="button" class="btn ghost sm" data-action="clear-downloads">Remove all</button>' : ''}</div>`);
    mountList(target, list.filter(d => byId.has(d.id)).sort((a, b) => b.savedAt - a.savedAt).map(d => d.id), { empty: 'Download sermons to listen offline.' });
  }
}

function queueView() {
  document.title = 'Up next · Spurgeon’s Sermons';
  const list = queue();
  const now = player.state.id && byId.get(player.state.id);
  main.innerHTML = `${pageHead('Up next', list.length ? `${list.length} ${list.length === 1 ? 'sermon' : 'sermons'} · ${hoursLabel(list.reduce((s, id) => s + durationOf(id) - listenedSeconds(id), 0))}` : '', list.length ? `<button type="button" class="btn ghost sm" data-action="queue-clear">${icon('trash')} Clear</button>` : '')}
    ${now ? `<section class="block"><h2 class="sub">Now playing</h2><div data-list="now"></div></section>` : ''}
    <section class="block"><h2 class="sub">Queue</h2><div data-list="queue"></div></section>
    <section class="panel settings-mini">
      <label class="switch"><input type="checkbox" data-setting="autoplay" ${settings.autoplay ? 'checked' : ''}><span class="switch-ui"></span><span>Play the next sermon automatically</span></label>
      <label class="switch"><input type="checkbox" data-setting="continueVolume" ${settings.continueVolume ? 'checked' : ''}><span class="switch-ui"></span><span>When the queue is empty, continue through the volume</span></label>
    </section>`;
  if (now) mountList($('[data-list="now"]'), [now.id]);
  mountList($('[data-list="queue"]'), list, { queue: true, empty: 'Your queue is empty. Open the menu on any sermon and choose “Add to Up next”, or queue a whole volume.' });
}

// ── Sermon page ──
function heroPlayLabel(id) {
  const on = player.state.id === id && player.playing;
  if (on) return `${icon('pause')} Pause`;
  if (!hasAudio(id)) return `${icon('text')} Read`;
  if (player.state.id === id) return `${icon('play')} Resume`;
  if (inProgress(id)) return `${icon('play')} Resume · ${minutes(durationOf(id) - listenedSeconds(id))} left`;
  if (isDone(id)) return `${icon('play')} Play again`;
  return `${icon('play')} Play · ${minutes(durationOf(id))}`;
}
function updateHeroPlay(id) {
  const button = $('[data-hero-play]');
  if (button) button.innerHTML = heroPlayLabel(id);
  const p = progressOf(id);
  const bar = $('[data-hero-progress]');
  if (bar) bar.innerHTML = inProgress(id) || (player.state.id === id) ? `${progressBar(player.state.id === id ? player.time / (player.length || 1) : p, 1)}<small>${clock(player.state.id === id ? player.time : listenedSeconds(id))} of ${clock(durationOf(id))}</small>` : '';
}
function renderHeroActions(id) {
  const target = $('[data-hero-actions]');
  if (!target) return;
  const saved = isSaved(id);
  const done = isDone(id);
  const queued = queue().includes(id);
  const dl = downloading.get(id);
  target.innerHTML = `
    <button type="button" class="act" data-action="save" data-id="${id}" aria-pressed="${saved}">${icon(saved ? 'bookmark-fill' : 'bookmark')}<span>${saved ? 'Saved' : 'Save'}</span></button>
    <button type="button" class="act" data-action="done" data-id="${id}" aria-pressed="${done}">${icon(done ? 'check-circle' : 'check')}<span>${done ? 'Finished' : 'Mark finished'}</span></button>
    ${hasAudio(id) ? `<button type="button" class="act" data-action="${queued ? 'queue-remove' : 'queue-add'}" data-id="${id}" aria-pressed="${queued}">${icon(queued ? 'check' : 'queue-add')}<span>${queued ? 'Queued' : 'Up next'}</span></button>
    <button type="button" class="act" data-action="${downloaded.has(id) ? 'download-remove' : 'download'}" data-id="${id}" aria-pressed="${downloaded.has(id)}">${icon(downloaded.has(id) ? 'downloaded' : 'download')}<span>${dl != null ? `${Math.round(dl * 100)}%` : downloaded.has(id) ? 'Downloaded' : 'Download'}</span></button>` : ''}
    <button type="button" class="act" data-action="share" data-id="${id}">${icon('share')}<span>Share</span></button>`;
  updateHeroPlay(id);
}

async function sermonView(route, current) {
  const id = route.a;
  const item = byId.get(id);
  if (!item) return notFound();
  document.title = `${titleOf(item)} · Spurgeon’s Sermons`;
  const ref = parseScripture(item.scripture);
  const preached = preachingDate(item);
  const index = order.get(id);
  const prev = items[index - 1]?.volume === item.volume ? items[index - 1] : null;
  const next = items[index + 1]?.volume === item.volume ? items[index + 1] : null;
  const notes = () => Object.values(personal.entries).filter(e => e.key.startsWith(`${id}/note/`) && e.value?.text).sort((a, b) => b.changed - a.changed);
  main.innerHTML = `<a class="back" href="#volume/${item.volume || 'supplement'}">${icon('left')} ${escape(volumeName(item))}</a>
    <section class="s-hero" data-hero="${id}">
      <div class="s-art">${cover(item, 'xl')}</div>
      <div class="s-info">
        <p class="eyebrow">${escape(item.volume ? `${item.volume <= 6 ? 'New Park Street Pulpit' : 'Metropolitan Tabernacle Pulpit'} · Volume ${item.volume}` : item.collection || 'Supplement')}${item.number != null ? ` · No. ${escape(issueNumber(item))}` : ''}</p>
        <h1>${escape(titleOf(item))}</h1>
        ${item.subtitle ? `<p class="s-subtitle">${escape(titles[id]?.[2] || item.subtitle)}</p>` : ''}
        <p class="s-meta">${ref ? `<a href="#book/${slugBook(ref.book)}">${icon('book', 'i tiny')} ${escape(refOf(item))}</a>` : ''}${preached ? `<a href="#year/${preachingYear(item)}">${icon('calendar', 'i tiny')} ${dateString(preached, 'long')}</a>` : ''}<span>${icon('headphones', 'i tiny')} ${hasAudio(id) ? minutes(durationOf(id)) : 'Text only'}</span></p>
        <div class="s-play"><button type="button" class="btn primary lg" data-action="${hasAudio(id) ? 'play' : 'tab-text'}" data-id="${id}" data-hero-play></button><div class="s-progress" data-hero-progress></div></div>
        <div class="acts" data-hero-actions></div>
      </div>
    </section>
    <div class="segmented" role="tablist"><button type="button" role="tab" data-tab="text" aria-selected="true">Transcript</button><button type="button" role="tab" data-tab="notes" aria-selected="false">Notes${notes().length ? ` <b>${notes().length}</b>` : ''}</button><button type="button" role="tab" data-tab="about" aria-selected="false">About</button></div>
    <div class="s-panels">
      <section data-panel="text">
        <div class="reader-tools"><button type="button" class="chip" data-action="text-size" data-step="-1" aria-label="Smaller text">A−</button><button type="button" class="chip" data-action="text-size" data-step="1" aria-label="Larger text">A+</button>${hasAudio(id) ? `<label class="switch sm"><input type="checkbox" data-setting="followAlong" ${settings.followAlong ? 'checked' : ''}><span class="switch-ui"></span><span>Follow along</span></label><button type="button" class="chip" data-action="jump-current">${icon('headphones', 'i tiny')} Jump to audio</button>` : ''}</div>
        <div id="edition-note"></div>
        <article class="prose" id="prose"><div class="skeleton-lines"><span></span><span></span><span></span><span></span><span></span></div></article>
      </section>
      <section data-panel="notes" hidden></section>
      <section data-panel="about" hidden>
        <dl class="facts">
          <dt>Collection</dt><dd>${escape(item.collection || 'Supplement')}</dd>
          ${item.number != null ? `<dt>Sermon number</dt><dd>${escape(issueNumber(item))}</dd>` : ''}
          ${item.scripture ? `<dt>Text</dt><dd>${escape(refOf(item))}</dd>` : ''}
          <dt>Preached</dt><dd>${preached ? dateString(preached, 'full') : 'Date not recorded'}</dd>
          ${item.publicationYear ? `<dt>Published</dt><dd>${item.publicationYear}</dd>` : ''}
          ${item.words ? `<dt>Length</dt><dd>${item.words.toLocaleString()} words${hasAudio(id) ? ` · ${minutes(durationOf(id))} of audio` : ''}</dd>` : ''}
          <dt>Source</dt><dd><a href="${escape(item.source)}" target="_blank" rel="noopener">The Sermon Archive ↗</a></dd>
        </dl>
        <p class="muted small">The text is in the public domain. ${hasAudio(id) ? 'The narration is AI-generated, inspired by accounts of Spurgeon’s preaching, and dedicated to the public domain (CC0).' : 'Narration for this sermon is not available yet.'}</p>
      </section>
    </div>
    <nav class="s-nav">${prev ? `<a class="s-nav-link" href="${sermonLink(prev.id)}">${icon('left')}<span><small>Previous</small>${escape(titleOf(prev))}</span></a>` : '<span></span>'}${next ? `<a class="s-nav-link next" href="${sermonLink(next.id)}"><span><small>Next</small>${escape(titleOf(next))}</span>${icon('right')}</a>` : ''}</nav>`;
  renderHeroActions(id);
  const showTab = tab => {
    $$('[data-tab]').forEach(b => b.setAttribute('aria-selected', b.dataset.tab === tab));
    $$('[data-panel]').forEach(p => { p.hidden = p.dataset.panel !== tab; });
    if (tab === 'notes') drawNotes(id);
  };
  $$('[data-tab]').forEach(b => { b.onclick = () => showTab(b.dataset.tab); });
  reading = { id, text: null, changed: false, showTab, titled: JSON.stringify(titles[id]) };
  if (!titles[id]) checkTranslations();
  const text = await sermonText(id);
  if (current !== renderId) return;
  reading.text = text;
  const prose = $('#prose');
  Object.assign(prose, direction(text));
  drawEditionNote(id, text);
  const lead = text?.blocks?.find(block => ['body', 'section', undefined].includes(block.role) && block.text.length > 160)?.id;
  prose.innerHTML = text?.blocks?.length ? text.blocks.map(block => { const tag = { heading: 'h3', quote: 'blockquote' }[block.type] || 'p'; return `<${tag} id="${escape(block.id)}" data-anchor="${escape(block.id)}" class="role-${escape(block.role || 'body')}${block.id === lead ? ' lead' : ''}">${escape(block.text)}</${tag}>`; }).join('') : `<div class="empty">The transcript couldn’t be loaded${navigator.onLine ? '' : ' while offline'}. <a href="${escape(item.source)}" target="_blank" rel="noopener">Read it at the source ↗</a></div>`;
  if (hasAudio(id)) getManifest(id).then(() => { if (reading?.id === id) followAlong(true); });
  const target = route.b || (player.state.id !== id && val(id, 'read')?.anchor);
  if (target) requestAnimationFrame(() => { const el = document.getElementById(target); if (el) { el.scrollIntoView({ block: 'start' }); window.scrollBy(0, -80); if (route.b) el.classList.add('flash'); } });
}

function drawEditionNote(id, text) {
  const note = $('#edition-note');
  if (isEnglish() || !text) return;
  const translated = text.language === language.code;
  const name = escape(language.name);
  note.innerHTML = titles[id]
    ? `<p class="edition-note"><span>${translated ? 'Translated from the English by AI. It may contain mistakes.' : 'You are reading the original English.'}</span> <button type="button" class="link" data-action="read-original">${translated ? 'Read the original' : `<bdi data-verbatim>${name}</bdi>`}</button></p>`
    : `<p class="edition-note"><span>This sermon has not been translated yet, so it is shown in English.</span> <a class="link" href="#translations">Help translate</a></p>`;
}

function drawNotes(id) {
  const panel = $('[data-panel="notes"]');
  if (!panel) return;
  const notes = Object.values(personal.entries).filter(e => e.key.startsWith(`${id}/note/`) && e.value?.text).sort((a, b) => b.changed - a.changed);
  const draftKey = `spurgeon-draft/${profileKey()}/${id}`;
  panel.innerHTML = `<form class="note-form" id="note-form"><label class="sr-only" for="note-text">New note</label><textarea id="note-text" maxlength="6000" rows="3" placeholder="Write a private note…">${escape(localStorage.getItem(draftKey) || '')}</textarea><div class="note-form-foot"><small class="muted" id="note-where"></small><button class="btn primary sm" type="submit">Save note</button></div></form>
    ${notes.length ? notes.map(n => `<article class="note"><header><small>${relativeTime(n.changed)}${n.value.conflict ? ' · edited on two devices' : ''}</small><div class="note-links">${n.value.anchor ? `<a class="link" href="${sermonLink(id, n.value.anchor)}">Passage</a>` : ''}${n.value.seconds != null && hasAudio(id) ? `<button type="button" class="link" data-action="play-at" data-id="${id}" data-seconds="${n.value.seconds}">${icon('play', 'i tiny')} ${clock(n.value.seconds)}</button>` : ''}<button type="button" class="link" data-action="note-edit" data-key="${n.key}">Edit</button><button type="button" class="link danger" data-action="note-delete" data-key="${n.key}">Delete</button></div></header><p>${escape(n.value.text)}</p></article>`).join('') : '<p class="muted">Notes are private to you. If you’re listening, the note remembers the moment in the audio.</p>'}`;
  const form = $('#note-form');
  const textarea = $('#note-text');
  const where = () => {
    const playingHere = player.state.id === id;
    $('#note-where').textContent = form.dataset.editKey ? 'Editing note' : playingHere ? `At ${clock(player.time)} in the audio` : '';
  };
  where();
  textarea.oninput = () => { if (!form.dataset.editKey) localStorage.setItem(draftKey, textarea.value); };
  textarea.onfocus = where;
  form.onsubmit = async event => {
    event.preventDefault();
    const text = textarea.value.trim();
    if (!text) return;
    const key = form.dataset.editKey || `note/${crypto.randomUUID()}`;
    const existing = val(id, key);
    const playingHere = player.state.id === id;
    const manifest = manifests.get(id);
    const anchor = existing ? existing.anchor ?? null : playingHere ? manifest?.paragraphs?.findLast(p => p.seconds <= player.time)?.anchor ?? null : currentAnchor();
    const seconds = existing ? existing.seconds ?? null : playingHere ? Math.round(player.time) : null;
    await put(id, key, { text, anchor, seconds }, 'soon', form.dataset.base);
    if (!form.dataset.editKey) localStorage.removeItem(draftKey);
    toast('Note saved');
    drawNotes(id);
  };
}

function currentAnchor() {
  const paragraphs = $$('#prose [data-anchor]');
  if (!paragraphs.length) return null;
  return (paragraphs.find(node => node.getBoundingClientRect().bottom > 120) || paragraphs.at(-1)).id;
}

function saveReading() {
  if (!reading?.text || !reading.changed) return;
  reading.changed = false;
  const anchor = currentAnchor();
  if (anchor && anchor !== 'p1' && anchor !== val(reading.id, 'read')?.anchor) put(reading.id, 'read', { anchor }, 'lazy');
}

function followAlong(force = false) {
  if (!reading || reading.id !== player.state.id) { if (markedParagraph) { markedParagraph.classList.remove('is-reading'); markedParagraph = null; } return; }
  const manifest = manifests.get(reading.id);
  const point = manifest?.paragraphs?.findLast(p => p.seconds <= player.time);
  const el = point ? document.getElementById(point.anchor) : null;
  if (el === markedParagraph && !force) return;
  markedParagraph?.classList.remove('is-reading');
  el?.classList.add('is-reading');
  markedParagraph = el;
  const textVisible = !$('[data-panel="text"]')?.hidden;
  if (el && settings.followAlong && player.playing && textVisible && Date.now() - lastManualScroll > 4000) {
    const rect = el.getBoundingClientRect();
    if (rect.top < 80 || rect.top > window.innerHeight * 0.55) {
      window.scrollTo({ top: window.scrollY + rect.top - window.innerHeight * 0.28, behavior: 'smooth' });
    }
  }
}

// ── Languages ──
async function languageSheet() {
  const { languages, total } = await languageList();
  const ready = languages.filter(entry => entry.sermons || entry.interface);
  openSheet(`<h2 id="sheet-title">Language</h2>
    <div class="menu">${ready.map(entry => `<button type="button" class="menu-item" data-language="${entry.code}" aria-pressed="${entry.code === language.code}">${icon('globe')}<span class="menu-two"><span data-verbatim lang="${entry.tag}" dir="${entry.dir}">${escape(entry.name)}</span><small>${entry.sermons.toLocaleString()} of ${total.toLocaleString()} sermons</small></span>${entry.code === language.code ? icon('check', 'i trail') : ''}</button>`).join('')}</div>
    <p class="muted small">Volunteers’ GPUs are translating the sermons into ${languages.length - 1} languages. <a href="#translations">See progress or help</a></p>`, root => {
    root.querySelectorAll('[data-language]').forEach(button => {
      button.onclick = () => {
        const choice = languages.find(entry => entry.code === button.dataset.language);
        if (choice.code === language.code) return closeSheet();
        saveReading();
        player.report(true);
        chooseLanguage(choice);
      };
    });
  });
}

async function translationsView(_, current) {
  document.title = 'Translations · Spurgeon’s Sermons';
  main.innerHTML = `${pageHead('Translations', 'An open AI model, running on GPUs lent by volunteers, translates every sermon.')}<div data-translations></div>`;
  const [{ total, languages }, status, board] = await Promise.all([
    S.content(`/api/translation/languages?at=${Date.now()}`).catch(() => languageList()),
    email ? S.request('/api/translation/admin/status').catch(() => null) : null,
    S.request('/api/translation/leaderboard').catch(() => null),
  ]);
  if (current !== renderId) return;
  const target = $('[data-translations]');
  const translated = languages.filter(entry => entry.code !== 'eng');
  const review = status?.contributors.filter(person => person.review || person.trusted || person.active) || [];
  target.innerHTML = `
    ${status ? `<section class="panel"><h2>Contributors</h2><p class="muted small">Translations from a new contributor wait here until you approve them. Read a sample first.</p>
      ${review.length ? review.map(person => `<div class="setting"><span><bdi data-verbatim>${escape(person.email)}</bdi><small class="muted block-small">${person.review} waiting · ${person.published} published · ${person.active} in progress</small></span><span class="btn-row">${person.review ? `<button type="button" class="btn ghost sm" data-action="translation-sample" data-account="${person.id}">Read a sample</button><button type="button" class="btn ghost sm" data-action="translation-reject" data-account="${person.id}">Discard</button>` : ''}${person.trusted ? '<span class="pill">Approved</span>' : `<button type="button" class="btn primary sm" data-action="translation-trust" data-account="${person.id}">${person.id > 0 ? 'Approve' : 'Publish these'}</button>`}</span></div>`).join('') : '<p class="muted">Nobody has contributed yet.</p>'}
      ${status.failed.length ? `<p class="muted small">${status.failed.length} sermons were set aside after repeated failures. <button type="button" class="link" data-action="translation-retry">Try them again</button></p>` : ''}</section>` : ''}
    ${native ? '' : `<section class="panel"><h2>Help translate</h2><p class="muted">Lend a GPU with the Colab notebook, or a Windows or Linux computer without one by pasting a single command. You need an account so the work can be coordinated.</p>
      <div class="btn-row">${email ? `<button type="button" class="btn primary" data-action="translation-code" data-verbatim>Show my worker code</button><a class="btn ghost" href="/api/translation/notebook" download>${icon('download')} Download the Colab notebook</a><button type="button" class="btn ghost" data-action="translation-replace" data-verbatim>Replace my code</button>` : '<a class="btn primary" href="#account">Sign in to help</a>'}<button type="button" class="btn ghost" data-action="anonymous-worker" data-verbatim>Help without an account</button></div></section>`}
    ${status && !native ? `<section class="panel" data-verbatim><h2>Background workers</h2><p class="muted">Install a worker on computers you manage. It starts with the computer, shows no window and needs no one signed in.</p>
      <div class="btn-row"><button type="button" class="btn primary" data-action="background-code">Show the commands</button></div></section>` : ''}
    ${board?.contributors.length ? `<section class="panel"><h2>Leaderboard</h2><p class="muted small">Published translations by each volunteer. Names are shortened for privacy.</p>
      <ol class="leaderboard" data-verbatim>${board.contributors.map(person => `<li${person.you ? ' class="is-you"' : ''}><span class="rank">${person.rank}</span><span><bdi>${escape(person.name)}</bdi>${person.you ? ' <span class="pill">You</span>' : ''}</span><strong>${person.sermons.toLocaleString()} ${person.sermons === 1 ? 'sermon' : 'sermons'}</strong></li>`).join('')}</ol>
      ${board.withoutAccount ? `<p class="muted small">Computers without an account translated another ${board.withoutAccount.toLocaleString()}.</p>` : ''}</section>` : ''}
    <section class="panel"><h2>Progress</h2><div class="language-list">${translated.map(entry => `<div class="language-row"><span><strong data-verbatim lang="${entry.tag}" dir="${entry.dir}">${escape(entry.name)}</strong> <small class="muted" data-verbatim>${escape(entry.english)}</small></span><small>${entry.sermons.toLocaleString()} of ${total.toLocaleString()}</small>${progressBar(entry.sermons, total)}${entry.improving ? `<small class="muted improving">${entry.improving.toLocaleString()} are being improved</small>` : ''}</div>`).join('')}</div></section>`;
}

async function translationSample(account) {
  const sample = await S.request(`/api/translation/admin/sample?account=${account}`);
  const { tag, dir, english } = sample.language;
  openSheet(`<h2 id="sheet-title" data-verbatim>${escape(english)}: ${escape(sample.original)}</h2><div class="sample" data-verbatim>${sample.blocks.map(block => `<p lang="${tag}" dir="${dir}">${escape(block.text)}</p><p class="muted small" lang="en">${escape(block.english)}</p>`).join('')}</div>
    <div class="sheet-actions"><button type="button" class="btn ghost" data-action="close-sheet">Close</button><button type="button" class="btn primary" data-action="translation-sample" data-account="${account}">Another</button></div>`);
}

// ── Account ──
async function adminView(_, current) {
  document.title = 'Narration monitor · Spurgeon’s Sermons';
  main.innerHTML = `${pageHead('Narration monitor', 'Refreshes every 15 seconds.')}
    <p class="muted small" data-monitor-status role="status">Checking the queue…</p>
    <div data-monitor-rows></div>`;
  const status = $('[data-monitor-status]');
  const result = $('[data-monitor-rows]');
  const labels = { stalled: 'Heartbeat overdue', active: 'Worker connected', review: 'Awaiting review', queued: 'Queued', published: 'Published' };
  const phases = { loading: 'Loading Qwen', rendering: 'Rendering', encoding: 'Encoding', uploading: 'Uploading' };
  const mb = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
  async function refresh() {
    if (renderId !== current) return;
    let delay = 15000;
    try {
      const data = await S.request('/api/narration/admin/status');
      if (renderId !== current) return;
      status.textContent = `Updated ${new Date(data.checkedAt).toLocaleTimeString()}`;
      result.innerHTML = `<section class="panel"><div class="stat-row">${Object.entries(labels).map(([key, label]) => `<div class="stat"><strong>${data.counts[key]}</strong><small>${label}</small></div>`).join('')}</div></section>
        ${data.rows.map(row => {
          const info = [
            row.leaseExpired ? 'Previous worker’s lease expired' : null,
            (row.state === 'active' || row.state === 'stalled') && phases[row.phase],
            row.heartbeatAt && (row.state === 'active' || row.state === 'stalled') && `Last heartbeat ${relativeTime(row.heartbeatAt)}`,
            row.progressLate && 'No progress update in 15 minutes',
            row.segmentsTotal && `${row.segmentsDone} of ${row.segmentsTotal} segments`,
            row.totalBytes && `${mb.format(row.bytes / 1000000)} of ${mb.format(row.totalBytes / 1000000)} MB uploaded`,
            row.submittedAt && `Submitted ${relativeTime(row.submittedAt)}`,
          ].filter(Boolean);
          return `<section class="panel"><h2>${escape(row.title || row.slug)}</h2><strong>${labels[row.state]}</strong>
            ${info.length ? `<p class="muted small">${info.map(escape).join(' · ')}</p>` : ''}</section>`;
        }).join('')}`;
    } catch (error) {
      if (renderId !== current) return;
      status.textContent = error.message;
      if (error.status === 401 || error.status === 403) {
        result.innerHTML = '<a class="btn ghost" href="/#account">Go to Account</a>';
        delay = 0;
      }
    }
    if (delay) setTimeout(refresh, delay);
  }
  await refresh();
}

function accountView() {
  document.title = 'Account · Spurgeon’s Sermons';
  const st = stats();
  const settingsHtml = `<section class="panel">
      <h2>Settings</h2>
      <div class="setting"><span>Language</span><button type="button" class="btn ghost sm" data-action="language">${icon('globe')} <bdi data-verbatim>${escape(language.name)}</bdi></button></div>
      <div class="setting"><span>Theme</span><div class="segmented compact">${[['system', 'Auto'], ['light', 'Light'], ['sepia', 'Sepia'], ['dark', 'Dark']].map(([k, l]) => `<button type="button" data-theme-set="${k}" aria-selected="${settings.theme === k}">${l}</button>`).join('')}</div></div>
      <div class="setting"><span>Transcript text size</span><div class="stepper"><button type="button" class="icon-btn sm" data-action="text-size" data-step="-1" aria-label="Smaller">−</button><output data-text-size>${settings.textSize}</output><button type="button" class="icon-btn sm" data-action="text-size" data-step="1" aria-label="Larger">+</button></div></div>
      <div class="setting"><span>Default speed</span><button type="button" class="btn ghost sm" data-action="speed"><span data-speed-label>${settings.rate}×</span></button></div>
      <div class="setting"><span>Skip back</span><select data-setting-select="skipBack">${[5, 10, 15, 30].map(n => `<option value="${n}" ${settings.skipBack === n ? 'selected' : ''}>${n} seconds</option>`).join('')}</select></div>
      <div class="setting"><span>Skip forward</span><select data-setting-select="skipFwd">${[10, 15, 30, 45, 60].map(n => `<option value="${n}" ${settings.skipFwd === n ? 'selected' : ''}>${n} seconds</option>`).join('')}</select></div>
      <label class="switch row-switch"><span>Play the next sermon automatically</span><input type="checkbox" data-setting="autoplay" ${settings.autoplay ? 'checked' : ''}><span class="switch-ui"></span></label>
      <label class="switch row-switch"><span>Continue through the volume when the queue is empty</span><input type="checkbox" data-setting="continueVolume" ${settings.continueVolume ? 'checked' : ''}><span class="switch-ui"></span></label>
      <label class="switch row-switch"><span>Scroll the transcript with the audio</span><input type="checkbox" data-setting="followAlong" ${settings.followAlong ? 'checked' : ''}><span class="switch-ui"></span></label>
    </section>`;
  const about = `<section class="panel about"><h2>About</h2><p>The text is in the public domain. The narration is AI-generated, inspired by accounts of Spurgeon’s preaching, and dedicated to the public domain (CC0).</p><p class="links"><a href="https://thesermonarchive.org" target="_blank" rel="noopener">The Sermon Archive ↗</a> · <a href="${native ? `${publicOrigin}/privacy` : '/privacy'}" ${native ? 'target="_blank" rel="noopener"' : ''}>Privacy policy</a> · <a href="${native ? `${publicOrigin}/delete-account` : '/delete-account'}" ${native ? 'target="_blank" rel="noopener"' : ''}>Deleting your account</a> · <span class="muted">Keyboard: Space play/pause, J/L skip, [ ] speed</span></p></section>`;
  if (email) {
    const initials = email.slice(0, 1).toUpperCase();
    main.innerHTML = `${pageHead('Account')}
      <section class="panel profile">
        <div class="profile-top"><span class="avatar lg">${escape(initials)}</span><div><strong>${escape(email)}</strong><small class="muted">${needsSignIn ? 'Signed out on this device. Sign in again to resume syncing.' : personal.pending.length ? `${personal.pending.length} changes waiting to sync` : lastSync ? `Synced ${relativeTime(lastSync)}` : 'Syncing…'}</small></div></div>
        <div class="stat-row"><div class="stat"><strong>${st.finished.toLocaleString()}</strong><small>finished</small></div><div class="stat"><strong>${hoursLabel(st.seconds)}</strong><small>listened</small></div><div class="stat"><strong>${st.saved}</strong><small>saved</small></div><div class="stat"><strong>${st.notes}</strong><small>notes</small></div></div>
        <div class="btn-row">${needsSignIn ? '<button type="button" class="btn primary" data-action="reauth">Sign in again</button>' : `<button type="button" class="btn ghost" data-action="sync-now">${icon('sync')} Sync now</button>`}<button type="button" class="btn ghost" data-action="export">${icon('download')} Export my data</button><button type="button" class="btn ghost" data-action="change-password">Change password</button><button type="button" class="btn ghost" data-action="logout">Sign out</button></div>
      </section>
      ${!native && !needsSignIn ? `<section class="panel" data-narration-contribute hidden>
        <h2>Contribute GPU time</h2>
        <p class="muted">Run a Colab worker to generate Qwen narration. Each GPU claims work from the shared queue. Finished recordings go to review.</p>
        <p class="muted">Upload a fresh copy of the account-linked notebook to Colab. Older notebooks that clone the GitHub repository can fail with a missing <code>scripts/narrate.py</code> error.</p>
        <div class="btn-row"><a class="btn ghost" href="/api/narration/notebook" download>${icon('download')} Download account-linked notebook</a>
        <button type="button" class="btn ghost" data-action="narration-code" data-verbatim>Show my worker code</button>
        <button type="button" class="btn ghost" data-action="narration-revoke">Revoke worker code</button>
        <a class="btn ghost" href="/admin" data-narration-admin hidden>Narration monitor</a></div>
      </section>` : ''}
      <section class="panel"><h2>Help translate</h2><p class="muted">Lend a GPU to translate the sermons into more languages.</p><div class="btn-row"><a class="btn ghost" href="#translations">${icon('globe')} See progress or help</a></div></section>
      ${settingsHtml}
      <section class="panel danger-zone"><h2>Delete account</h2><p class="muted">Permanently deletes your account, progress, saved sermons and notes from our server.</p><button type="button" class="btn danger" data-action="delete-account">Delete my account</button></section>
      ${about}`;
    const contribution = $('[data-narration-contribute]');
    if (contribution) S.request('/api/narration/availability').then(({ enabled, admin }) => {
      contribution.hidden = !(enabled || admin);
      contribution.querySelector('[data-narration-admin]').hidden = !admin;
    }).catch(() => {});
  } else {
    main.innerHTML = `${pageHead('Account')}
      <section class="panel auth">
        <div class="auth-intro"><h2>Keep your place everywhere</h2><ul class="ticks"><li>${icon('check')} Resume any sermon on your phone, tablet or computer</li><li>${icon('check')} Sync finished and saved sermons, your queue and notes</li><li>${icon('check')} Track your streak and progress through the collection</li></ul></div>
        <form id="auth-form" class="auth-form" novalidate>
          <div class="segmented compact" role="tablist"><button type="button" data-mode="login" aria-selected="true">Sign in</button><button type="button" data-mode="signup" aria-selected="false">Create account</button></div>
          <label class="field"><span>Email</span><input name="email" type="email" autocomplete="email" required inputmode="email" autocapitalize="none" spellcheck="false"></label>
          <label class="field"><span>Password</span><input name="password" type="password" autocomplete="current-password" minlength="8" maxlength="128" required></label>
          <label class="field" data-signup hidden><span>Confirm password</span><input name="confirm" type="password" autocomplete="new-password" minlength="8" maxlength="128"></label>
          ${st.finished || st.saved || st.progress || st.notes ? '<label class="check"><input type="checkbox" name="merge" checked> Keep the progress saved on this device</label>' : ''}
          <p class="form-error" id="auth-error" role="alert"></p>
          <button class="btn primary block" type="submit" id="auth-submit">Sign in</button>
          <p class="muted small" data-signup hidden>Use at least 8 characters. We only use your email to sign you in.</p>
        </form>
      </section>
      ${settingsHtml}${about}`;
    wireAuthForm();
  }
}

function wireAuthForm() {
  const form = $('#auth-form');
  if (!form) return;
  let mode = 'login';
  $$('[data-mode]', form).forEach(b => {
    b.onclick = () => {
      mode = b.dataset.mode;
      $$('[data-mode]', form).forEach(x => x.setAttribute('aria-selected', x === b));
      $$('[data-signup]', form).forEach(x => { x.hidden = mode !== 'signup'; });
      form.password.autocomplete = mode === 'signup' ? 'new-password' : 'current-password';
      $('#auth-submit').textContent = mode === 'signup' ? 'Create account' : 'Sign in';
      $('#auth-error').textContent = '';
    };
  });
  form.onsubmit = async event => {
    event.preventDefault();
    const error = $('#auth-error');
    const address = form.email.value.trim();
    const password = form.password.value;
    if (!/^\S+@\S+\.\S+$/.test(address)) { error.textContent = 'Enter your email address.'; return; }
    if (password.length < 8) { error.textContent = 'Passwords are at least 8 characters.'; return; }
    if (mode === 'signup' && password !== form.confirm.value) { error.textContent = 'The passwords don’t match.'; return; }
    const button = $('#auth-submit');
    button.disabled = true;
    error.textContent = '';
    try {
      const result = await S.request(`/api/${mode}`, { email: address, password });
      await signedIn(result, form.merge ? form.merge.checked : true);
      toast(mode === 'signup' ? 'Account created. Your library now syncs.' : 'Signed in');
    } catch (err) {
      error.textContent = err.message || 'Something went wrong. Try again.';
    } finally { button.disabled = false; }
  };
}

const windowsCommand = options => `powershell -NoProfile -Command "& ([scriptblock]::Create((irm ${location.origin}/translate.ps1))) ${options}"`;
const linuxCommand = (options, shell = 'sh') => `curl -fsSL ${location.origin}/translate.sh | ${shell} -s -- ${options}`;
// Google's servers do the work here, so any computer will do. The person's own key is asked for in the window.
const gemmaFields = (windows, linux) => `<h3>With Google’s free Gemma service</h3>
    <p class="muted small">Works on any computer. First create your own free key at <a class="link" href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">Google AI Studio</a>, in a project without billing. The command asks for it. The key stays on your computer and goes only to Google, never to this site. Keep the window open; Ctrl+C stops it.</p>
    ${copyField('Windows, with Gemma: paste into PowerShell', windowsCommand(`-Gemma ${windows}`))}
    ${copyField('Linux, with Gemma: paste into a terminal', linuxCommand(`${linux} gemma`))}`;
const copyField = (label, value) => `<div class="field copy-field"><span>${label}</span><textarea readonly rows="${value.length > 80 ? 3 : 2}" spellcheck="false" autocomplete="off" aria-label="${label}">${escape(value)}</textarea><button type="button" class="btn ghost sm" data-copy-field>Copy</button></div>`;

function codeSheet(content) {
  openSheet(`${content}<div class="sheet-actions"><button type="button" class="btn ghost" data-action="close-sheet">Close</button></div>`, root => {
    for (const button of root.querySelectorAll('[data-copy-field]')) button.onclick = async () => {
      const field = button.parentElement.querySelector('textarea');
      try { await navigator.clipboard.writeText(field.value); toast('Copied'); }
      catch { field.select(); }
    };
    return () => { for (const field of root.querySelectorAll('textarea')) field.value = ''; };
  });
}

const codeNote = 'It is always the same, so you can come back for it at any time and use it on as many computers as you like. Keep it to yourself: whoever has it can send translations in your name.';

async function workerCode(kind) {
  const { code } = await S.request(`/api/${kind}/code`, {});
  codeSheet(`<h2 id="sheet-title">Your worker code</h2>
    <p class="muted" data-verbatim>${codeNote}</p>
    ${copyField('For the Colab notebook', code)}
    ${kind === 'translation' ? `<div data-verbatim>${gemmaFields(`-Code ${code}`, code)}<h3>With this computer’s processor</h3></div>${copyField('For a Windows computer: paste into PowerShell', windowsCommand(`-Code ${code}`))}${copyField('For a Linux computer: paste into a terminal', linuxCommand(code))}
    <p class="muted small">These two use the processor. They need 8 GB of free memory and download 7 GB, or 32 GB for the better model when 22 GB of memory is free. Press Ctrl+C to stop.</p>` : ''}`);
}

function anonymousWorker() {
  codeSheet(`<div data-verbatim><h2 id="sheet-title">Help without an account</h2>
    <p class="muted">Your computer’s translations are checked before they appear on the site.</p>
    ${gemmaFields('-Anonymous', 'anonymous')}
    <h3>With this computer’s processor</h3>
    ${copyField('Windows: paste into PowerShell', windowsCommand('-Anonymous'))}
    ${copyField('Linux: paste into a terminal', linuxCommand('anonymous'))}
    <p class="muted small">Works on the processor until you press Ctrl+C. Needs 8 GB of free memory and downloads 7 GB, or 32 GB when 22 GB of memory is free. Run as SYSTEM or root, it installs a background worker.</p></div>`);
}

async function backgroundCode() {
  const { code } = await S.request('/api/translation/code', {});
  codeSheet(`<div data-verbatim><h2 id="sheet-title">Background workers</h2>
    <p class="muted">These commands contain your worker code. ${codeNote}</p>
    ${copyField('Windows, run as SYSTEM', windowsCommand(`-Code ${code}`))}
    ${copyField('Windows, run as an administrator', windowsCommand(`-Code ${code} -Background`))}
    ${copyField('Linux', linuxCommand(`${code} background`, 'sudo sh'))}
    ${copyField('Remove it from Windows', windowsCommand('-Remove'))}
    ${copyField('Remove it from Linux', linuxCommand('remove', 'sudo sh'))}
    <p class="muted small">Each computer needs 8 GB of free memory and downloads 7 GB, or 32 GB when 22 GB of memory is free. The log is C:\\ProgramData\\spurgeon-translation\\work\\worker.log.</p></div>`);
}

async function signedIn(result, merge) {
  player.report(true);
  if (result.token) S.token.set(result.token);
  email = result.email;
  needsSignIn = false;
  localStorage.setItem('spurgeon-profile', email);
  localStorage.removeItem('spurgeon-settings-version');
  if (merge) await S.mergeGuest(email);
  personal = await S.profile(email);
  await synchronize();
  adoptSyncedSettings();
  updateChrome();
  if (location.hash === '#account') location.hash = '#home'; else render();
}

async function signOut() {
  player.report(true);
  flushTally();
  await synchronize();
  await S.request('/api/logout', {}).catch(() => {});
  S.token.set(null);
  email = null;
  needsSignIn = false;
  localStorage.removeItem('spurgeon-profile');
  personal = await S.profile('guest');
  player.stop();
  updateChrome();
  render();
  toast('Signed out');
}

function passwordSheet(kind) {
  const del = kind === 'delete';
  openSheet(`<h2 id="sheet-title">${del ? 'Delete your account?' : 'Change password'}</h2>
    ${del ? '<p class="muted">This permanently deletes your account, listening progress, saved sermons, queue and notes from our server. It can’t be undone. Data saved on this device stays until you remove the app or clear its data.</p>' : '<p class="muted">You’ll stay signed in here and be signed out on your other devices.</p>'}
    <form id="pw-form" class="stack">
      <label class="field"><span>${del ? 'Password' : 'Current password'}</span><input name="password" type="password" autocomplete="current-password" required minlength="8" autofocus></label>
      ${del ? '' : '<label class="field"><span>New password</span><input name="next" type="password" autocomplete="new-password" required minlength="8"></label>'}
      <p class="form-error" role="alert"></p>
      <div class="sheet-actions"><button type="button" class="btn ghost" data-action="close-sheet">Cancel</button><button type="submit" class="btn ${del ? 'danger' : 'primary'}">${del ? 'Delete account' : 'Change password'}</button></div>
    </form>`, root => {
    const form = root.querySelector('#pw-form');
    form.onsubmit = async event => {
      event.preventDefault();
      const error = form.querySelector('.form-error');
      try {
        if (del) {
          await S.request('/api/delete-account', { password: form.password.value });
          const old = email;
          S.token.set(null);
          email = null;
          localStorage.removeItem('spurgeon-profile');
          await S.forgetProfile(old);
          personal = await S.profile('guest');
          player.stop();
          closeSheet();
          updateChrome();
          render();
          toast('Your account has been deleted');
        } else {
          if (form.next.value.length < 8) { error.textContent = 'Choose a new password of at least 8 characters.'; return; }
          const result = await S.request('/api/change-password', { password: form.password.value, newPassword: form.next.value });
          if (result.token) S.token.set(result.token);
          closeSheet();
          toast('Password changed');
        }
      } catch (err) { error.textContent = err.message; }
    };
  });
}

function reauthSheet() {
  openSheet(`<h2 id="sheet-title">Sign in again</h2><p class="muted">Your session ended. Sign in to send the changes saved on this device.</p>
    <form id="reauth" class="stack"><label class="field"><span>Email</span><input name="email" type="email" value="${escape(email)}" autocomplete="email" required></label><label class="field"><span>Password</span><input name="password" type="password" autocomplete="current-password" required minlength="8" autofocus></label><p class="form-error" role="alert"></p><button class="btn primary block" type="submit">Sign in</button></form>`, root => {
    const form = root.querySelector('#reauth');
    form.onsubmit = async event => {
      event.preventDefault();
      try {
        const result = await S.request('/api/login', { email: form.email.value.trim(), password: form.password.value });
        if (result.email !== email) { await signedIn(result, false); } else { if (result.token) S.token.set(result.token); needsSignIn = false; await synchronize(); render(); }
        closeSheet();
        toast('Signed in');
      } catch (err) { form.querySelector('.form-error').textContent = err.message; }
    };
  });
}

function legalShell(title, body) {
  main.innerHTML = `<article class="legal">${pageHead(title)}${body}<p><a class="btn ghost" href="${location.pathname === '/' ? '#home' : '/'}">Back to the library</a></p></article>`;
}
function privacyView() {
  document.title = 'Privacy policy · Spurgeon’s Sermons';
  legalShell('Privacy policy', `<p class="muted">Last updated 25 December 2026</p>
    <p>Spurgeon’s Sermons is a free library of Charles Haddon Spurgeon’s sermons, available on the web and as a mobile app. This policy explains what information the service handles.</p>
    <h2>Without an account</h2><p>You can listen and read without an account. Your progress, saved sermons, notes, queue and settings are stored only on your device.</p>
    <h2>With an account</h2><p>If you create an account we store your email address, a salted and hashed password (never the password itself), sign-in sessions, and the library activity you choose to sync: listening positions, finished and saved sermons, your queue, private notes, playback settings and daily listening totals. This is used only to sync your library between your devices.</p>
    <h2>If you contribute GPU time</h2><p>We link the worker code, claimed jobs and the recordings and translations you submit to your account so we can coordinate and review the work. Administrators can see your email address beside your contributions. The public leaderboard shows the first one or two letters of it and how many of your translations are published. Deleting your account removes that link. Submitted recordings and translations can remain in the public-domain collection.</p>
    <h2>What we don’t do</h2><p>We do not show ads, sell data, use third-party analytics or tracking, or share your information with anyone. Searches are processed on our server and are not stored with your account.</p>
    <h2>Server logs</h2><p>Like any web service, our host may briefly keep technical logs such as IP addresses to keep the service secure and working.</p>
    <h2>Deleting your data</h2><p>You can export your data or delete your account at any time from the Account page. Deleting your account immediately removes your email, password, sessions and all synced activity from our server. See <a href="/delete-account">deleting your account</a>.</p>
    <h2>Children</h2><p>The service is suitable for all ages and does not knowingly collect information from children beyond what is described above.</p>
    <h2>Changes</h2><p>If this policy changes we will update this page and the date above.</p>`);
}
function deleteAccountView() {
  document.title = 'Delete your account · Spurgeon’s Sermons';
  legalShell('Deleting your account', `<p>You can delete your Spurgeon’s Sermons account and all associated data at any time.</p>
    <h2>In the app or on the website</h2><ol><li>Open <strong>Account</strong> (the profile icon).</li><li>Sign in if you aren’t already.</li><li>Choose <strong>Delete my account</strong> and confirm with your password.</li></ol>
    <h2>What is deleted</h2><p>Your email address, password hash, all sign-in sessions, listening positions, finished and saved sermons, your queue, private notes, settings and listening history are permanently deleted from our server straight away. Nothing is retained.</p>
    <p>Information saved only on your device (for guests, or downloaded audio) is removed when you uninstall the app or clear its storage.</p>
    <p>If you can no longer sign in, contact us through the developer email address listed on the app’s Google Play page and we will delete the account for you.</p>
    ${email ? '<p><button type="button" class="btn danger" data-action="delete-account">Delete my account now</button></p>' : '<p><a class="btn primary" href="#account">Sign in to delete your account</a></p>'}`);
}

function notFound() {
  main.innerHTML = `<div class="empty big"><h1>Not found</h1><p>That page isn’t in the library.</p><a class="btn primary" href="#home">Go home</a></div>`;
}

// ───────────────────────── Actions ─────────────────────────
function menuSheet(id) {
  const item = byId.get(id);
  const saved = isSaved(id);
  const done = isDone(id);
  const queued = queue().includes(id);
  const audio = hasAudio(id);
  openSheet(`<div class="sheet-item-head">${cover(item, 'sm')}<div><h2 id="sheet-title">${escape(titleOf(item))}</h2><p class="muted small">${metaLine(item)}</p></div></div>
    <div class="menu">
      ${audio ? `<button type="button" class="menu-item" data-do="play">${icon('play')}<span>${inProgress(id) ? `Resume · ${minutes(durationOf(id) - listenedSeconds(id))} left` : 'Play'}</span></button>
      <button type="button" class="menu-item" data-do="next">${icon('queue-next')}<span>Play next</span></button>
      <button type="button" class="menu-item" data-do="${queued ? 'unqueue' : 'queue'}">${icon(queued ? 'close' : 'queue-add')}<span>${queued ? 'Remove from Up next' : 'Add to Up next'}</span></button>` : ''}
      <button type="button" class="menu-item" data-do="save">${icon(saved ? 'bookmark-fill' : 'bookmark')}<span>${saved ? 'Remove from saved' : 'Save'}</span></button>
      <button type="button" class="menu-item" data-do="done">${icon(done ? 'close' : 'check-circle')}<span>${done ? 'Mark as unfinished' : 'Mark as finished'}</span></button>
      ${inProgress(id) ? `<button type="button" class="menu-item" data-do="reset">${icon('history')}<span>Clear listening position</span></button>` : ''}
      ${audio ? `<button type="button" class="menu-item" data-do="${downloaded.has(id) ? 'undownload' : 'download'}">${icon(downloaded.has(id) ? 'trash' : 'download')}<span>${downloaded.has(id) ? 'Remove download' : 'Download for offline'}</span></button>` : ''}
      <a class="menu-item" href="${sermonLink(id)}" data-do="open">${icon('text')}<span>Open transcript</span></a>
      <button type="button" class="menu-item" data-do="share">${icon('share')}<span>Share</span></button>
    </div>`, root => {
    root.querySelectorAll('[data-do]').forEach(b => {
      b.onclick = async event => {
        const action = b.dataset.do;
        if (action !== 'open') event.preventDefault();
        closeSheet();
        if (action === 'play') play(id);
        else if (action === 'next') addToQueue(id, { next: true });
        else if (action === 'queue') addToQueue(id);
        else if (action === 'unqueue') setQueue(queue().filter(x => x !== id));
        else if (action === 'save') toggleSave(id);
        else if (action === 'done') toggleDone(id);
        else if (action === 'reset') { await put(id, 'listen', null); toast('Listening position cleared'); }
        else if (action === 'download') downloadSermon(id);
        else if (action === 'undownload') removeDownloaded(id);
        else if (action === 'share') share(id);
        refreshRows([id]);
      };
    });
  });
}

async function toggleSave(id) {
  const next = !isSaved(id);
  await put(id, 'favorite', next);
  refreshRows([id]);
  toast(next ? 'Saved to your library' : 'Removed from saved');
}
async function toggleDone(id) {
  const next = !isDone(id);
  await put(id, 'listenDone', next);
  if (!next && val(id, 'readDone')) await put(id, 'readDone', false);
  refreshRows([id]);
  toast(next ? 'Marked as finished' : 'Marked as unfinished', { label: 'Undo', run: () => toggleDone(id) });
}

async function share(id) {
  const item = byId.get(id);
  const link = `${publicOrigin}/sermon/${id}`;
  const data = { title: titleOf(item), text: `“${titleOf(item)}” by C. H. Spurgeon${item.scripture ? ` (${item.scripture})` : ''}`, url: link };
  try {
    if (plugins.Share?.share) await plugins.Share.share({ ...data, dialogTitle: 'Share sermon' });
    else if (navigator.share) await navigator.share(data);
    else { await navigator.clipboard.writeText(link); toast('Link copied'); }
  } catch { /* Sharing was cancelled. */ }
}

async function downloadSermon(id) {
  if (downloading.has(id)) return;
  let info = audioIdx[id];
  if (!info) { const m = await getManifest(id); if (!m) { toast('Audio isn’t available'); return; } info = [m.seconds, m.edition]; }
  downloading.set(id, 0);
  renderHeroActions(id);
  try {
    const [manifest, text] = await Promise.all([getManifest(id), sermonText(id)]);
    const response = await fetch(S.url(`/audio/${id}.mp3?v=${encodeURIComponent(info[1])}`));
    if (!response.ok || !response.body) throw new Error('Download failed');
    const total = Number(response.headers.get('content-length')) || manifest?.bytes || 0;
    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;
    let lastPaint = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      if (total && Date.now() - lastPaint > 250) { lastPaint = Date.now(); downloading.set(id, received / total); if ($('[data-hero]')?.dataset.hero === id) renderHeroActions(id); }
    }
    const blob = new Blob(chunks, { type: 'audio/mpeg' });
    if (total && blob.size < total * 0.98) throw new Error('The download was incomplete');
    await S.saveDownload(id, { audio: blob, recording: { edition: info[1], seconds: info[0], paragraphs: manifest?.paragraphs || [] }, text });
    downloaded.add(id);
    navigator.storage?.persist?.().catch(() => {});
    toast(`Downloaded “${titleOf(byId.get(id))}”`);
  } catch (error) {
    toast(error.message || 'Download failed');
  } finally {
    downloading.delete(id);
    refreshRows([id]);
  }
}

async function removeDownloaded(id) {
  await S.removeDownload(id);
  downloaded.delete(id);
  refreshRows([id]);
  toast('Download removed');
}

function playCollection(queueAll = false) {
  const ids = safeJson(main.dataset.collection);
  if (!Array.isArray(ids)) return;
  const playable = ids.filter(id => hasAudio(id));
  const resume = playable.filter(inProgress);
  const unfinished = playable.filter(id => !isDone(id));
  if (queueAll) {
    const add = unfinished.filter(id => id !== player.state.id);
    setQueue([...queue(), ...add]);
    toast(`Added ${add.length} sermons to Up next`);
    return;
  }
  const first = resume[0] || unfinished[0] || playable[0];
  if (first) play(first);
}

document.addEventListener('click', async event => {
  const closeNp = event.target.closest('[data-close-np]');
  if (closeNp) { history.replaceState(null, '', location.href); closeNowPlaying(true); }
  const target = event.target.closest('[data-action], [data-theme-set], [data-browse-tab]');
  if (!target) return;
  if (target.dataset.browseTab) { browseTab = target.dataset.browseTab; return; }
  if (target.dataset.themeSet) {
    saveSettings({ theme: target.dataset.themeSet });
    $$('[data-theme-set]').forEach(b => b.setAttribute('aria-selected', b === target));
    return;
  }
  const { action, id } = target.dataset;
  if (target.tagName === 'A' && !['menu'].includes(action)) return;
  event.preventDefault();
  try {
    switch (action) {
      case 'play': return play(id);
      case 'reload': return location.reload();
      case 'play-at': return play(id, { at: Number(target.dataset.seconds) });
      case 'toggle': return player.toggle();
      case 'skip-back': return player.skip(-settings.skipBack);
      case 'skip-fwd': return player.skip(settings.skipFwd);
      case 'speed': return speedSheet();
      case 'sleep': return sleepSheet();
      case 'open-player': return openNowPlaying();
      case 'close-player': return closeNowPlaying();
      case 'np-more': return player.state.id && menuSheet(player.state.id);
      case 'np-transcript': history.replaceState(null, '', location.href); closeNowPlaying(true); location.hash = sermonLink(player.state.id); return;
      case 'close-sheet': return closeSheet();
      case 'menu': return menuSheet(id);
      case 'save': return toggleSave(id);
      case 'done': return toggleDone(id);
      case 'queue-add': addToQueue(id); return refreshRows([id]);
      case 'queue-remove': setQueue(queue().filter(x => x !== id)); if (parseRoute().page === 'queue') render({ keepScroll: true }); else refreshRows([id]); return;
      case 'queue-up':
      case 'queue-down': {
        const list = queue();
        const i = list.indexOf(id);
        const j = action === 'queue-up' ? i - 1 : i + 1;
        if (i < 0 || j < 0 || j >= list.length) return;
        [list[i], list[j]] = [list[j], list[i]];
        setQueue(list);
        return render({ keepScroll: true });
      }
      case 'queue-clear': {
        const old = queue();
        setQueue([]);
        render({ keepScroll: true });
        return toast('Up next cleared', { label: 'Undo', run: () => { setQueue(old); render({ keepScroll: true }); } });
      }
      case 'play-collection': return playCollection(false);
      case 'queue-collection': return playCollection(true);
      case 'download': return downloadSermon(id);
      case 'download-remove': return removeDownloaded(id);
      case 'clear-downloads': {
        if (!await confirmSheet({ title: 'Remove all downloads?', body: 'Downloaded audio will be deleted from this device. Your progress is not affected.', confirm: 'Remove all', danger: true })) return;
        for (const d of await S.listDownloads()) await S.removeDownload(d.id);
        downloaded.clear();
        return render();
      }
      case 'share': return share(id);
      case 'tab-text': return reading?.showTab('text');
      case 'text-size': {
        saveSettings({ textSize: Math.min(30, Math.max(15, settings.textSize + Number(target.dataset.step))) });
        $$('[data-text-size]').forEach(el => { el.textContent = settings.textSize; });
        return;
      }
      case 'jump-current': {
        if (player.state.id !== reading?.id) { toast('Play this sermon to follow the audio'); return; }
        lastManualScroll = 0;
        followAlong(true);
        markedParagraph?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        return;
      }
      case 'play-from': {
        const manifest = await getManifest(id);
        const point = manifest?.paragraphs?.find(p => p.anchor === target.dataset.anchor);
        $$('.para-play').forEach(b => b.remove());
        if (point) play(id, { at: point.seconds });
        return;
      }
      case 'note-edit': {
        const note = personal.entries[target.dataset.key];
        const form = $('#note-form');
        form.dataset.editKey = target.dataset.key.split('/').slice(1).join('/');
        form.dataset.base = note.version;
        $('#note-text').value = note.value.text;
        $('#note-text').focus();
        $('#note-where').textContent = 'Editing note';
        return;
      }
      case 'note-delete': {
        const [sermon, ...kind] = target.dataset.key.split('/');
        await put(sermon, kind.join('/'), null);
        drawNotes(sermon);
        return toast('Note deleted');
      }
      case 'sync-now': await synchronize(); toast(needsSignIn ? 'Sign in again to sync' : 'Synced'); return render({ keepScroll: true });
      case 'narration-code': return await workerCode('narration');
      case 'translation-code': return await workerCode('translation');
      case 'anonymous-worker': return anonymousWorker();
      case 'background-code': return await backgroundCode();
      case 'translation-replace':
        if (await confirmSheet({ title: 'Replace your worker code', body: 'Do this if someone else got hold of your code. All your workers stop, background workers included, until you start them again with the new command.', confirm: 'Replace code', danger: true })) {
          await S.request('/api/translation/code', { replace: true });
          await workerCode('translation');
        }
        return;
      case 'translation-sample': return await translationSample(target.dataset.account);
      case 'translation-trust': {
        const gemma = target.dataset.account === '-1';
        if (!await confirmSheet(gemma || target.dataset.account === '0'
          ? { title: 'Publish these translations?', body: `Everything waiting from ${gemma ? 'Gemma' : 'computers without an account'} will be published. What ${gemma ? 'it sends' : 'they send'} later waits again.`, confirm: 'Publish' }
          : { title: 'Approve this contributor?', body: 'Everything they have sent, and everything they send from now on, will be published.', confirm: 'Approve' })) return;
        const { published } = await S.request('/api/translation/admin/trust', { account: Number(target.dataset.account) });
        await refreshTitles(true);
        toast(`Published ${published} translations`);
        return render({ keepScroll: true });
      }
      case 'translation-reject': {
        if (!await confirmSheet({ title: 'Discard these translations?', body: 'The waiting translations from this contributor will be deleted and the sermons returned to the queue.', confirm: 'Discard', danger: true })) return;
        await S.request('/api/translation/admin/reject', { account: Number(target.dataset.account) });
        return render({ keepScroll: true });
      }
      case 'translation-retry': await S.request('/api/translation/admin/retry', {}); return render({ keepScroll: true });
      case 'language': return await languageSheet();
      case 'read-original': readOriginal = !readOriginal; saveReading(); return render({ keepScroll: true });
      case 'narration-revoke':
        if (await confirmSheet({ title: 'Revoke worker code', body: 'All your workers stop and release their jobs, translation workers included. You get a new code next time.', confirm: 'Revoke code' })) {
          await S.request('/api/narration/revoke', {});
          toast('Worker code revoked');
        }
        return;
      case 'reauth': return reauthSheet();
      case 'export': {
        await synchronize();
        const saved = await S.profile(profileKey());
        const blob = new Blob([JSON.stringify({ version: 2, exportedAt: new Date().toISOString(), entries: Object.values(saved.entries).filter(e => e.value !== null) }, null, 2)], { type: 'application/json' });
        return saveBlob(blob, 'spurgeons-sermons-library.json');
      }
      case 'change-password': return passwordSheet('change');
      case 'delete-account': return email ? passwordSheet('delete') : (location.hash = '#account');
      case 'logout': return signOut();
      default:
    }
  } catch (error) {
    toast(error.message || 'Something went wrong');
  }
});

// Tap a paragraph to play from it.
main.addEventListener('click', event => {
  const para = event.target.closest('#prose [data-anchor]');
  if (!para || !reading || !hasAudio(reading.id) || event.target.closest('button, a') || getSelection()?.toString()) return;
  const existing = para.querySelector('.para-play');
  $$('.para-play').forEach(b => b.remove());
  if (existing) return;
  para.insertAdjacentHTML('afterbegin', `<button type="button" class="para-play" data-action="play-from" data-id="${reading.id}" data-anchor="${para.dataset.anchor}">${icon('play', 'i tiny')} Play from here</button>`);
});

document.addEventListener('change', event => {
  const el = event.target;
  if (el.dataset.setting) {
    saveSettings({ [el.dataset.setting]: el.checked });
    $$(`[data-setting="${el.dataset.setting}"]`).forEach(other => { other.checked = el.checked; });
    if (el.dataset.setting === 'followAlong' && el.checked) { lastManualScroll = 0; followAlong(true); }
  } else if (el.dataset.settingSelect) saveSettings({ [el.dataset.settingSelect]: Number(el.value) });
});

async function saveBlob(blob, filename) {
  if (native && plugins.Filesystem && plugins.Share) {
    const data = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1]); r.onerror = () => reject(r.error); r.readAsDataURL(blob); });
    const file = await plugins.Filesystem.writeFile({ path: filename, data, directory: 'CACHE' });
    await plugins.Share.share({ title: filename, files: [file.uri] });
    return;
  }
  const href = URL.createObjectURL(blob);
  const link = Object.assign(document.createElement('a'), { href, download: filename });
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

// Scrubber
const range = $('#np-range');
range.addEventListener('input', () => {
  const length = player.length || durationOf(player.state.id);
  const t = (Number(range.value) / 1000) * length;
  range.style.setProperty('--fill', `${Number(range.value) / 10}%`);
  $('#np-elapsed').textContent = clock(t);
  $('#np-left').textContent = `-${clock(length - t)}`;
});
range.addEventListener('change', () => player.seek((Number(range.value) / 1000) * (player.length || durationOf(player.state.id))));

// Swipe down to close the full player.
(() => {
  const np = $('.np-inner');
  let startY = null;
  np.addEventListener('touchstart', e => { if (e.target.closest('input, .np-live')) return; startY = e.touches[0].clientY; }, { passive: true });
  np.addEventListener('touchmove', e => { if (startY == null) return; const dy = Math.max(0, e.touches[0].clientY - startY); np.style.transform = `translateY(${dy}px)`; }, { passive: true });
  np.addEventListener('touchend', e => {
    if (startY == null) return;
    const dy = e.changedTouches[0].clientY - startY;
    np.style.transform = '';
    startY = null;
    if (dy > 120) closeNowPlaying();
  });
})();

document.addEventListener('keydown', event => {
  if (event.target.closest('input, textarea, select, [contenteditable]') || event.ctrlKey || event.metaKey || event.altKey) {
    if (event.key === 'Escape') event.target.blur?.();
    return;
  }
  const key = event.key;
  if (key === 'Escape') { if (closeSheet() || closeNowPlaying()) event.preventDefault(); return; }
  if (key === '/') { event.preventDefault(); location.hash = '#search'; return; }
  if (!player.state.id) return;
  const actions = {
    ' ': () => player.toggle(), k: () => player.toggle(),
    j: () => player.skip(-settings.skipBack), ArrowLeft: () => player.skip(-settings.skipBack),
    l: () => player.skip(settings.skipFwd), ArrowRight: () => player.skip(settings.skipFwd),
    '[': () => saveSettings({ rate: Math.max(0.5, player.state.rate - 0.1) }), ']': () => saveSettings({ rate: Math.min(3, player.state.rate + 0.1) }),
    n: () => { const next = nextAfter(player.state.id); if (next) play(next); },
  };
  if (actions[key] && !(key === ' ' && event.target.closest('button, a'))) { event.preventDefault(); actions[key](); }
});

function updateChrome() {
  const count = queue().length;
  $$('[data-queue-count]').forEach(el => { el.hidden = !count; el.textContent = count; });
  $$('[data-account-name]').forEach(el => { el.textContent = email ? email.split('@')[0] : 'Sign in'; });
  $$('[data-sync-status]').forEach(el => { el.textContent = !email ? 'Sync across devices' : needsSignIn ? 'Sign in again to sync' : personal.pending.length ? 'Syncing…' : 'Synced'; });
  $$('[data-avatar]').forEach(el => { el.innerHTML = email ? escape(email[0].toUpperCase()) : icon('user'); el.classList.toggle('signed-in', Boolean(email)); el.classList.toggle('warn', needsSignIn); });
}

// ───────────────────────── Lifecycle ─────────────────────────
window.addEventListener('hashchange', () => {
  scrollMemory.set(lastHash, window.scrollY);
  lastHash = location.hash;
  closeSheet();
  if (!$('#np').hidden && !history.state?.np) closeNowPlaying(true);
  render().catch(error => toast(error.message));
});
window.addEventListener('popstate', event => {
  if (!event.state?.np && !$('#np').hidden) closeNowPlaying(true);
});
window.addEventListener('scroll', () => { if (reading) reading.changed = true; }, { passive: true });
for (const type of ['wheel', 'touchmove', 'keydown']) window.addEventListener(type, () => { lastManualScroll = Date.now(); }, { passive: true });
window.addEventListener('online', () => { synchronize(); });
window.addEventListener('pagehide', () => { saveReading(); player.report(true); flushTally(); synchronize(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { saveReading(); player.report(true); flushTally(); synchronize(); }
  else { synchronize(); checkTranslations(); if (player.state.id) updatePlayerUI(); }
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (settings.theme === 'system') applyTheme(); });
setInterval(saveReading, 1500);
setInterval(() => { if (email && !document.hidden) synchronize(); }, 60000);
setInterval(() => { if (reading && (!titles[reading.id] || staleTitle()) && !document.hidden) checkTranslations(); }, 60000);
setInterval(() => { if (player.state.sleepAt || player.playing) updatePlayerUI(); }, 1000);

if (native && plugins.App) {
  plugins.App.addListener('backButton', () => {
    if (closeSheet() || closeNowPlaying()) return;
    if (location.hash && location.hash !== '#home' && location.hash !== '#') history.back();
    else plugins.App.minimizeApp?.();
  });
  plugins.App.addListener('pause', () => { player.report(true); flushTally(); synchronize(); });
  plugins.App.addListener('resume', () => synchronize());
}

async function loadCatalog() {
  const cached = await S.download('spurgeon-catalog').then(r => r?.text).catch(() => null);
  const fresh = S.content('/library/catalog.json', 20000).then(data => { S.saveDownload('spurgeon-catalog', { text: data }).catch(() => {}); return data; });
  if (cached?.items) { fresh.then(data => { if (data?.items?.length && data.items.length !== items.length) { setCatalog(data.items); render({ keepScroll: true }); } }).catch(() => {}); return cached; }
  return fresh;
}

function setCatalog(list) {
  items = list;
  byId = new Map(items.map(item => [item.id, item]));
  order = new Map(items.map((item, i) => [item.id, i]));
}

async function loadAudioIndex() {
  const cached = safeJson(localStorage.getItem('spurgeon-audio-index'));
  if (cached.audio) audioIdx = cached.audio;
  const refresh = S.content('/api/audio-index', 20000).then(data => {
    if (!data?.audio) return;
    const changed = Object.keys(data.audio).length !== Object.keys(audioIdx).length;
    audioIdx = data.audio;
    try { localStorage.setItem('spurgeon-audio-index', JSON.stringify({ audio: data.audio })); } catch {}
    if (changed) render({ keepScroll: true });
  }).catch(() => {});
  if (!cached.audio) await refresh;
}

async function initialize() {
  applyTheme();
  updateSkipLabels();
  if (!native && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  personal = await S.profile(profileKey());
  adoptSyncedSettings();
  updateChrome();
  const [catalog] = await Promise.all([loadCatalog(), loadAudioIndex(), startLanguage(titlesChanged)]);
  if (!catalog?.items) throw new Error('The sermon library couldn’t be loaded. Check your connection and try again.');
  setCatalog(catalog.items);
  downloaded = new Set((await S.listDownloads().catch(() => [])).filter(d => d.audio).map(d => d.id));
  document.body.classList.add('ready');
  await render();
  // Restore the last sermon into the mini player, paused, so the reader can resume with one tap.
  const last = Object.values(personal.entries).filter(e => e.key.endsWith('/listen') && e.value && inProgress(e.key.split('/')[0])).sort((a, b) => b.changed - a.changed)[0];
  if (last && !player.state.id) play(last.key.split('/')[0], { autoplay: false }).catch(() => {});
  if (!native || !email) {
    const session = await S.request('/api/session').catch(() => null);
    if (session?.email && session.email !== email) await signedIn(session, true);
    else if (session && !session.email && email && !S.token.get()) { needsSignIn = true; updateChrome(); }
  }
  synchronize();
}

initialize().catch(error => {
  main.innerHTML = `<div class="empty big"><h1>Couldn’t open the library</h1><p>${escape(error.message)}</p><button type="button" class="btn primary" data-action="reload">Try again</button></div>`;
});
