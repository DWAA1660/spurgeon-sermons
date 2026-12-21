// Audio engine: one <audio> element, lock-screen controls, sleep timer and progress callbacks.
const nativeSession = () => window.Capacitor?.isNativePlatform?.() ? window.Capacitor.Plugins?.MediaSession : null;

export function createPlayer({ audio, onProgress, onEnded, onChange, onError }) {
  const state = { id: null, title: '', subtitle: '', duration: 0, rate: 1, loading: false, sleepAt: 0, sleepEnd: false, artwork: '' };
  let lastReport = 0;
  let pendingSeek = null;
  let sleepTimer;
  let stallTimer;
  const listeners = new Set();
  const emit = () => { onChange?.(state); for (const listener of listeners) listener(state); };

  const session = {
    metadata() {
      const meta = { title: state.title, artist: 'C. H. Spurgeon', album: state.subtitle || 'Spurgeon’s Sermons', artwork: state.artwork ? [{ src: state.artwork, sizes: '512x512', type: 'image/png' }] : [] };
      const plugin = nativeSession();
      if (plugin) plugin.setMetadata(meta).catch(() => {});
      else if ('mediaSession' in navigator && 'MediaMetadata' in window) navigator.mediaSession.metadata = new MediaMetadata(meta);
    },
    playback() {
      const playbackState = !state.id ? 'none' : audio.paused ? 'paused' : 'playing';
      const plugin = nativeSession();
      if (plugin) plugin.setPlaybackState({ playbackState }).catch(() => {});
      else if ('mediaSession' in navigator) navigator.mediaSession.playbackState = playbackState;
      this.position();
    },
    position() {
      const duration = Number.isFinite(audio.duration) ? audio.duration : state.duration;
      if (!duration) return;
      const options = { duration, position: Math.min(duration, Math.max(0, audio.currentTime || 0)), playbackRate: audio.playbackRate || 1 };
      const plugin = nativeSession();
      try {
        if (plugin) plugin.setPositionState(options).catch(() => {});
        else navigator.mediaSession?.setPositionState?.(options);
      } catch { /* Position state support varies. */ }
    },
    handlers(actions) {
      const plugin = nativeSession();
      for (const [action, handler] of Object.entries(actions)) {
        try {
          if (plugin) plugin.setActionHandler({ action }, details => handler(details || {}));
          else navigator.mediaSession?.setActionHandler(action, handler);
        } catch { /* Not every action is supported everywhere. */ }
      }
    },
  };

  const player = {
    state,
    audio,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    get time() { return audio.currentTime || 0; },
    get playing() { return Boolean(state.id) && !audio.paused; },
    get length() { return Number.isFinite(audio.duration) && audio.duration ? audio.duration : state.duration; },

    async load({ id, src, title, subtitle, duration, at = 0, autoplay = true, artwork = '' }) {
      if (state.id && state.id !== id) report(true);
      Object.assign(state, { id, title, subtitle, duration: duration || 0, loading: true, artwork });
      pendingSeek = at > 0 ? at : null;
      audio.src = src;
      audio.playbackRate = state.rate;
      audio.defaultPlaybackRate = state.rate;
      try { audio.preservesPitch = true; } catch {}
      lastReport = at;
      session.metadata();
      emit();
      if (autoplay) await player.play();
      else audio.load();
    },

    async play() {
      if (!state.id) return;
      try {
        await audio.play();
      } catch (error) {
        if (error.name !== 'AbortError') onError?.(error);
      }
    },
    pause() { audio.pause(); },
    toggle() { return audio.paused ? player.play() : player.pause(); },
    seek(seconds) {
      const end = player.length || seconds;
      const target = Math.max(0, Math.min(end - 0.5, seconds));
      if (audio.readyState < 1) pendingSeek = target;
      else audio.currentTime = target;
      session.position();
      emit();
    },
    skip(delta) { player.seek((audio.currentTime || 0) + delta); },
    setRate(rate) {
      state.rate = Math.round(Math.min(3, Math.max(0.5, rate)) * 100) / 100;
      audio.playbackRate = state.rate;
      audio.defaultPlaybackRate = state.rate;
      session.position();
      emit();
    },
    // minutes > 0 sets a countdown, 'end' pauses when the current sermon finishes, 0 cancels.
    setSleep(minutes) {
      clearTimeout(sleepTimer);
      state.sleepAt = 0;
      state.sleepEnd = minutes === 'end';
      if (typeof minutes === 'number' && minutes > 0) {
        state.sleepAt = Date.now() + minutes * 60000;
        const tick = () => {
          if (!state.sleepAt) return;
          if (Date.now() >= state.sleepAt) { fadeOut(); state.sleepAt = 0; emit(); return; }
          sleepTimer = setTimeout(tick, 1000);
          emit();
        };
        tick();
      }
      emit();
    },
    stop() {
      report(true);
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      Object.assign(state, { id: null, title: '', subtitle: '', duration: 0, loading: false });
      player.setSleep(0);
      session.playback();
      if ('mediaSession' in navigator && !nativeSession()) navigator.mediaSession.metadata = null;
      emit();
    },
    report: force => report(force),
    bindRemote(actions) { session.handlers(actions); },
  };

  function fadeOut() {
    const start = audio.volume;
    let step = 0;
    const timer = setInterval(() => {
      step++;
      audio.volume = Math.max(0, start * (1 - step / 20));
      if (step >= 20) {
        clearInterval(timer);
        audio.pause();
        audio.volume = start;
      }
    }, 150);
  }

  function report(force = false) {
    if (!state.id || !audio.readyState || !Number.isFinite(audio.currentTime)) return;
    const time = audio.currentTime;
    if (!force && Math.abs(time - lastReport) < 5) return;
    lastReport = time;
    onProgress?.(state.id, time, player.length, force);
  }

  audio.addEventListener('loadedmetadata', () => {
    if (pendingSeek != null) {
      try { audio.currentTime = Math.min(pendingSeek, (audio.duration || pendingSeek + 1) - 1); } catch {}
      pendingSeek = null;
    }
    if (Number.isFinite(audio.duration)) state.duration = audio.duration;
    session.position();
    emit();
  });
  audio.addEventListener('waiting', () => { state.loading = true; emit(); });
  audio.addEventListener('canplay', () => { state.loading = false; emit(); });
  audio.addEventListener('playing', () => { state.loading = false; session.playback(); emit(); });
  audio.addEventListener('play', () => { session.playback(); emit(); });
  audio.addEventListener('pause', () => { report(true); session.playback(); emit(); });
  audio.addEventListener('seeked', () => { report(true); emit(); });
  audio.addEventListener('ratechange', () => session.position());
  audio.addEventListener('timeupdate', () => {
    report();
    emit();
  });
  audio.addEventListener('ended', () => {
    const id = state.id;
    report(true);
    session.playback();
    const stopHere = state.sleepEnd;
    if (stopHere) state.sleepEnd = false;
    emit();
    onEnded?.(id, { stopHere });
  });
  // Recover from dropped connections by reloading at the same position.
  audio.addEventListener('error', () => {
    if (!state.id || !audio.src) return;
    const resumeAt = audio.currentTime || lastReport;
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      if (!state.id || !navigator.onLine) { state.loading = false; emit(); onError?.(new Error('Playback stopped. Check your connection.')); return; }
      const src = audio.src;
      pendingSeek = resumeAt;
      audio.src = src;
      audio.play().catch(() => {});
    }, 2500);
  });

  player.bindRemote({
    play: () => player.play(),
    pause: () => player.pause(),
    stop: () => player.pause(),
    seekbackward: details => player.skip(-(details?.seekOffset || 15)),
    seekforward: details => player.skip(details?.seekOffset || 30),
    seekto: details => { const t = details?.seekTime; if (Number.isFinite(t)) player.seek(t); },
  });
  return player;
}
