/* ─────────────────────────────────────────────────────────────────────────
   GRABBIT — Main app
   ───────────────────────────────────────────────────────────────────────── */

/* ── State ─────────────────────────────────────────────────────────────────── */
const State = {
  settings: {},
  currentResult: null,
  editing: null,       // queue item being edited, if any
  selectedVideo: null,
  selectedAudio: null,
  selectedSubs:  [],   // [{ lang, auto, forced }]
  // Phase 4: section toggles and container choice
  videoEnabled:    true,
  audioEnabled:    true,
  subsEnabled:     false,
  outputContainer: 'mp4',
  // Phase 9: per-download destination override (single + playlist). Defaults
  // to the global output_dir at result time; the add flows fall back to the
  // global default if it's somehow empty.
  destDir: '',
  queueItems: [],
  queueStats: { total: 0, pending: 0, active: 0, completed: 0, error: 0 },
  // Phase 9: true while a single-video or playlist analysis is in flight.
  // Used by requestClose() to warn before quitting mid-analysis.
  analyzing: false,
  playlistInfo: null,
  playlistEntries:  [],
  playlistSelected: new Set(),
  // Phase 6: per-entry format selections and global format availability maps
  plEntrySelections: {},  // { entryId: { video: format_id|null, audio: format_id|null } }
  plVideoFormatMap:  {},  // { key → { label, count, total, byEntry: {id: format_id} } }
  plAudioFormatMap:  {},
  plVideoEnabled:  true,
  plAudioEnabled:  true,
  plSubsEnabled:      false,
  plSubs:             [],   // global playlist choice: [{ key, lang, auto, forced }]
  plSubtitleFormatMap: {},   // { key → { lang, auto, count, total, hasEntry } }
};

/* ── Helpers ───────────────────────────────────────────────────────────────── */
function qs(sel, ctx = document) { return ctx.querySelector(sel); }
function qsa(sel, ctx = document) { return [...ctx.querySelectorAll(sel)]; }

function fmtDuration(secs) {
  if (!secs) return '';
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = Math.floor(secs % 60);
  if (h) return `${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
  return `${m}:${String(s).padStart(2,'0')}`;
}

/* ── Format section toggle ─────────────────────────────────────────────────── */
function toggleSection(type, enabled) {
  if (type === 'video') {
    State.videoEnabled = enabled;
    qs('#section-video')?.classList.toggle('disabled', !enabled);
    const cr = qs('#container-row');
    if (cr) cr.style.display = enabled ? '' : 'none';
    const h = qs('#video-size-hint');
    if (!enabled) {
      if (h) h.textContent = '';
    } else if (h && State.selectedVideo) {
      // Restore size hint for the currently selected chip
      const fmt = State.currentResult?.video_formats?.find(f => f.format_id === State.selectedVideo);
      h.textContent = fmt?.filesize_human ? `~${fmt.filesize_human}` : '';
    }
  } else if (type === 'audio') {
    State.audioEnabled = enabled;
    qs('#section-audio')?.classList.toggle('disabled', !enabled);
    const h = qs('#audio-size-hint');
    if (!enabled) {
      if (h) h.textContent = '';
    } else if (h && State.selectedAudio) {
      const fmt = State.currentResult?.audio_formats?.find(f => f.format_id === State.selectedAudio);
      h.textContent = fmt?.filesize_human ? `~${fmt.filesize_human}` : '';
    }
  } else if (type === 'subs') {
    State.subsEnabled = enabled;
    qs('#section-subs')?.classList.toggle('disabled', !enabled);
  }
}

function selectContainer(ext) {
  State.outputContainer = ext;
  ['mp4', 'mkv'].forEach(e => {
    qs(`#container-${e}`)?.classList.toggle('selected', e === ext);
  });
}

async function openSourceUrl() {
  const url = State.currentResult?.webpage_url;
  if (!url) return;
  try { if (window.pywebview?.api?.open_url) await window.pywebview.api.open_url(url); } catch {}
}

/* ── Custom dialog (replaces browser confirm/alert) ────────────────────────── */
function showDialog({ title, message, confirmText, cancelText = null, danger = false }) {
  return new Promise(resolve => {
    qs('#dialog-title').textContent   = title;
    qs('#dialog-message').textContent = message;

    const okBtn = qs('#dialog-ok-btn');
    okBtn.textContent = confirmText || I18N.t('dialog.ok');
    okBtn.className   = `btn ${danger ? 'btn-primary danger' : 'btn-primary'}`;

    const cancelBtn = qs('#dialog-cancel-btn');
    if (cancelText !== null) {
      cancelBtn.textContent  = cancelText || I18N.t('dialog.cancel');
      cancelBtn.style.display = '';
    } else {
      cancelBtn.style.display = 'none';
    }

    qs('#dialog-box').classList.toggle('danger', danger);
    qs('#dialog-overlay').classList.remove('hidden');

    const close = (result) => {
      qs('#dialog-overlay').classList.add('hidden');
      resolve(result);
    };

    okBtn.onclick     = () => close(true);
    cancelBtn.onclick = () => close(false);
    // Click outside the box to dismiss
    qs('#dialog-overlay').onclick = (e) => {
      if (e.target === qs('#dialog-overlay')) close(false);
    };
  });
}

/* ── Phase 9: close confirmation ───────────────────────────────────────────── */

// True when quitting now would interrupt real work: a download actively
// streaming, or an analysis (single or playlist) in flight. Queued PENDING /
// PAUSED items are NOT counted — the queue is persisted and resumes on the
// next launch, so leaving them behind loses nothing.
function isAppBusy() {
  const active = State.queueStats?.active || 0;
  return State.analyzing === true || active > 0;
}

// Single funnel for every close path (custom title-bar X button and the
// OS-level close intercepted by the Python `closing` event). Shows the inline
// confirmation only when busy; otherwise quits straight away, preserving the
// original click-to-close behaviour.
async function requestClose() {
  if (isAppBusy()) {
    const active = State.queueStats?.active || 0;
    let message;
    if (State.analyzing && active > 0) {
      message = I18N.t('close.confirm.both', { n: active });
    } else if (active > 0) {
      message = I18N.t('close.confirm.active', { n: active });
    } else {
      message = I18N.t('close.confirm.analyzing');
    }
    const ok = await showDialog({
      title:       I18N.t('close.confirm.title'),
      message,
      confirmText: I18N.t('close.confirm.quit'),
      cancelText:  I18N.t('close.confirm.stay'),
      danger:      true,
    });
    if (!ok) return;
  }
  try {
    if (window.pywebview?.api?.close_window) await window.pywebview.api.close_window();
  } catch { /* nothing else we can do — the window is going away */ }
}

// Reachable from inline onclick and from Python evaluate_js (Qt WebEngine does
// not promote top-level declarations to window reliably, so assign explicitly).
window.isAppBusy   = isAppBusy;
window.requestClose = requestClose;

// Fire a native OS notification only when GRABBIT is NOT focused — i.e. the
// user is looking at something else (minimized or another window). When the
// app has focus the in-app toast is enough, so a banner would just be noise.
// document.hasFocus() is queried live at call time: no listeners, no state.
function notifyIfBackground(body) {
  if (State.settings?.notify_on_complete === false) return;
  if (document.hasFocus()) return;
  try {
    if (window.pywebview?.api?.notify) window.pywebview.api.notify('GRABBIT', body);
  } catch { /* notifications are best-effort — never let one break the UI */ }
}

// Phase 9: set the per-download destination and reflect it in both result
// panels (single + playlist). One source of truth (State.destDir); the two
// readonly inputs are just displays kept in sync.
function setDestDir(path) {
  State.destDir = path || '';
  const shown = State.destDir || State.settings?.output_dir || '';
  const v = qs('#dest-dir-video'); if (v) v.value = shown;
  const p = qs('#dest-dir-pl');    if (p) p.value = shown;
}

// FFmpeg detection: updates the settings status line and toggles the header
// banner. Called on startup and after saving settings (the path may change).
async function refreshFfmpegStatus() {
  let info;
  try { info = await API.getFfmpegInfo(); } catch { return; }

  const statusEl = qs('#ffmpeg-status');
  if (statusEl) {
    if (info.found) {
      statusEl.textContent = I18N.t('settings.ffmpeg_detected', { path: info.path });
      statusEl.className = 'ffmpeg-status ok';
    } else {
      statusEl.textContent = I18N.t('settings.ffmpeg_missing');
      statusEl.className = 'ffmpeg-status err';
    }
  }
  const banner = qs('#ffmpeg-banner');
  if (banner) banner.classList.toggle('hidden', !!info.found);
}
window.refreshFfmpegStatus = refreshFfmpegStatus;

// Fetch the app version and show it next to the logo.
async function loadVersion() {
  try {
    const { version } = await API.getVersion();
    const el = qs('#app-version');
    if (el && version) el.textContent = 'v' + version;
  } catch { /* header just shows no version if this fails */ }
}
function toast(msg, type = 'info', duration = 3500) {
  const c = qs('#toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  c.appendChild(el);
  setTimeout(() => el.remove(), duration);
}

/* ── Theme ─────────────────────────────────────────────────────────────────── */
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  // Update theme chip selection in settings (if rendered)
  setChipSel?.('theme-chip-row', theme, 'data-theme');
}

function toggleTheme() {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  API.saveSettings({ theme: next });
  State.settings.theme = next;
}

/* ── Tab navigation ────────────────────────────────────────────────────────── */
function switchTab(id) {
  // CSS handles the fade transition via opacity — just toggle the active class.
  qsa('.nav-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === id));
  qsa('.tab-pane').forEach(p => p.classList.toggle('active', p.id === `tab-${id}`));

  // Auto-paste: whenever the user lands on the Download tab with an empty field
  if (id === 'download') checkAndAutoPaste();
}

/* ── Clipboard auto-paste helper ───────────────────────────────────────────── */
async function checkAndAutoPaste() {
  if (qs('#url-input').value.trim()) return;

  // Use the pywebview Python bridge only.
  // navigator.clipboard.readText() is intentionally NOT used: it triggers a
  // Qt WebEngine permission request that hits a bug in pywebview's PySide6
  // integration (setFeaturePermission called with wrong argument types).
  try {
    if (window.pywebview?.api?.get_clipboard) {
      const text = await window.pywebview.api.get_clipboard();
      if (text && /^https?:\/\//i.test(text.trim())) {
        qs('#url-input').value = text.trim();
        toast(I18N.t('download.auto_pasted'), 'info', 2500);
      }
    }
  } catch {}
}

/* ── Error parser — maps raw yt-dlp messages to user-friendly strings ──────── */
function parseYtdlpError(msg) {
  if (!msg) return I18N.t('errors.unknown');
  const m = msg.toLowerCase();
  // HTTP status codes
  if (m.includes('http error 403'))                                    return I18N.t('errors.forbidden');
  if (m.includes('http error 429'))                                    return I18N.t('errors.rate_limit');
  if (m.includes('http error 404') || m.includes('unable to download webpage')) return I18N.t('errors.not_found');
  // Video state
  if (m.includes('private video'))                                     return I18N.t('errors.private');
  if (m.includes('video unavailable') || m.includes('not available')) return I18N.t('errors.unavailable');
  if (m.includes('members-only') || m.includes('this video is only available')) return I18N.t('errors.members_only');
  // Site support
  if (m.includes('unable to extract') || m.includes('unsupported url')) return I18N.t('errors.unsupported');
  // Age restriction
  if (m.includes('confirm your age') || m.includes('age-restricted')) return I18N.t('errors.age_restricted');
  // Network
  if (m.includes('timed out') || m.includes('connection refused') || m.includes('network')) return I18N.t('errors.network');
  // Fallback: show first line only, capped at 120 chars — avoids walls of raw text
  const firstLine = msg.split('\n')[0].replace(/^ERROR:\s*/i, '').trim();
  return firstLine.length > 120 ? firstLine.substring(0, 117) + '…' : firstLine;
}

/* ── URL input ─────────────────────────────────────────────────────────────── */
async function handleAnalyze() {
  const url = qs('#url-input').value.trim();
  if (!url) {
    qs('#url-input').focus();
    return;
  }
  resetResult();
  showSkeleton(true);
  State.analyzing = true;

  try {
    const result = await API.analyze(url);
    showSkeleton(false);

    if (result.type === 'playlist') {
      // handlePlaylistResult takes ownership of State.analyzing: its per-entry
      // loop keeps it true until every entry has been analysed, then clears it.
      handlePlaylistResult(result);
    } else {
      handleVideoResult(result);
      State.analyzing = false;
    }
  } catch (err) {
    showSkeleton(false);
    toast(parseYtdlpError(err.message), 'error');
    State.analyzing = false;
  }
}

function resetResult() {
  if (State.editing) {   // leaving edit mode: give back the session's own choices
    applyEditModals(State.editing.audio, State.editing.params);
    State.editing = null;
    setAddButtonLabel('download.add_queue');
  }
  State.currentResult  = null;
  State.selectedVideo  = null;
  State.selectedAudio  = null;
  State.selectedSubs   = [];
  State.videoEnabled   = true;
  State.audioEnabled   = true;
  State.subsEnabled    = false;
  State.playlistInfo   = null;
  State.playlistEntries = [];
  qs('#result-card').classList.remove('visible');
  qs('#playlist-analysis').classList.remove('visible');
  const vh = qs('#video-size-hint'); if (vh) vh.textContent = '';
  const ah = qs('#audio-size-hint'); if (ah) ah.textContent = '';
  // Unconditional badge reset: video/audio/subs badges are only rewritten by
  // selectVideoFormat/selectAudioFormat/selectSub, which don't run at all
  // when a link has no video, no audio, or no matching subtitle — leaving a
  // PREVIOUS link's badge on screen otherwise. Clear all three explicitly so
  // there's never a stale badge, regardless of what the next link turns out
  // to have.
  ['video', 'audio', 'subs'].forEach(type => updateFormatSectionBadge(type, null));
}

/* ── Skeleton loader ────────────────────────────────────────────────────────── */
function showSkeleton(visible) {
  qs('#skeleton-card').classList.toggle('visible', visible);
  qs('#analyze-btn').disabled = visible;
}

/* ── Video result ──────────────────────────────────────────────────────────── */
function handleVideoResult(result) {
  State.currentResult = result;
  setDestDir(State.settings.output_dir);   // start from the global default

  const thumb = qs('#result-thumb');
  if (result.thumbnail) {
    thumb.src = result.thumbnail;
    thumb.style.display = 'block';
    qs('#result-thumb-ph').style.display = 'none';
  } else {
    thumb.style.display = 'none';
    qs('#result-thumb-ph').style.display = 'flex';
  }

  qs('#result-title').textContent     = result.title || '—';
  qs('#result-duration').textContent  = fmtDuration(result.duration);
  qs('#result-uploader').textContent  = result.uploader || '';

  // Extractor — clickable link to source
  const extEl = qs('#result-extractor');
  extEl.textContent = result.extractor || '';
  if (result.webpage_url) {
    extEl.style.cssText = 'color:var(--accent);cursor:pointer;text-decoration:underline;text-underline-offset:2px';
    extEl.title = result.webpage_url;
    extEl.innerHTML = `${result.extractor || ''} <span style="font-size:10px;opacity:0.7">↗</span>`;
    extEl.onclick = openSourceUrl;
  } else {
    extEl.style.cssText = '';
    extEl.onclick = null;
  }

  const bestV = result.best_video;
  const bestA = result.best_audio;
  qs('#result-best-video').textContent = bestV ? bestV.quality_label : '—';
  qs('#result-best-audio').textContent = bestA ? bestA.quality_label : '—';
  qs('#result-has-subs').textContent = result.has_subtitles
    ? I18N.t('analyze.subs_yes') : I18N.t('analyze.subs_no');

  renderVideoFormats(result.video_formats || []);
  renderAudioFormats(result.audio_formats || []);
  renderSubtitles(result.subtitles || {});
  applyDefaults(result);

  // Bind toggle events
  qs('#video-toggle').onchange = e => toggleSection('video', e.target.checked);
  qs('#audio-toggle').onchange = e => toggleSection('audio', e.target.checked);
  qs('#subs-toggle').onchange  = e => toggleSection('subs',  e.target.checked);

  qs('#result-card').classList.add('visible');
}

function applyDefaults(result) {
  const s = State.settings;

  // Reset everything first, unconditionally — a link may have no video, no
  // audio, or no matching subtitle, so the selection logic below may not run
  // for one or more sections. Clearing state + badges here first guarantees
  // this always starts from a clean slate before any selection is (maybe)
  // made, instead of relying on each selector to overwrite the previous
  // link's leftovers.
  State.selectedVideo = null;
  State.selectedAudio = null;
  State.selectedSubs  = [];
  ['video', 'audio', 'subs'].forEach(type => updateFormatSectionBadge(type, null));

  // Video toggle: ON only if there are video formats
  const hasVideo = (result.video_formats || []).length > 0;
  State.videoEnabled = hasVideo;
  qs('#video-toggle').checked = hasVideo;
  qs('#section-video').classList.toggle('disabled', !hasVideo);
  const cr = qs('#container-row');
  if (cr) cr.style.display = hasVideo ? '' : 'none';

  // Audio toggle: ON only if there are audio formats
  const hasAudio = (result.audio_formats || []).length > 0;
  State.audioEnabled = hasAudio;
  qs('#audio-toggle').checked = hasAudio;
  qs('#section-audio').classList.toggle('disabled', !hasAudio);

  // Subtitles toggle: default OFF unless the preferred language actually
  // exists for THIS video — checking only "does it have some subtitles"
  // (regardless of language) left the toggle ON with no subtitle actually
  // selected/downloaded whenever a new video didn't have the default
  // language, which looked like a leftover from the previous video.
  const manualMatch = !!(s.default_sub_lang && result.subtitles?.manual?.[s.default_sub_lang]);
  const autoMatch   = !!(s.default_sub_lang && s.default_sub_auto && result.subtitles?.automatic?.[s.default_sub_lang]);
  const wantSubs = manualMatch || autoMatch;
  State.subsEnabled = wantSubs;
  qs('#subs-toggle').checked = wantSubs;
  qs('#section-subs').classList.toggle('disabled', !wantSubs);

  // Container
  State.outputContainer = s.default_video_ext === 'mkv' ? 'mkv' : 'mp4';
  selectContainer(State.outputContainer);

  // Pre-select video format
  if (hasVideo) {
    if (s.default_video_quality === 'best') {
      selectVideoFormat(result.video_formats[0].format_id);
    } else {
      const target = parseInt(s.default_video_quality) || 9999;
      const match  = result.video_formats.find(f => (f.height || 0) <= target)
                     || result.video_formats[0];
      if (match) selectVideoFormat(match.format_id);
    }
  }

  // Pre-select audio format
  if (hasAudio) {
    const langMatch = s.default_audio_lang
      ? result.audio_formats.find(f => f.language === s.default_audio_lang)
      : null;
    selectAudioFormat((langMatch || result.audio_formats[0]).format_id);
  }

  // Pre-select subtitle (reuses the matches computed above). Always call
  // selectSub() — including the "no match" case — so the header badge and
  // chip list are re-synced for the new video. selectVideoFormat/
  // selectAudioFormat above always run unconditionally and so always
  // refresh their own badges, but this subtitle branch used to skip the
  // call entirely when nothing matched, leaving the PREVIOUS video's
  // subtitle badge (e.g. "Italian (auto)") visible even though the toggle
  // was correctly OFF and nothing was actually selected/downloaded.
  if (manualMatch)      selectSub(s.default_sub_lang, false);
  else if (autoMatch)   selectSub(s.default_sub_lang, true);
  else                  selectSub(null, false);
}

/* ── Format chips ──────────────────────────────────────────────────────────── */
function renderVideoFormats(formats) {
  const wrap    = qs('#video-formats');
  const countEl = qs('#video-count');
  wrap.innerHTML = '';

  if (!formats.length) {
    wrap.innerHTML = `<span class="muted small">${I18N.t('formats.none')}</span>`;
    if (countEl) countEl.textContent = '';
    return;
  }
  if (countEl) countEl.textContent = `${formats.length} ${I18N.t('formats.video_count')}`;

  const groups = [
    { label: '4K',  test: h => h >= 2160 },
    { label: 'FHD', test: h => h >= 1080 && h < 2160 },
    { label: 'HD',  test: h => h >= 720  && h < 1080 },
    { label: 'SD',  test: h => h > 0     && h < 720  },
    { label: '',    test: () => true },
  ];

  let lastGroup = null;
  let chipArea  = null;    // the .format-group-chips div of the current group

  formats.forEach(f => {
    const h     = f.height || 0;
    const group = groups.find(g => g.test(h));

    if (group !== lastGroup) {
      const groupDiv = document.createElement('div');
      groupDiv.className = 'format-group';

      const lbl = document.createElement('span');
      lbl.className = 'format-group-label';
      lbl.textContent = group.label;

      chipArea = document.createElement('div');
      chipArea.className = 'format-group-chips';

      groupDiv.appendChild(lbl);
      groupDiv.appendChild(chipArea);
      wrap.appendChild(groupDiv);
      lastGroup = group;
    }

    const chip = document.createElement('button');
    chip.className = 'format-chip';
    chip.dataset.formatId = f.format_id;

    const parts = [f.quality_label];
    if (f.codec) parts.push(f.codec);
    if (f.ext)   parts.push(f.ext);
    chip.textContent = parts.join(' · ');

    const tips = [];
    if (f.fps)            tips.push(`${f.fps}fps`);
    if (f.filesize_human) tips.push(`~${f.filesize_human}`);
    if (f.combined)       tips.push('video+audio');
    chip.title = tips.join(' · ');

    chip.onclick = () => selectVideoFormat(f.format_id);
    chipArea.appendChild(chip);
  });
}

function selectVideoFormat(id) {
  State.selectedVideo = id;
  qsa('.format-chip', qs('#video-formats')).forEach(c =>
    c.classList.toggle('selected', c.dataset.formatId === id)
  );
  const fmt  = State.currentResult?.video_formats?.find(f => f.format_id === id);
  const hint = qs('#video-size-hint');
  if (hint) hint.textContent = fmt?.filesize_human ? `~${fmt.filesize_human}` : '';
  // Update accordion header badge
  updateFormatSectionBadge('video', fmt
    ? [fmt.quality_label, fmt.codec].filter(Boolean).join(' · ') : null);
}

function renderAudioFormats(formats) {
  const wrap    = qs('#audio-formats');
  const countEl = qs('#audio-count');
  wrap.innerHTML = '';

  if (!formats.length) {
    wrap.innerHTML = `<span class="muted small">${I18N.t('formats.none')}</span>`;
    if (countEl) countEl.textContent = '';
    return;
  }
  if (countEl) countEl.textContent = `${formats.length} ${I18N.t('formats.audio_count')}`;

  formats.forEach(f => {
    const chip = document.createElement('button');
    chip.className = 'format-chip';
    chip.dataset.formatId = f.format_id;

    // Label: bitrate · codec · lang
    const parts = [f.quality_label];
    if (f.codec)    parts.push(f.codec);
    if (f.ext)      parts.push(f.ext);
    if (f.language) parts.push(`[${f.language}]`);
    chip.textContent = parts.join(' · ');

    if (f.filesize_human) chip.title = `~${f.filesize_human}`;
    chip.onclick = () => selectAudioFormat(f.format_id);
    wrap.appendChild(chip);
  });
}

function selectAudioFormat(id) {
  State.selectedAudio = id;
  qsa('.format-chip', qs('#audio-formats')).forEach(c =>
    c.classList.toggle('selected', c.dataset.formatId === id)
  );
  const fmt  = State.currentResult?.audio_formats?.find(f => f.format_id === id);
  const hint = qs('#audio-size-hint');
  if (hint) hint.textContent = fmt?.filesize_human ? `~${fmt.filesize_human}` : '';
  updateFormatSectionBadge('audio', fmt
    ? [fmt.quality_label, fmt.codec].filter(Boolean).join(' · ') : null);
}

/* ── Subtitle list ─────────────────────────────────────────────────────────── */
function renderSubtitles(subs) {
  const wrap = qs('#sub-list');
  wrap.innerHTML = '';

  const all = [];
  Object.entries(subs.manual    || {}).forEach(([lang]) => all.push({ lang, auto: false }));
  Object.entries(subs.automatic || {}).forEach(([lang]) => {
    if (!subs.manual?.[lang]) all.push({ lang, auto: true });
  });

  if (!all.length) {
    wrap.innerHTML = `<span class="muted small">${I18N.t('subtitles.none')}</span>`;
    return;
  }

  const none = document.createElement('div');
  none.className = 'sub-item selected';
  none.dataset.lang = '__none__';
  none.innerHTML = `<span class="sub-item-lang">${I18N.t('subtitles.none_option')}</span>`;
  none.onclick = () => selectSub(null, false);
  wrap.appendChild(none);

  all.forEach(({ lang, auto }) => {
    const el = document.createElement('div');
    el.className = 'sub-item';
    el.dataset.lang = lang;
    el.dataset.auto = auto;
    el.innerHTML = `
      <span class="sub-item-lang">${langName(lang)}</span>
      <span class="sub-item-type ${auto ? 'auto' : 'manual'}">
        ${auto ? I18N.t('subtitles.auto') : I18N.t('subtitles.manual')}
      </span>`;
    el.onclick = () => selectSub(lang, auto);
    wrap.appendChild(el);
  });
}

// Click on a language adds it, a second click removes it; "None" clears all.
function selectSub(lang, auto) {
  State.selectedSubs = toggleSub(State.selectedSubs, lang, auto);
  refreshSingleSubs();
}

function refreshSingleSubs() {
  const list = qs('#sub-list');
  markSubItems(list, State.selectedSubs);
  renderChosenSubs(list, State.selectedSubs,
    lang => { State.selectedSubs = toggleForced(State.selectedSubs, lang); refreshSingleSubs(); },
    lang => selectSub(lang));
  updateFormatSectionBadge('subs', subsLabel(State.selectedSubs));
}

/* ── Multi-subtitle helpers (single video, playlist, playlist entry) ───────── */
function toggleSub(list, lang, auto, extra = {}) {
  if (!lang) return [];
  return list.some(s => s.lang === lang)
    ? list.filter(s => s.lang !== lang)
    : [...list, { lang, auto: !!auto, forced: false, ...extra }];
}

// At most one forced track; clicking the active one turns it off.
function toggleForced(list, lang) {
  return list.map(s => ({ ...s, forced: s.lang === lang && !s.forced }));
}

function subsLabel(list) {
  return list.length
    ? list.map(s => langName(s.lang) + (s.auto ? ' (auto)' : '')).join(', ') : null;
}

function markSubItems(wrap, list) {
  if (!wrap) return;
  qsa('.sub-item', wrap).forEach(el => el.classList.toggle('selected',
    el.dataset.lang === '__none__' ? !list.length : list.some(s => s.lang === el.dataset.lang)));
}

// The "chosen" row above a language list: Forced switch and ✕ for each language.
function renderChosenSubs(anchor, list, onForce, onRemove) {
  const parent = anchor?.parentElement;
  if (!parent) return;
  let row = parent.querySelector(':scope > .sub-chosen');
  if (!row) {
    row = document.createElement('div');
    row.className = 'sub-chosen';
    parent.prepend(row);
  }
  row.innerHTML = '';
  list.forEach(s => {
    const chip = document.createElement('span');
    chip.className = 'format-chip selected';
    chip.textContent = langName(s.lang) + (s.auto ? ' (auto)' : '');
    const forced = document.createElement('button');
    forced.type = 'button';
    forced.className = `sub-forced${s.forced ? ' on' : ''}`;
    forced.textContent = 'Forced';
    forced.title = I18N.t('subtitles.forced_hint');
    forced.onclick = () => onForce(s.lang);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'sub-remove';
    remove.textContent = '✕';
    remove.title = I18N.t('queue.remove');
    remove.onclick = () => onRemove(s.lang);
    chip.append(forced, remove);
    row.appendChild(chip);
  });
}

/* ── Add to queue ──────────────────────────────────────────────────────────── */
async function addCurrentToQueue() {
  const result = State.currentResult;
  if (!result) return;

  // Guard: at least one stream must be enabled
  if (!State.videoEnabled && !State.audioEnabled) {
    toast(I18N.t('download.no_streams'), 'error');
    return;
  }

  const options = {
    thumbnail:            result.thumbnail,
    output_dir:           State.destDir || State.settings.output_dir,
    merge_output_format:  State.outputContainer || 'mp4',
  };

  if (State.videoEnabled && State.selectedVideo)
    options.format_video = State.selectedVideo;

  if (State.audioEnabled && State.selectedAudio)
    options.format_audio = State.selectedAudio;

  if (State.subsEnabled && State.selectedSubs.length) {
    options.subtitles = State.selectedSubs;
    options.embed_subs    = State.settings.embed_subs;
  }

  // Attach advanced modal params (if any were applied)
  if (ModalState.activeCount > 0) {
    options.extra_params = ModalState.applied;
  }

  // Audio conversion: always sent explicitly (null = keep source as-is) so an
  // explicit "Sorgente" choice here can't be silently overridden by the
  // server-side default when the global setting is enabled.
  options.audio_convert = AudioModalState.applied;

  try {
    const editingId = State.editing?.id || '';
    await API.addToQueue(result.webpage_url, result.title, options, editingId);
    toast(I18N.t(editingId ? 'queue.updated' : 'queue.added'), 'success');
    qs('#url-input').value = '';
    resetResult();
    switchTab('queue');
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* ── Queue rendering ───────────────────────────────────────────────────────── */
function renderQueue(items, stats) {
  renderStats(stats);   // also updates State.queueStats
  updateQueueBadge(stats.total);

  const list = qs('#dl-list');
  if (!items.length) {
    list.innerHTML = `
      <div class="empty-state">
        <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <path d="M12 3v12m0 0l-4-4m4 4l4-4M3 17v2a2 2 0 002 2h14a2 2 0 002-2v-2"/>
        </svg>
        <p data-i18n="queue.empty">${I18N.t('queue.empty')}</p>
      </div>`;
    return;
  }

  list.innerHTML = '';
  items.forEach(item => {
    list.appendChild(buildDlItem(item));
  });
}

function buildDlItem(item) {
  const el = document.createElement('div');
  el.className = `dl-item status-${item.status}`;
  el.id = `dl-${item.id}`;

  const thumbHTML = item.thumbnail
    ? `<img class="dl-thumb" src="${item.thumbnail}" alt="" onerror="this.style.display='none'">`
    : `<div class="dl-thumb-ph">⬇</div>`;

  const isActive    = item.status === 'downloading';
  const isComplete  = item.status === 'completed';
  const isPaused    = item.status === 'paused';
  const isError     = item.status === 'error';
  const isCancelled = item.status === 'cancelled';

  const progressHTML = (isActive || isPaused) ? `
    <div class="dl-progress-row">
      <div class="progress-bar-wrap"><div class="progress-bar-fill" style="width:${item.progress}%"></div></div>
      <span class="dl-pct">${item.progress.toFixed(0)}%</span>
    </div>
    ${isActive ? `<div class="dl-meta"><span class="dl-speed">${item.speed || ''}</span>${item.eta ? ` · ETA ${item.eta}` : ''}</div>` : ''}` : '';

  const errorHTML = isError
    ? `<div class="dl-meta" style="color:var(--danger)">${parseYtdlpError(item.error)}</div>` : '';

  const skipped = item.options?.subs_skipped;
  const noticeHTML = skipped?.length
    ? `<div class="dl-meta" style="color:var(--danger)">${I18N.t('queue.subs_skipped', { langs: skipped.map(langName).join(', ') })}</div>` : '';

  const badgeText = I18N.t(`queue.status.${item.status}`);
  const safeFilename = (item.filename || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");

  // SVG icons — defined once, reused across all states
  const svgPause   = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>`;
  const svgPlay    = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><polygon points="5,3 19,12 5,21"/></svg>`;
  const svgX       = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
  const svgRestart = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 .49-4.95"/></svg>`;
  const svgBin     = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M9 6V4h6v2"/></svg>`;
  const svgFolder  = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg>`;
  const svgFile    = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V9z"/><polyline points="13 2 13 9 20 9"/></svg>`;

  const btn = (onclick, title, icon) =>
    `<button class="btn-icon" onclick="${onclick}" title="${title}">${icon}</button>`;

  let actionsHTML;
  if (isComplete) {
    actionsHTML = `<div class="dl-item-actions">
      ${btn(`openFolder('${safeFilename}')`, I18N.t('queue.open_folder'), svgFolder)}
      ${btn(`openFile('${safeFilename}')`,   I18N.t('queue.open_file'),   svgFile)}
      ${btn(`removeItem('${item.id}')`,      I18N.t('queue.remove'),      svgBin)}
    </div>`;
  } else if (isActive) {
    actionsHTML = `<div class="dl-item-actions">
      ${btn(`pauseItem('${item.id}')`,  I18N.t('queue.pause'),  svgPause)}
      ${btn(`cancelItem('${item.id}')`, I18N.t('queue.cancel'), svgX)}
    </div>`;
  } else if (isPaused) {
    actionsHTML = `<div class="dl-item-actions">
      <span class="dl-status-badge badge-paused">${badgeText}</span>
      ${btn(`resumeItem('${item.id}')`, I18N.t('queue.resume'), svgPlay)}
      ${btn(`removeItem('${item.id}')`, I18N.t('queue.remove'), svgBin)}
    </div>`;
  } else if (isError) {
    actionsHTML = `<div class="dl-item-actions">
      <span class="dl-status-badge badge-error">${badgeText}</span>
      ${btn(`restartItem('${item.id}')`, I18N.t('queue.restart'), svgRestart)}
      ${btn(`removeItem('${item.id}')`,  I18N.t('queue.remove'),  svgBin)}
    </div>`;
  } else {
    // PENDING or CANCELLED
    actionsHTML = `<div class="dl-item-actions">
      <span class="dl-status-badge badge-${item.status}">${badgeText}</span>
      ${!isCancelled
        ? btn(`cancelItem('${item.id}')`,  I18N.t('queue.cancel'),  svgX)
        : btn(`restartItem('${item.id}')`, I18N.t('queue.restart'), svgRestart)
          + btn(`removeItem('${item.id}')`, I18N.t('queue.remove'), svgBin)
      }
    </div>`;
  }

  el.innerHTML = `
    ${thumbHTML}
    <div class="dl-info">
      <div class="dl-title" title="${item.title}">${item.title}</div>
      ${progressHTML}
      ${errorHTML}
      ${noticeHTML}
    </div>
    ${actionsHTML}`;
  // "Copy link" is available in every state
  el.dataset.url = item.url;
  el.dataset.id  = item.id;
  if (['pending', 'error', 'cancelled'].includes(item.status)) {
    const edit = document.createElement('button');
    edit.className = 'btn-icon';
    edit.title = I18N.t('queue.edit');
    edit.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/></svg>`;
    edit.onclick = () => editItem(item);
    el.querySelector('.dl-item-actions').appendChild(edit);
  }
  el.querySelector('.dl-item-actions').insertAdjacentHTML('beforeend',
    btn('copyLink(this)', I18N.t('queue.copy_link'),
      `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 007.5.5l3-3a5 5 0 00-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 00-7.5-.5l-3 3a5 5 0 007 7l1.7-1.7"/></svg>`));
  return el;
}

/* ── Edit a queued item ────────────────────────────────────────────────────── */
// Re-analyzes the link, restores the item's choices in the format panel, and
// saves over the same queue entry.
async function editItem(item) {
  if (State.analyzing) return;
  qs('#url-input').value = item.url;   // before switchTab, so auto-paste stays out
  switchTab('download');
  await handleAnalyze();
  if (!State.currentResult) return;    // analysis failed: the toast already said why

  const o = item.options || {};
  State.editing = { id: item.id, audio: AudioModalState.applied, params: ModalState.applied };
  setAddButtonLabel('download.save_changes');

  [['video', 'format_video', selectVideoFormat, 'video_formats'],
   ['audio', 'format_audio', selectAudioFormat, 'audio_formats'],
  ].forEach(([type, key, select, list]) => {
    const on = !!o[key];
    qs(`#${type}-toggle`).checked = on;
    toggleSection(type, on);
    // Format ids can change between analyses: keep the default if it is gone
    if (on && State.currentResult[list]?.some(f => f.format_id === o[key])) select(o[key]);
  });
  // Items queued by 1.0.6 have a single subtitle_lang
  const subs = o.subtitles
    || (o.subtitle_lang ? [{ lang: o.subtitle_lang, auto: !!o.subtitle_auto, forced: false }] : []);
  qs('#subs-toggle').checked = !!subs.length;
  toggleSection('subs', !!subs.length);
  State.selectedSubs = subs.filter(s => qs(`#sub-list .sub-item[data-lang="${s.lang}"]`));
  refreshSingleSubs();
  selectContainer(o.merge_output_format || 'mp4');
  setDestDir(o.output_dir);
  applyEditModals(o.audio_convert || null, o.extra_params || {});
}

function applyEditModals(audio, params) {
  AudioModalState.applied = audio;
  ModalState.applied = { ...params };
  ModalState.params  = { ...params };
  _syncModalControls();
  _updateAudioConvertBadge();
  _updateYtdlpBadge();
}

function setAddButtonLabel(key) {
  const label = qs('#add-queue-btn span');
  label.dataset.i18n = key;
  label.textContent = I18N.t(key);
}

async function copyLink(button) {
  const url = button.closest('[data-url]').dataset.url;
  let ok = false;
  try { ok = await window.pywebview.api.set_clipboard(url); } catch {}
  toast(I18N.t(ok ? 'queue.link_copied' : 'queue.copy_failed'), ok ? 'success' : 'error');
}

function updateDlItem(item) {
  const el = document.getElementById(`dl-${item.id}`);
  if (!el) return;
  const fresh = buildDlItem(item);
  el.replaceWith(fresh);
}

// Lightweight progress-only update — does NOT rebuild the DOM node.
// Only mutates the bar fill, percentage, speed and ETA text, leaving
// the button elements entirely untouched so :hover state stays stable.
function updateDlProgress(item) {
  const el = document.getElementById(`dl-${item.id}`);
  if (!el) return;

  const fill  = el.querySelector('.progress-bar-fill');
  const pct   = el.querySelector('.dl-pct');
  const speed = el.querySelector('.dl-speed');
  const meta  = el.querySelector('.dl-meta');

  if (fill)  fill.style.width   = `${item.progress}%`;
  if (pct)   pct.textContent    = `${item.progress.toFixed(0)}%`;
  if (speed) speed.textContent  = item.speed || '';
  if (meta)  meta.innerHTML =
    `<span class="dl-speed">${item.speed || ''}</span>${item.eta ? ` · ETA ${item.eta}` : ''}`;
}

function renderStats(stats) {
  // Single source of truth: every stats-bearing WS event (init, added,
  // progress, status, queue_update) funnels through here, so keeping
  // State.queueStats current here means isAppBusy() always sees live counts.
  State.queueStats = stats;
  qs('#stat-total').textContent  = stats.total;
  qs('#stat-active').textContent = stats.active;
  qs('#stat-done').textContent   = stats.completed;
}

function updateQueueBadge(total) {
  const badge = qs('#queue-badge');
  badge.textContent = total;
  badge.classList.toggle('hidden', total === 0);
}

async function removeItem(id) {
  // Remove from DOM first (optimistic), then sync with server.
  document.getElementById(`dl-${id}`)?.remove();
  try { await API.removeFromQueue(id); } catch {}
}

async function cancelItem(id) {
  // Mark as CANCELLED (red, stays in list) without removing.
  try { await API.cancelItem(id); } catch {}
}

async function pauseItem(id) {
  try { await API.pauseItem(id); } catch (err) {
    console.warn('[GRABBIT] pauseItem failed:', err);
  }
}

async function resumeItem(id) {
  try { await API.resumeItem(id); } catch (err) {
    console.warn('[GRABBIT] resumeItem failed:', err);
  }
}

async function retryItem(id) {
  await restartItem(id);
}

async function restartItem(id) {
  try { await API.restartItem(id); } catch (err) {
    console.warn('[GRABBIT] restartItem failed:', err);
  }
}

async function clearCompleted() {
  try {
    const resp = await API.clearCompleted();
    // Update counters immediately from the response — don't wait for WS
    if (resp?.stats) {
      renderStats(resp.stats);
      updateQueueBadge(resp.stats.total);
    }
  } catch {}
}

async function clearAll() {
  const ok = await showDialog({
    title:       I18N.t('dialog.clear_all_title'),
    message:     I18N.t('dialog.clear_all_msg'),
    confirmText: I18N.t('dialog.clear_all_confirm'),
    cancelText:  I18N.t('dialog.cancel'),
    danger:      true,
  });
  if (ok) {
    try { await API.clearAll(); } catch {}
  }
}

// Open the downloaded file with the system's default application.
// Does nothing if filename is empty (download still in progress or path unknown).
async function openFile(path) {
  if (!path) { toast(I18N.t('errors.file_not_found'), 'error'); return; }
  try {
    if (window.pywebview?.api?.open_file) await window.pywebview.api.open_file(path);
  } catch (err) {
    console.error('[GRABBIT] openFile failed:', err);
  }
}

// Open the folder containing the downloaded file in the system file manager.
async function openFolder(path) {
  if (!path) { toast(I18N.t('errors.file_not_found'), 'error'); return; }
  try {
    if (window.pywebview?.api?.open_folder) await window.pywebview.api.open_folder(path);
  } catch (err) {
    console.error('[GRABBIT] openFolder failed:', err);
  }
}

/* ── Playlist flow ─────────────────────────────────────────────────────────── */
/* ═══════════════════════════════════════════════════════════════════════════
   PLAYLIST — Phase 6
   ═══════════════════════════════════════════════════════════════════════════ */

/* ── Format availability computation ──────────────────────────────────────── */
function computePlaylistFormats(entries) {
  const total = entries.length;
  const videoMap = {};
  const audioMap = {};

  for (const entry of entries) {
    const eid = entry._stub?.id || entry.id;

    for (const f of (entry.video_formats || [])) {
      // Language is part of the identity: some sources (e.g. m3u8/HLS from
      // dubbed content) expose multiple tracks with identical height/codec
      // that differ only by language — without it in the key, those tracks
      // collapse into a single ambiguous global option (see audio below).
      const lang = f.language || '';
      const key  = `${f.height || 0}_${f.codec || ''}_${lang}`;
      if (!videoMap[key]) {
        videoMap[key] = {
          key, label: `${f.quality_label} · ${f.codec || ''}` + (lang ? ` · [${lang}]` : ''),
          height: f.height || 0, codec: f.codec || '', ext: f.ext, language: lang,
          count: 0, total, byEntry: {},
        };
      }
      if (!videoMap[key].byEntry[eid]) {
        videoMap[key].byEntry[eid] = f.format_id;
        videoMap[key].count++;
      }
    }

    for (const f of (entry.audio_formats || [])) {
      // Same reasoning as video above: two audio tracks with the same
      // quality_label/codec but different languages (e.g. original vs. an
      // Italian dub) must NOT be merged into one global option, otherwise
      // picking it silently binds to whichever track happened to be listed
      // first per entry — ambiguous and inconsistent across the playlist.
      const bitLabel = f.quality_label || `${Math.round(f.abr || 0)}k`;
      const lang = f.language || '';
      const key  = `${bitLabel}_${f.codec || ''}_${lang}`;
      if (!audioMap[key]) {
        audioMap[key] = {
          key, label: `${bitLabel} · ${f.codec || ''}` + (lang ? ` · [${lang}]` : ''),
          bitrate: f.abr || 0, codec: f.codec || '', ext: f.ext, language: lang,
          count: 0, total, byEntry: {},
        };
      }
      if (!audioMap[key].byEntry[eid]) {
        audioMap[key].byEntry[eid] = f.format_id;
        audioMap[key].count++;
      }
    }
  }

  // Sort: universal first, then partial; within each group sort by quality desc
  const sortV = arr => arr.sort((a, b) => {
    const ua = a.count === a.total, ub = b.count === b.total;
    if (ua !== ub) return ub - ua;
    return b.height - a.height;
  });
  const sortA = arr => arr.sort((a, b) => {
    const ua = a.count === a.total, ub = b.count === b.total;
    if (ua !== ub) return ub - ua;
    return b.bitrate - a.bitrate;
  });

  State.plVideoFormatMap = videoMap;
  State.plAudioFormatMap = audioMap;

  // ── Subtitles ─────────────────────────────────────────────────────────────
  const subMap = {};
  for (const entry of entries) {
    const eid  = entry._stub?.id || entry.id;
    const subs = entry.subtitles || {};
    const addSub = (lang, auto) => {
      const key = `${auto ? 'auto' : 'manual'}_${lang}`;
      if (!subMap[key]) subMap[key] = { key, lang, auto, count: 0, total, hasEntry: {} };
      if (!subMap[key].hasEntry[eid]) { subMap[key].hasEntry[eid] = true; subMap[key].count++; }
    };
    Object.keys(subs.manual    || {}).forEach(l => addSub(l, false));
    Object.keys(subs.automatic || {}).forEach(l => addSub(l, true));
  }
  State.plSubtitleFormatMap = subMap;

  return {
    videoFormats: sortV(Object.values(videoMap)),
    audioFormats: sortA(Object.values(audioMap)),
  };
}

/* Update the badge in a single-video format section header */
function updateFormatSectionBadge(type, label) {
  const badge = qs(`#${type}-sel-badge`);
  if (!badge) return;
  badge.innerHTML = label
    ? `<span class="format-chip selected" style="pointer-events:none;font-size:11px;height:22px">${label}</span>`
    : '';
}

/* Attach accordion click to single-video format section headers */
function initFormatSectionAccordions() {
  ['video', 'audio', 'subs'].forEach(type => {
    const header = qs(`#fsh-${type}`);
    if (!header) return;
    header.style.cursor = 'pointer';
    header.addEventListener('click', e => {
      if (e.target.closest('label')) return;
      const body  = qs(`#fsb-${type}`);
      const arrow = qs(`#fsa-${type}`);
      if (!body) return;
      const isOpen = body.style.display !== 'none';
      body.style.display = isOpen ? 'none' : '';
      if (arrow) arrow.classList.toggle('open', !isOpen);
    });
  });
}

/* Helper: ISO/BCP-47 code → localised language name via Intl.DisplayNames */
function langName(code) {
  try {
    const dn = new Intl.DisplayNames([I18N.current() || 'en'], { type: 'language' });
    return dn.of(code) || code;
  } catch { return code; }
}

/* Filter subtitle items in a playlist per-entry accordion */
function filterEntrySubItems(eid, query) {
  const q = query.toLowerCase().trim();
  qsa(`#pefs-${eid} .sub-item`).forEach(item => {
    const lang = (item.dataset.lang || '').toLowerCase();
    const name = langName(item.dataset.lang || '').toLowerCase();
    item.style.display = (!q || lang.includes(q) || name.includes(q)) ? '' : 'none';
  });
}

/* Filter .sub-item elements in #sub-list (single video) */
function filterSingleVideoSubs(query) {
  const q = query.toLowerCase().trim();
  qsa('#sub-list .sub-item').forEach(item => {
    const lang = (item.dataset.lang || '').toLowerCase();
    const name = langName(item.dataset.lang || '').toLowerCase();
    item.style.display = (!q || lang.includes(q) || name.includes(q)) ? '' : 'none';
  });
}

/* Filter .format-chip elements in global playlist subtitle chip areas */
function filterPlSubtitleChips(query) {
  const q = query.toLowerCase().trim();
  qsa('#pl-manual-subs-chips .format-chip, #pl-auto-subs-chips .format-chip').forEach(chip => {
    const lang = (chip.dataset.lang || '').toLowerCase();
    const name = langName(chip.dataset.lang || '').toLowerCase();
    chip.style.display = (!q || lang.includes(q) || name.includes(q)) ? '' : 'none';
  });
}

/* ── Global chip rendering ─────────────────────────────────────────────────── */
function renderPlaylistGlobalChips() {
  const { videoFormats, audioFormats } = computePlaylistFormats(State.playlistEntries);

  _renderGlobalChipGroup(qs('#pl-video-chips'), videoFormats, selectPlVideoFormat);
  _renderGlobalChipGroup(qs('#pl-audio-chips'), audioFormats, selectPlAudioFormat);

  // Subtitle chips — split by manual / auto
  const subMap  = State.plSubtitleFormatMap;
  const manuals = Object.values(subMap).filter(f => !f.auto).sort((a,b) => b.count - a.count);
  const autos   = Object.values(subMap).filter(f =>  f.auto).sort((a,b) => b.count - a.count);

  _renderSubChipGroup(qs('#pl-manual-subs-chips'), manuals);
  _renderSubChipGroup(qs('#pl-auto-subs-chips'),   autos);

  const ms = qs('#pl-manual-subs-section');
  const as = qs('#pl-auto-subs-section');
  if (ms) ms.style.display = manuals.length ? '' : 'none';
  if (as) as.style.display = autos.length   ? '' : 'none';
}

function _renderSubChipGroup(wrap, formats) {
  if (!wrap) return;
  wrap.innerHTML = '';
  formats.forEach(fmt => {
    const chip = document.createElement('button');
    chip.className = `format-chip${fmt.count < fmt.total ? ' partial' : ''}`;
    chip.dataset.formatKey = fmt.key;
    chip.dataset.lang = fmt.lang;          // used by search filter
    const badge = fmt.count < fmt.total
      ? `<span class="chip-count">${fmt.count}/${fmt.total}</span>` : '';
    chip.innerHTML = `${langName(fmt.lang)}${badge}`;
    chip.onclick = () => selectPlSubtitle(fmt.key);
    wrap.appendChild(chip);
  });
}

function _renderGlobalChipGroup(wrap, formats, onSelect) {
  if (!wrap) return;
  wrap.innerHTML = '';
  formats.forEach(fmt => {
    const chip = document.createElement('button');
    chip.className = `format-chip${fmt.count < fmt.total ? ' partial' : ''}`;
    chip.dataset.formatKey = fmt.key;
    const badge = fmt.count < fmt.total
      ? `<span class="chip-count">${fmt.count}/${fmt.total}</span>` : '';
    chip.innerHTML = `${fmt.label}${badge}`;
    chip.onclick = () => onSelect(fmt.key);
    wrap.appendChild(chip);
  });
}

/* ── Global format selection ───────────────────────────────────────────────── */
function selectPlVideoFormat(key) {
  const fmt = State.plVideoFormatMap[key];
  if (!fmt) return;
  qsa('#pl-video-chips .format-chip').forEach(c =>
    c.classList.toggle('selected', c.dataset.formatKey === key));
  updateGlobalFormatBadge('video', fmt.label);

  for (const entry of State.playlistEntries) {
    const eid = entry._stub?.id || entry.id;
    if (!State.plEntrySelections[eid]) State.plEntrySelections[eid] = {};
    State.plEntrySelections[eid].video = fmt.byEntry[eid] || null;
    // Sync chip highlight inside open accordion
    _syncEntryVideoChips(eid, State.plEntrySelections[eid].video);
    updateEntryHeaderBadges(eid);
    updateEntryOrangeState(eid);
  }
  updateAddQueueBtn();
}

function selectPlAudioFormat(key) {
  const fmt = State.plAudioFormatMap[key];
  if (!fmt) return;
  qsa('#pl-audio-chips .format-chip').forEach(c =>
    c.classList.toggle('selected', c.dataset.formatKey === key));
  updateGlobalFormatBadge('audio', fmt.label);

  for (const entry of State.playlistEntries) {
    const eid = entry._stub?.id || entry.id;
    if (!State.plEntrySelections[eid]) State.plEntrySelections[eid] = {};
    State.plEntrySelections[eid].audio = fmt.byEntry[eid] || null;
    _syncEntryAudioChips(eid, State.plEntrySelections[eid].audio);
    updateEntryHeaderBadges(eid);
    updateEntryOrangeState(eid);
  }
  updateAddQueueBtn();
}

function selectPlSubtitle(key) {
  const fmt = State.plSubtitleFormatMap[key];
  if (!fmt) return;
  // Same key removes it; the other variant (manual/auto) of a language replaces it
  const same = State.plSubs.some(s => s.key === key);
  const others = State.plSubs.filter(s => s.lang !== fmt.lang);
  State.plSubs = same ? others : [...others, { key, lang: fmt.lang, auto: fmt.auto, forced: false }];
  applyPlSubs();
}

// Refresh the global bar and copy the global choice onto every entry that has it
function applyPlSubs() {
  qsa('#pl-manual-subs-chips .format-chip, #pl-auto-subs-chips .format-chip')
    .forEach(c => c.classList.toggle('selected', State.plSubs.some(s => s.key === c.dataset.formatKey)));
  renderChosenSubs(qs('#pl-manual-subs-section'), State.plSubs,
    lang => { State.plSubs = toggleForced(State.plSubs, lang); applyPlSubs(); },
    lang => { State.plSubs = State.plSubs.filter(s => s.lang !== lang); applyPlSubs(); });
  updateGlobalFormatBadge('subs', subsLabel(State.plSubs));

  for (const entry of State.playlistEntries) {
    const eid = entry._stub?.id || entry.id;
    const sel = State.plEntrySelections[eid] ||= {};
    sel.subs = State.plSubs
      .filter(s => State.plSubtitleFormatMap[s.key]?.hasEntry[eid])
      .map(({ lang, auto, forced }) => ({ lang, auto, forced }));
    if (sel.subs.length) sel.subsEnabled = true;
    refreshEntrySubs(eid);
  }
  updateAddQueueBtn();
}

// Redraw one entry's subtitle choice (list, chosen row, badges, orange state)
function refreshEntrySubs(eid) {
  const subs = State.plEntrySelections[eid]?.subs || [];
  const list = qs(`#pefs-${eid}`);
  markSubItems(list, subs);
  renderChosenSubs(list, subs,
    lang => { const sel = State.plEntrySelections[eid]; sel.subs = toggleForced(sel.subs, lang); refreshEntrySubs(eid); },
    lang => selectEntrySubtitle(eid, lang));
  const badge = qs(`#peb-s-${eid}`);
  if (badge) {
    badge.innerHTML = subs.length
      ? `<span class="format-chip selected" style="pointer-events:none;font-size:11px;height:22px">${subsLabel(subs)}</span>`
      : '';
  }
  updateEntryHeaderBadges(eid);
  updateEntryOrangeState(eid);
}

/* ── Orange state & queue button ───────────────────────────────────────────── */
function updateEntryOrangeState(eid) {
  const el = qs(`#pe-${eid}`);
  if (!el) return;
  const sel = State.plEntrySelections[eid] || {};
  const videoOn = State.plVideoEnabled && (sel.videoEnabled !== false);
  const audioOn = State.plAudioEnabled && (sel.audioEnabled !== false);

  // Subs: use explicit value if set; otherwise infer from availability so the
  // orange state stays consistent with the toggle (which starts OFF = undefined).
  let subsOn;
  if (sel.subsEnabled !== undefined) {
    subsOn = sel.subsEnabled === true;
  } else if (!State.plSubsEnabled) {
    subsOn = false;
  } else {
    // Accordion not yet opened: check entry data directly
    const entry = State.playlistEntries.find(e => (e._stub?.id || e.id) === eid);
    const hasSubs = !!(entry?.subtitle_data && Object.keys(entry.subtitle_data).length);
    subsOn = hasSubs;
  }

  const needsVideo = videoOn && !sel.video;
  const needsAudio = audioOn && !sel.audio;
  const needsSubs  = subsOn  && !sel.subs?.length;
  el.classList.toggle('needs-selection', needsVideo || needsAudio || needsSubs);

  const map = { v: needsVideo, a: needsAudio, s: needsSubs };
  Object.entries(map).forEach(([t, needs]) => {
    qs(`#pes-${t}-${eid}`)?.classList.toggle('needs-selection', needs);
  });
}

function countOrangeSelected() {
  return State.playlistEntries.filter(e => {
    const eid = e._stub?.id || e.id;
    if (!State.playlistSelected.has(eid)) return false;
    const sel = State.plEntrySelections[eid] || {};
    const videoOn = State.plVideoEnabled && (sel.videoEnabled !== false);
    const audioOn = State.plAudioEnabled && (sel.audioEnabled !== false);
    let subsOn;
    if (sel.subsEnabled !== undefined) {
      subsOn = sel.subsEnabled === true;
    } else if (!State.plSubsEnabled) {
      subsOn = false;
    } else {
      const hasSubs = !!(e?.subtitle_data && Object.keys(e.subtitle_data).length);
      subsOn = hasSubs;
    }
    return (videoOn && !sel.video) || (audioOn && !sel.audio) || (subsOn && !sel.subs?.length);
  }).length;
}

function updateAddQueueBtn() {
  const btn = qs('#playlist-add-all');
  if (!btn) return;
  const n = countOrangeSelected();
  if (n > 0) {
    btn.disabled = true;
    btn.textContent = I18N.t('playlist.needs_selection', { n });
  } else {
    btn.disabled = State.playlistEntries.length === 0;
    btn.textContent = I18N.t('playlist.add_selected');
  }
}

/* ── Global toggle handlers ────────────────────────────────────────────────── */
function initPlaylistFormatBar() {
  const vt = qs('#pl-video-toggle');
  const at = qs('#pl-audio-toggle');
  const st = qs('#pl-subs-toggle');

  // Accordion header click: open/close chip body (ignore toggle label clicks)
  ['video', 'audio', 'subs'].forEach(type => {
    const header = qs(`#pl-${type}-header`);
    if (!header) return;
    // Assignment (not addEventListener) so re-running this on every playlist
    // load replaces the handler instead of stacking a duplicate on the same
    // static header element — duplicates caused a click to open then
    // immediately re-close the accordion in the same tick.
    header.onclick = e => {
      if (e.target.closest('label')) return;
      const acc   = qs(`#pl-${type}-accordion`);
      const body  = qs(`#pl-${type}-chip-area`);
      const arrow = qs(`#pl-${type}-arrow`);
      if (!body || acc?.classList.contains('disabled')) return;
      const isOpen = body.style.display !== 'none';
      body.style.display = isOpen ? 'none' : '';
      if (arrow) arrow.classList.toggle('open', !isOpen);
    };
  });

  // Video toggle
  if (vt) { vt.checked = State.plVideoEnabled; vt.onchange = e => {
    State.plVideoEnabled = e.target.checked;
    const acc = qs('#pl-video-accordion');
    const body = qs('#pl-video-chip-area');
    const arrow = qs('#pl-video-arrow');
    if (!e.target.checked) {
      if (body)  body.style.display = 'none';
      if (arrow) arrow.classList.remove('open');
      acc?.classList.add('disabled');
      qsa('#pl-video-chips .format-chip').forEach(c => c.classList.remove('selected'));
      updateGlobalFormatBadge('video', null);
      State.playlistEntries.forEach(entry => {
        const eid = entry._stub?.id || entry.id;
        if (State.plEntrySelections[eid]) State.plEntrySelections[eid].video = null;
        _syncEntryVideoChips(eid, null);
        updateEntryHeaderBadges(eid);
      });
    } else {
      acc?.classList.remove('disabled');
    }
    State.playlistEntries.forEach(entry =>
      updateEntryOrangeState(entry._stub?.id || entry.id));
    updateAddQueueBtn();
  }; }

  // Audio toggle
  if (at) { at.checked = State.plAudioEnabled; at.onchange = e => {
    State.plAudioEnabled = e.target.checked;
    const acc = qs('#pl-audio-accordion');
    const body = qs('#pl-audio-chip-area');
    const arrow = qs('#pl-audio-arrow');
    if (!e.target.checked) {
      if (body)  body.style.display = 'none';
      if (arrow) arrow.classList.remove('open');
      acc?.classList.add('disabled');
      qsa('#pl-audio-chips .format-chip').forEach(c => c.classList.remove('selected'));
      updateGlobalFormatBadge('audio', null);
      State.playlistEntries.forEach(entry => {
        const eid = entry._stub?.id || entry.id;
        if (State.plEntrySelections[eid]) State.plEntrySelections[eid].audio = null;
        _syncEntryAudioChips(eid, null);
        updateEntryHeaderBadges(eid);
      });
    } else {
      acc?.classList.remove('disabled');
    }
    State.playlistEntries.forEach(entry =>
      updateEntryOrangeState(entry._stub?.id || entry.id));
    updateAddQueueBtn();
  }; }

  // Subtitles toggle
  if (st) { st.checked = State.plSubsEnabled; st.onchange = e => {
    State.plSubsEnabled = e.target.checked;
    const acc = qs('#pl-subs-accordion');
    const body = qs('#pl-subs-chip-area');
    const arrow = qs('#pl-subs-arrow');
    if (!e.target.checked) {
      if (body)  body.style.display = 'none';
      if (arrow) arrow.classList.remove('open');
      acc?.classList.add('disabled');
      qsa('#pl-manual-subs-chips .format-chip, #pl-auto-subs-chips .format-chip')
        .forEach(c => c.classList.remove('selected'));
      updateGlobalFormatBadge('subs', null);
      State.plSubs = [];
      renderChosenSubs(qs('#pl-manual-subs-section'), []);
      State.playlistEntries.forEach(entry => {
        const eid = entry._stub?.id || entry.id;
        if (State.plEntrySelections[eid]) {
          State.plEntrySelections[eid].subs = [];
          State.plEntrySelections[eid].subsEnabled = false;
        }
        refreshEntrySubs(eid);
      });
    } else {
      acc?.classList.remove('disabled');
    }
    State.playlistEntries.forEach(entry =>
      updateEntryOrangeState(entry._stub?.id || entry.id));
    updateAddQueueBtn();
  }; }
}

/* Update the selection badge in the global accordion header */
function updateGlobalFormatBadge(type, label) {
  const badge = qs(`#pl-${type}-badge`);
  if (!badge) return;
  badge.innerHTML = label
    ? `<span class="format-chip selected">${label}</span>`
    : '';
}

/* ── Playlist flow ──────────────────────────────────────────────────────────── */
async function handlePlaylistResult(playlist) {
  State.playlistInfo      = playlist;
  setDestDir(State.settings.output_dir);   // start from the global default
  State.playlistEntries   = [];
  State.playlistSelected  = new Set(playlist.entries.map(e => e.id));
  State.plEntrySelections = {};
  State.plVideoFormatMap  = {};
  State.plAudioFormatMap  = {};
  State.plSubtitleFormatMap = {};
  State.plSubs = [];
  renderChosenSubs(qs('#pl-manual-subs-section'), []);

  // Pre-load subtitle toggle from settings: if user has a default lang, enable subs
  State.plSubsEnabled = !!State.settings.default_sub_lang;

  // ── Reset global format bar DOM (chips, badges, accordions) ──────────────
  qsa('#pl-video-chips .format-chip, #pl-audio-chips .format-chip,\
       #pl-manual-subs-chips .format-chip, #pl-auto-subs-chips .format-chip')
    .forEach(c => c.classList.remove('selected'));
  ['video', 'audio', 'subs'].forEach(type => {
    const badge = qs(`#pl-${type}-badge`);
    if (badge) badge.innerHTML = '';
    const chipArea = qs(`#pl-${type}-chip-area`);
    const arrow    = qs(`#pl-${type}-arrow`);
    const acc      = qs(`#pl-${type}-accordion`);
    if (chipArea) chipArea.style.display = 'none';
    if (arrow)    arrow.classList.remove('open');
    if (acc)      acc.classList.remove('disabled');
  });
  // Restore disabled state for subs accordion if subs toggle is OFF
  if (!State.plSubsEnabled) {
    qs('#pl-subs-accordion')?.classList.add('disabled');
  }

  qs('#pl-format-bar')?.classList.add('analyzing');
  State.analyzing = true;

  const panel = qs('#playlist-analysis');
  panel.classList.add('visible');
  qs('#playlist-title-text').textContent = playlist.title || I18N.t('playlist.untitled');
  qs('#playlist-count-text').textContent = I18N.t('playlist.count', { n: playlist.count });

  initPlaylistFormatBar();
  qs('#pl-video-chips').innerHTML = '';
  qs('#pl-audio-chips').innerHTML = '';
  qs('#playlist-add-all').disabled = true;

  const itemsWrap  = qs('#playlist-items');
  itemsWrap.innerHTML = '';
  playlist.entries.forEach(entry => itemsWrap.appendChild(buildPlaylistAccordion(entry)));

  const progressLabel = qs('#playlist-progress-label');
  let done = 0;

  for (const entry of playlist.entries) {
    try {
      const full = await API.analyzePlaylistEntry(entry.url);
      State.playlistEntries.push({ ...full, _stub: entry });
      updatePlaylistEntryAnalyzed(entry.id, full);
    } catch {
      updatePlaylistEntryError(entry.id);
    }
    done++;
    progressLabel.textContent = I18N.t('playlist.analyzing', { done, total: playlist.count });
    qs('#playlist-progress-fill').style.width = `${(done / playlist.count) * 100}%`;
  }

  // Analisi completata — riabilita il bar globale
  qs('#pl-format-bar')?.classList.remove('analyzing');
  State.analyzing = false;
  renderPlaylistGlobalChips();
  progressLabel.textContent = I18N.t('playlist.done', { n: done });

  // Auto-select video/audio/subtitle from settings defaults
  _autoSelectVideoChip();
  _autoSelectAudioChip();

  // Auto-select subtitle from settings default_sub_lang if available in this playlist
  const defaultLang = State.settings.default_sub_lang;
  if (defaultLang && State.plSubsEnabled) {
    const key = State.plSubtitleFormatMap[`manual_${defaultLang}`]
      ? `manual_${defaultLang}`
      : State.plSubtitleFormatMap[`auto_${defaultLang}`]
      ? `auto_${defaultLang}` : null;
    if (key) {
      selectPlSubtitle(key);  // badge nell'header mostra la selezione — accordion resta chiuso
    }
  }

  updateAddQueueBtn();
}

/* ── Auto-select video/audio chips from settings defaults ──────────────────── */
function _autoSelectVideoChip() {
  const formats = Object.values(State.plVideoFormatMap).sort((a, b) => {
    const ua = a.count === a.total, ub = b.count === b.total;
    if (ua !== ub) return ub - ua;
    return b.height - a.height;
  });
  if (!formats.length) return;

  const quality        = State.settings.default_video_quality || 'best';
  const preferredCodec = State.settings.default_codec || '';

  let target = null;
  if (quality === 'best') {
    // Best = highest quality, prefer matching codec if set
    target = preferredCodec
      ? (formats.find(f => f.codec === preferredCodec && f.count === f.total)
         || formats.find(f => f.codec === preferredCodec))
      : formats[0];                    // first = highest universal quality
  } else {
    const maxH = parseInt(quality) || 9999;
    target = formats.find(f => f.height <= maxH && (!preferredCodec || f.codec === preferredCodec))
          || formats.find(f => f.height <= maxH)
          || formats[0];
  }
  if (target) selectPlVideoFormat(target.key);
}

function _autoSelectAudioChip() {
  const formats = Object.values(State.plAudioFormatMap).sort((a, b) => {
    const ua = a.count === a.total, ub = b.count === b.total;
    if (ua !== ub) return ub - ua;
    return b.bitrate - a.bitrate;
  });
  if (!formats.length) return;

  // Map audio ext setting to codec string used in format keys
  const extToCodec = { m4a: 'aac', mp3: 'mp3', opus: 'opus', flac: 'flac', wav: 'wav' };
  const preferredCodec = extToCodec[State.settings.default_audio_ext || ''] || '';
  const quality        = State.settings.default_audio_quality || 'best';

  let target = null;
  if (quality === 'best') {
    target = preferredCodec
      ? (formats.find(f => f.codec === preferredCodec && f.count === f.total)
         || formats.find(f => f.codec === preferredCodec))
      : formats[0];
  } else {
    const maxKbps = parseInt(quality) || 9999;
    target = formats.find(f => f.bitrate <= maxKbps && (!preferredCodec || f.codec === preferredCodec))
          || formats.find(f => f.bitrate <= maxKbps)
          || formats[0];
  }
  if (target) selectPlAudioFormat(target.key);
}

/* ── Accordion entry builder ───────────────────────────────────────────────── */
function buildPlaylistAccordion(entry) {
  const eid  = entry.id;
  const el   = document.createElement('div');
  el.className = 'playlist-entry';
  el.id = `pe-${eid}`;

  el.innerHTML = `
    <div class="pl-accordion-header" onclick="togglePlAccordion('${eid}')">
      <input type="checkbox" ${State.playlistSelected.has(eid) ? 'checked' : ''}
             onclick="event.stopPropagation()"
             onchange="togglePlaylistEntry('${eid}', this.checked)">
      <img class="playlist-entry-thumb" src="${entry.thumbnail || ''}" alt=""
           onerror="this.style.display='none'">
      <div class="playlist-entry-info">
        <div class="playlist-entry-title">${entry.title || eid}</div>
        <div class="pl-entry-sub" id="pm-${eid}">
          ${entry.duration ? fmtDuration(entry.duration) : ''}
        </div>
        <div class="pl-selected-formats" id="pf-${eid}"></div>
      </div>
      <span class="playlist-entry-status loading" id="ps-${eid}">…</span>
      <span class="pl-accordion-arrow" id="pa-${eid}">▾</span>
    </div>
    <div class="pl-accordion-body" id="pb-${eid}">
      <div class="pl-body-inner"></div>
    </div>`;

  return el;
}

function togglePlAccordion(eid) {
  const body  = qs(`#pb-${eid}`);
  const arrow = qs(`#pa-${eid}`);
  if (!body) return;
  const willOpen = !body.classList.contains('open');
  body.classList.toggle('open', willOpen);
  if (arrow) arrow.classList.toggle('open', willOpen);

  if (willOpen) {
    const entry = State.playlistEntries.find(e => (e._stub?.id || e.id) === eid);
    if (entry) renderEntryAccordionBody(eid, entry);
    else body.innerHTML = `<p class="muted small">${I18N.t('playlist.analyzing', { done: '…', total: '…' })}</p>`;
  }
}

/* ── Entry analyzed / error ────────────────────────────────────────────────── */
function updatePlaylistEntryAnalyzed(eid, full) {
  const el = qs(`#pe-${eid}`);
  if (!el) return;

  const st = qs(`#ps-${eid}`);
  if (st) { st.textContent = '✓'; st.className = 'playlist-entry-status done'; }

  if (full.title) {
    const titleEl = el.querySelector('.playlist-entry-title');
    if (titleEl) titleEl.textContent = full.title;
  }
  if (full.thumbnail) {
    const img = el.querySelector('.playlist-entry-thumb');
    if (img) {
      img.style.display = '';   // undo onerror display:none
      img.src = full.thumbnail;
    }
  }

  // Sub-meta: duration · extractor · uploader
  const sub = qs(`#pm-${eid}`);
  if (sub) {
    const parts = [];
    if (full.duration)  parts.push(fmtDuration(full.duration));
    if (full.extractor) parts.push(full.extractor);
    if (full.uploader)  parts.push(full.uploader);
    sub.textContent = parts.join(' · ');
  }

  // Selected-format badges: start empty — updated when user picks a format
  updateEntryHeaderBadges(eid);
  updateEntryOrangeState(eid);
}

function updatePlaylistEntryError(eid) {
  const el = qs(`#pe-${eid}`);
  if (!el) return;
  const st = qs(`#ps-${eid}`);
  if (st) { st.textContent = '✕'; st.className = 'playlist-entry-status error'; }
  const badges = qs(`#pf-${eid}`);
  if (badges) badges.innerHTML = `<span class="pl-format-badge unavailable">${I18N.t('playlist.unavailable')}</span>`;
  const cb = el.querySelector('input[type=checkbox]');
  if (cb) { cb.checked = false; cb.disabled = true; }
  State.playlistSelected.delete(eid);
}

/* ── Entry accordion body: format selection only (no header duplication) ───── */
function renderEntryAccordionBody(eid, entry) {
  const outer = qs(`#pb-${eid}`);
  if (!outer) return;
  const body = outer.querySelector('.pl-body-inner');
  if (!body) return;
  const sel = State.plEntrySelections[eid] || {};
  State.plEntrySelections[eid] = sel;  // ensure ref is stored

  // On first open: initialize subsEnabled from availability so toggle and orange
  // state stay consistent. ON only if global subs are ON AND entry has subs.
  if (sel.subsEnabled === undefined) {
    const hasSubs = !!(entry?.subtitle_data && Object.keys(entry.subtitle_data).length);
    sel.subsEnabled = State.plSubsEnabled && hasSubs;
  }

  body.innerHTML = `
    <div class="result-formats">

      <!-- Video -->
      <div class="format-section${State.plVideoEnabled ? '' : ' disabled'}" id="pes-v-${eid}">
        <div class="format-section-header" id="pefsh-v-${eid}">
          <label class="toggle toggle-sm" onclick="event.stopPropagation()">
            <input type="checkbox" ${State.plVideoEnabled ? 'checked' : ''}
                   onchange="togglePlEntryStream('${eid}','video',this.checked)">
            <span class="toggle-slider"></span>
          </label>
          <span class="format-section-title">${I18N.t('formats.video')}</span>
          <span class="format-section-meta" id="pec-v-${eid}"></span>
          <span class="pl-global-badge" id="peb-v-${eid}"></span>
          <span class="pl-accordion-arrow open" id="pea-v-${eid}">▾</span>
        </div>
        <div id="pef-v-${eid}">
          <div id="peff-v-${eid}"></div>
          <div class="format-size-hint" id="peh-v-${eid}"></div>
        </div>
      </div>

      <!-- Audio -->
      <div class="format-section${State.plAudioEnabled ? '' : ' disabled'}" id="pes-a-${eid}">
        <div class="format-section-header" id="pefsh-a-${eid}">
          <label class="toggle toggle-sm" onclick="event.stopPropagation()">
            <input type="checkbox" ${State.plAudioEnabled ? 'checked' : ''}
                   onchange="togglePlEntryStream('${eid}','audio',this.checked)">
            <span class="toggle-slider"></span>
          </label>
          <span class="format-section-title">${I18N.t('formats.audio')}</span>
          <span class="format-section-meta" id="pec-a-${eid}"></span>
          <span class="pl-global-badge" id="peb-a-${eid}"></span>
          <span class="pl-accordion-arrow open" id="pea-a-${eid}">▾</span>
        </div>
        <div id="pef-a-${eid}">
          <div id="peff-a-${eid}"></div>
          <div class="format-size-hint" id="peh-a-${eid}"></div>
        </div>
      </div>

      <!-- Subtitles -->
      <div class="format-section" id="pes-s-${eid}">
        <div class="format-section-header" id="pefsh-s-${eid}">
          <label class="toggle toggle-sm" onclick="event.stopPropagation()">
            <input type="checkbox" ${sel.subsEnabled ? 'checked' : ''}
                   onchange="togglePlEntryStream('${eid}','subs',this.checked)">
            <span class="toggle-slider"></span>
          </label>
          <span class="format-section-title">${I18N.t('formats.subtitles')}</span>
          <span class="pl-global-badge" id="peb-s-${eid}"></span>
          <span class="pl-accordion-arrow open" id="pea-s-${eid}">▾</span>
        </div>
        <div id="pef-s-${eid}">
          <div class="search-wrap" style="margin-bottom:6px">
            <input type="text" class="sub-search"
                   placeholder="${I18N.t('subtitles.search_placeholder') || 'Search language…'}"
                   oninput="filterEntrySubItems('${eid}', this.value)" autocomplete="off">
            <button class="search-clear" type="button" tabindex="-1" aria-label="Clear">
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="1" y1="1" x2="9" y2="9"/><line x1="9" y1="1" x2="1" y2="9"/></svg>
            </button>
          </div>
          <div class="sub-list" id="pefs-${eid}"></div>
        </div>
      </div>

    </div>`;

  // Attach accordion clicks for this entry's sections
  ['v','a','s'].forEach(t => {
    const header = qs(`#pefsh-${t}-${eid}`);
    if (!header) return;
    header.style.cursor = 'pointer';
    header.addEventListener('click', e => {
      if (e.target.closest('label')) return;
      const body2 = qs(`#pef-${t}-${eid}`);
      const arrow = qs(`#pea-${t}-${eid}`);
      if (!body2) return;
      const isOpen = body2.style.display !== 'none';
      body2.style.display = isOpen ? 'none' : '';
      if (arrow) arrow.classList.toggle('open', !isOpen);
    });
  });

  renderEntryFormatChips('video', eid, entry.video_formats || [], sel.video);
  renderEntryFormatChips('audio', eid, entry.audio_formats || [], sel.audio);
  renderEntrySubList(eid, entry.subtitles || {}, sel.subs);
  refreshEntrySubs(eid);
  _restoreEntryHint('v', eid, entry.video_formats, sel.video);
  _restoreEntryHint('a', eid, entry.audio_formats, sel.audio);
}


function _restoreEntryHint(prefix, eid, formats, selectedId) {
  if (!selectedId || !formats) return;
  const fmt  = formats.find(f => f.format_id === selectedId);
  const hint = qs(`#peh-${prefix}-${eid}`);
  if (hint && fmt?.filesize_human) hint.textContent = `~${fmt.filesize_human}`;
}

/* Update the selected-format badges in the accordion header */
function updateEntryHeaderBadges(eid) {
  const el = qs(`#pf-${eid}`);
  if (!el) return;
  const sel   = State.plEntrySelections[eid] || {};
  const entry = State.playlistEntries.find(e => (e._stub?.id || e.id) === eid);
  if (!entry) { el.innerHTML = ''; return; }

  const videoOn = State.plVideoEnabled && (sel.videoEnabled !== false);
  const audioOn = State.plAudioEnabled && (sel.audioEnabled !== false);
  const subsOn  = State.plSubsEnabled  && (sel.subsEnabled  !== false);

  const parts = [];
  if (videoOn && sel.video) {
    const fmt = entry.video_formats?.find(f => f.format_id === sel.video);
    if (fmt) parts.push(`<span class="pl-format-badge">▶ ${[fmt.quality_label, fmt.codec].filter(Boolean).join(' · ')}</span>`);
  }
  if (audioOn && sel.audio) {
    const fmt = entry.audio_formats?.find(f => f.format_id === sel.audio);
    if (fmt) parts.push(`<span class="pl-format-badge">♪ ${[fmt.quality_label, fmt.codec].filter(Boolean).join(' · ')}</span>`);
  }
  if (subsOn && sel.subs?.length) {
    parts.push(`<span class="pl-format-badge">SUB ${sel.subs.map(s => langName(s.lang)).join(', ')}</span>`);
  }
  el.innerHTML = parts.join('');
}

/* ── Entry subtitle list ───────────────────────────────────────────────────── */
function renderEntrySubList(eid, subs, selectedSub) {
  const wrap = qs(`#pefs-${eid}`);
  if (!wrap) return;
  wrap.innerHTML = '';

  const all = [];
  Object.entries(subs.manual    || {}).forEach(([lang]) => all.push({ lang, auto: false }));
  Object.entries(subs.automatic || {}).forEach(([lang]) => {
    if (!subs.manual?.[lang]) all.push({ lang, auto: true });
  });

  if (!all.length) {
    wrap.innerHTML = `<span class="muted small">${I18N.t('subtitles.none')}</span>`;
    return;
  }

  const none = document.createElement('div');
  none.className = `sub-item${!selectedSub?.length ? ' selected' : ''}`;
  none.dataset.lang = '__none__';
  none.innerHTML = `<span class="sub-item-lang">${I18N.t('subtitles.none_option')}</span>`;
  none.onclick = () => selectEntrySubtitle(eid, null, false);
  wrap.appendChild(none);

  all.forEach(({ lang, auto }) => {
    const el = document.createElement('div');
    const active = !!selectedSub?.some(s => s.lang === lang);
    el.className = `sub-item${active ? ' selected' : ''}`;
    el.dataset.lang = lang;               // ← mancava: necessario per il filtro ricerca
    el.dataset.auto = String(auto);
    el.innerHTML = `
      <span class="sub-item-lang">${langName(lang)}</span>
      <span class="sub-item-type ${auto ? 'auto' : 'manual'}">
        ${auto ? I18N.t('subtitles.auto') : I18N.t('subtitles.manual')}
      </span>`;
    el.onclick = () => selectEntrySubtitle(eid, lang, auto);
    wrap.appendChild(el);
  });
}

function selectEntrySubtitle(eid, lang, auto) {
  const sel = State.plEntrySelections[eid] ||= {};
  sel.subs = toggleSub(sel.subs || [], lang, auto);
  refreshEntrySubs(eid);
  updateAddQueueBtn();
}

function renderEntryFormatChips(type, eid, formats, selectedId) {
  const prefix = type === 'video' ? 'v' : 'a';
  // Chips go inside peff- (inner wrapper), not pef- (accordion body)
  const wrap    = qs(`#peff-${prefix}-${eid}`);
  const countEl = qs(`#pec-${prefix}-${eid}`);
  if (!wrap) return;
  wrap.innerHTML = '';

  if (!formats.length) {
    wrap.innerHTML = `<span class="muted small">${I18N.t('formats.none')}</span>`;
    return;
  }
  if (countEl) countEl.textContent = `${formats.length}`;

  if (type === 'video') {
    // Group by quality family
    const GROUPS = [
      { label: '4K',  test: h => h >= 2160 },
      { label: 'FHD', test: h => h >= 1080 && h < 2160 },
      { label: 'HD',  test: h => h >= 720  && h < 1080 },
      { label: 'SD',  test: h => h > 0     && h < 720  },
      { label: '',    test: () => true },
    ];
    let lastG = null, chipArea = null;
    formats.forEach(f => {
      const g = GROUPS.find(gr => gr.test(f.height || 0));
      if (g !== lastG) {
        const gDiv = document.createElement('div');
        gDiv.className = 'format-group';
        const lbl = document.createElement('span');
        lbl.className = 'format-group-label';
        lbl.textContent = g.label;
        chipArea = document.createElement('div');
        chipArea.className = 'format-group-chips';
        gDiv.appendChild(lbl); gDiv.appendChild(chipArea);
        wrap.appendChild(gDiv);
        lastG = g;
      }
      chipArea.appendChild(_makeEntryChip(eid, type, f, selectedId));
    });
  } else {
    formats.forEach(f => wrap.appendChild(_makeEntryChip(eid, type, f, selectedId)));
  }
}

function _makeEntryChip(eid, type, f, selectedId) {
  const chip = document.createElement('button');
  chip.className = `format-chip${f.format_id === selectedId ? ' selected' : ''}`;
  chip.dataset.formatId = f.format_id;
  const parts = [f.quality_label];
  if (f.codec)    parts.push(f.codec);
  if (f.ext)      parts.push(f.ext);
  if (f.language) parts.push(`[${f.language}]`);
  chip.textContent = parts.join(' · ');
  if (f.filesize_human) chip.title = `~${f.filesize_human}`;
  chip.onclick = () => selectEntryFormat(eid, type, f.format_id, f.filesize_human);
  return chip;
}

function selectEntryFormat(eid, type, formatId, filesizeHuman) {
  if (!State.plEntrySelections[eid]) State.plEntrySelections[eid] = {};
  State.plEntrySelections[eid][type === 'video' ? 'video' : 'audio'] = formatId;

  const prefix = type === 'video' ? 'v' : 'a';
  qsa(`#peff-${prefix}-${eid} .format-chip`).forEach(c =>
    c.classList.toggle('selected', c.dataset.formatId === formatId));

  const hint = qs(`#peh-${prefix}-${eid}`);
  if (hint) hint.textContent = filesizeHuman ? `~${filesizeHuman}` : '';

  // Badge in accordion header
  const entry = State.playlistEntries.find(e => (e._stub?.id || e.id) === eid);
  const fmt   = (type === 'video' ? entry?.video_formats : entry?.audio_formats)
                  ?.find(f => f.format_id === formatId);
  const badge = qs(`#peb-${prefix}-${eid}`);
  if (badge) {
    badge.innerHTML = fmt
      ? `<span class="format-chip selected" style="pointer-events:none;font-size:11px;height:22px">${[fmt.quality_label, fmt.codec].filter(Boolean).join(' · ')}</span>`
      : '';
  }

  updateEntryHeaderBadges(eid);
  updateEntryOrangeState(eid);
  updateAddQueueBtn();
}

function _syncEntryVideoChips(eid, formatId) {
  if (!qs(`#pb-${eid}`)?.classList.contains('open')) return;
  qsa(`#peff-v-${eid} .format-chip`).forEach(c =>
    c.classList.toggle('selected', c.dataset.formatId === formatId));
}
function _syncEntryAudioChips(eid, formatId) {
  if (!qs(`#pb-${eid}`)?.classList.contains('open')) return;
  qsa(`#peff-a-${eid} .format-chip`).forEach(c =>
    c.classList.toggle('selected', c.dataset.formatId === formatId));
}

function togglePlEntryStream(eid, type, enabled) {
  if (!State.plEntrySelections[eid]) State.plEntrySelections[eid] = {};

  if (type === 'video') {
    State.plEntrySelections[eid].videoEnabled = enabled;
    qs(`#pes-v-${eid}`)?.classList.toggle('disabled', !enabled);
  } else if (type === 'audio') {
    State.plEntrySelections[eid].audioEnabled = enabled;
    qs(`#pes-a-${eid}`)?.classList.toggle('disabled', !enabled);
  } else if (type === 'subs') {
    State.plEntrySelections[eid].subsEnabled = enabled;
    qs(`#pes-s-${eid}`)?.classList.toggle('disabled', !enabled);
  }

  updateEntryHeaderBadges(eid);
  updateEntryOrangeState(eid);
  updateAddQueueBtn();
}

/* ── Playlist selection helpers ────────────────────────────────────────────── */
function togglePlaylistEntry(id, checked) {
  if (checked) State.playlistSelected.add(id);
  else         State.playlistSelected.delete(id);
  updateAddQueueBtn();
}

function selectAllPlaylist(val) {
  State.playlistInfo?.entries.forEach(e => {
    const cb = qs(`#pe-${e.id} input[type=checkbox]`);
    if (cb && !cb.disabled) {
      if (val) State.playlistSelected.add(e.id);
      else     State.playlistSelected.delete(e.id);
      cb.checked = val;
    }
  });
  updateAddQueueBtn();
}

/* ── Add selected to queue ─────────────────────────────────────────────────── */
async function addPlaylistToQueue() {
  const selected = State.playlistEntries.filter(e =>
    State.playlistSelected.has(e._stub?.id || e.id));

  if (!selected.length) { toast(I18N.t('playlist.none_selected'), 'info'); return; }
  if (countOrangeSelected() > 0) {
    toast(I18N.t('playlist.needs_selection', { n: countOrangeSelected() }), 'error');
    return;
  }

  for (const entry of selected) {
    const eid  = entry._stub?.id || entry.id;
    const sel  = State.plEntrySelections[eid] || {};
    const opts = {
      thumbnail:           entry.thumbnail,
      output_dir:          State.destDir || State.settings.output_dir,
      merge_output_format: State.outputContainer || 'mp4',
    };
    if (State.plVideoEnabled && sel.video) opts.format_video = sel.video;
    if (State.plAudioEnabled && sel.audio) opts.format_audio = sel.audio;
    if (sel.subsEnabled && sel.subs?.length) {
      opts.subtitles     = sel.subs;
      opts.embed_subs    = State.settings.embed_subs;
    }
    // Advanced modal params — same for all videos in the playlist
    if (ModalState.activeCount > 0) opts.extra_params = ModalState.applied;
    // Audio conversion — same for all videos in the playlist (see comment in
    // addCurrentToQueue for why this is always sent explicitly)
    opts.audio_convert = AudioModalState.applied;
    try { await API.addToQueue(entry.webpage_url, entry.title, opts); } catch {}
  }

  toast(I18N.t('playlist.added', { n: selected.length }), 'success');
  resetResult();
  qs('#url-input').value = '';
  switchTab('queue');
}

/* ── Settings ──────────────────────────────────────────────────────────────── */
async function loadSettings() {
  try {
    State.settings = await API.getSettings();
    applyTheme(State.settings.theme || 'light');
    await I18N.setLocale(State.settings.language || 'en');
    renderSettings();
  } catch {}
}

/* ── Settings chip helpers ─────────────────────────────────────────────────── */
function setChipSel(rowId, val, attr = 'data-val') {
  qsa(`#${rowId} .format-chip`).forEach(c =>
    c.classList.toggle('selected', c.getAttribute(attr) === val));
}
function getChipSel(rowId, attr = 'data-val') {
  return qs(`#${rowId} .format-chip.selected`)?.getAttribute(attr) ?? null;
}

/* Language datalist for subtitle preference */
const COMMON_LANGS = [
  ['af','Afrikaans'],['ar','Arabic / العربية'],['bg','Bulgarian'],
  ['zh-Hans','Chinese (Simplified)'],['zh-Hant','Chinese (Traditional)'],
  ['cs','Czech'],['da','Danish'],['nl','Dutch'],['en','English'],
  ['fi','Finnish'],['fr','French / Français'],['de','German / Deutsch'],
  ['el','Greek'],['he','Hebrew'],['hi','Hindi'],['hu','Hungarian'],
  ['id','Indonesian'],['it','Italian / Italiano'],['ja','Japanese / 日本語'],
  ['ko','Korean / 한국어'],['no','Norwegian'],['pl','Polish'],
  ['pt','Portuguese'],['pt-BR','Portuguese (Brazil)'],['ro','Romanian'],
  ['ru','Russian / Русский'],['sr','Serbian'],['sk','Slovak'],
  ['es','Spanish / Español'],['sv','Swedish'],['th','Thai'],
  ['tr','Turkish'],['uk','Ukrainian'],['vi','Vietnamese'],
];

/* ── Language picker component ────────────────────────────────────────────── */
function toggleLangPicker(pickerId) {
  const dropdown = qs(`#${pickerId}-dropdown`);
  if (!dropdown) return;
  const willOpen = !dropdown.classList.contains('open');
  // Close all pickers first
  qsa('.lang-picker-dropdown.open').forEach(d => d.classList.remove('open'));
  if (willOpen) {
    dropdown.classList.add('open');
    const search = dropdown.querySelector('.lang-picker-search');
    if (search) { search.value = ''; filterLangPicker(pickerId, ''); search.focus(); }
  }
}

function filterLangPicker(pickerId, query) {
  const q = query.toLowerCase().trim();
  qsa(`#${pickerId}-list .lang-picker-item`).forEach(item => {
    const text  = item.textContent.toLowerCase();
    const code  = (item.dataset.code || '').toLowerCase();
    item.classList.toggle('hidden', !!(q && !text.includes(q) && !code.includes(q)));
  });
}

function selectLangPickerItem(pickerId, inputId, code, label) {
  const noneLabel = I18N.t('settings.sub_lang_none');
  const display = qs(`#${pickerId}-display`);
  if (display) display.textContent = code ? label : noneLabel;
  const hidden = qs(`#${inputId}`);
  if (hidden) hidden.value = code;
  qsa(`#${pickerId}-list .lang-picker-item`).forEach(item =>
    item.classList.toggle('selected', item.dataset.code === code));
  qs(`#${pickerId}-dropdown`)?.classList.remove('open');
}

function buildLangPicker(pickerId, inputId, currentValue) {
  const list = qs(`#${pickerId}-list`);
  if (!list) return;

  const sorted = [...COMMON_LANGS].sort((a, b) =>
    langName(a[0]).localeCompare(langName(b[0])));

  const noneLabel = I18N.t('settings.sub_lang_none');
  const none = document.createElement('div');
  none.className = `lang-picker-item${!currentValue ? ' selected' : ''}`;
  none.dataset.code = '';
  none.textContent = noneLabel;
  none.onclick = () => selectLangPickerItem(pickerId, inputId, '', noneLabel);
  list.innerHTML = '';
  list.appendChild(none);

  sorted.forEach(([code]) => {
    const name  = langName(code);
    const label = `${name} (${code})`;
    const item  = document.createElement('div');
    item.className = `lang-picker-item${currentValue === code ? ' selected' : ''}`;
    item.dataset.code = code;
    item.textContent  = label;
    item.onclick = () => selectLangPickerItem(pickerId, inputId, code, label);
    list.appendChild(item);
  });

  // Set button display text
  const display = qs(`#${pickerId}-display`);
  if (display) {
    display.textContent = currentValue
      ? `${langName(currentValue)} (${currentValue})`
      : noneLabel;
  }
  // Sync hidden input
  const hidden = qs(`#${inputId}`);
  if (hidden) hidden.value = currentValue || '';
}

function renderSettings() {
  const s = State.settings;
  const set    = (id, val) => { const el = qs(`#${id}`); if (el) el.value = val ?? ''; };
  const setChk = (id, val) => { const el = qs(`#${id}`); if (el) el.checked = !!val; };

  set('s-lang',         s.language);
  set('s-output-dir',   s.output_dir);
  set('s-filename-tpl', s.filename_template);
  set('s-video-q',      s.default_video_quality);
  set('s-video-codec',  s.default_codec ?? '');
  set('s-audio-q',      s.default_audio_quality);
  set('s-audio-ext',    s.default_audio_ext);
  // Language pickers: build list then set current value
  buildLangPicker('lp-sub',   's-sub-lang',   s.default_sub_lang);
  buildLangPicker('lp-audio', 's-audio-lang', s.default_audio_lang);
  set('s-max-dl',       s.max_concurrent);
  set('s-rate-limit',   s.rate_limit);
  set('s-cookies',      s.cookies_file);
  set('s-proxy',        s.proxy);
  set('s-ffmpeg-path',  s.ffmpeg_path);
  setChk('s-sub-auto',   s.default_sub_auto);
  setChk('s-embed-subs', s.embed_subs);
  setChk('s-auto-start', s.auto_start_downloads !== false);
  setChk('s-notify-complete', s.notify_on_complete !== false);
  setChk('s-audio-convert-enabled', s.audio_convert_enabled);
  set('s-audio-convert-format',  s.audio_convert_format || 'mp3');
  set('s-audio-convert-bitrate', s.audio_convert_bitrate || 192);
  qs('#s-audio-convert-fields')?.classList.toggle('disabled-fields', !s.audio_convert_enabled);

  // Chip selectors
  setChipSel('theme-chip-row',      s.theme,                 'data-theme');
  setChipSel('output-format-chips', s.default_output_format, 'data-val');
  setChipSel('sub-format-chips',    s.subtitle_format,       'data-val');

  // Seed the Audio-conversion modal's effective state from the global default
  // (a per-item override made via the modal takes precedence until settings
  // are re-rendered, e.g. after Save or Reset).
  AudioModalState.applied = s.audio_convert_enabled
    ? { format: s.audio_convert_format || 'mp3', bitrate: s.audio_convert_bitrate || 192 }
    : null;
  _updateAudioConvertBadge();

  populateSubLangDatalist();
}

async function saveSettingsFromForm() {
  const val = id => qs(`#${id}`)?.value ?? '';
  const chk = id => qs(`#${id}`)?.checked ?? false;

  const patch = {
    language:              val('s-lang'),
    output_dir:            val('s-output-dir'),
    filename_template:     val('s-filename-tpl'),
    default_video_quality: val('s-video-q'),
    default_codec:         val('s-video-codec'),
    default_output_format: getChipSel('output-format-chips') ?? 'mp4',
    default_audio_quality: val('s-audio-q'),
    default_audio_ext:     val('s-audio-ext'),
    default_audio_lang:    val('s-audio-lang'),   // hidden input from lang-picker
    default_sub_lang:      val('s-sub-lang'),      // hidden input from lang-picker
    default_sub_auto:      chk('s-sub-auto'),
    embed_subs:            chk('s-embed-subs'),
    subtitle_format:       getChipSel('sub-format-chips') ?? 'srt',
    theme:                 getChipSel('theme-chip-row', 'data-theme') ?? 'light',
    max_concurrent:         parseInt(val('s-max-dl')) || 2,
    auto_start_downloads:   chk('s-auto-start'),
    notify_on_complete:     chk('s-notify-complete'),
    audio_convert_enabled:  chk('s-audio-convert-enabled'),
    audio_convert_format:   val('s-audio-convert-format'),
    audio_convert_bitrate:  parseInt(val('s-audio-convert-bitrate')) || 192,
    rate_limit:            val('s-rate-limit'),
    cookies_file:          val('s-cookies'),
    proxy:                 val('s-proxy'),
    ffmpeg_path:           val('s-ffmpeg-path').trim(),
  };

  try {
    State.settings = await API.saveSettings(patch);
    await I18N.setLocale(State.settings.language);
    refreshFfmpegStatus();          // path may have changed — re-check
    // Re-seed the Audio-conversion modal's effective default from the saved
    // settings (mirrors the seeding in renderSettings()).
    AudioModalState.applied = State.settings.audio_convert_enabled
      ? { format: State.settings.audio_convert_format || 'mp3',
          bitrate: State.settings.audio_convert_bitrate || 192 }
      : null;
    _updateAudioConvertBadge();
    toast(I18N.t('settings.saved'), 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* ── WebSocket events ──────────────────────────────────────────────────────── */
function initWebSocket() {
  // Update the connection indicator icon in the header
  API.WS.on('connected', () => {
    qs('#ws-icon').className = 'ws-icon connected';
    qs('#ws-indicator').title = I18N.t('ws.connected');
  });

  API.WS.on('disconnected', () => {
    qs('#ws-icon').className = 'ws-icon reconnecting';
    qs('#ws-indicator').title = I18N.t('ws.reconnecting');
  });

  API.WS.on('init', ({ items, stats }) => {
    renderQueue(items, stats);
  });

  API.WS.on('added', ({ item, stats }) => {
    const list = qs('#dl-list');
    if (list.querySelector('.empty-state')) list.innerHTML = '';
    list.appendChild(buildDlItem(item));
    renderStats(stats);
    updateQueueBadge(stats.total);
  });

  API.WS.on('progress', ({ item, stats }) => {
    // Lightweight update: only touch the progress bar and meta text.
    // Calling updateDlItem (full DOM rebuild) on every progress tick resets
    // :hover state and causes the buttons to visibly "vibrate".
    updateDlProgress(item);
    renderStats(stats);
  });

  API.WS.on('status', ({ item, stats }) => {
    updateDlItem(item);
    renderStats(stats);
    if (item.status === 'completed') {
      toast(I18N.t('queue.done', { title: item.title }), 'success');
      notifyIfBackground(I18N.t('queue.done', { title: item.title }));
    }
    if (item.status === 'error') {
      const friendly = parseYtdlpError(item.error);
      toast(`${item.title}: ${friendly}`, 'error');
      notifyIfBackground(I18N.t('queue.error', { title: item.title }));
    }
  });

  // Fired after bulk operations (clear all / clear completed)
  API.WS.on('queue_update', ({ items, stats }) => {
    renderQueue(items, stats);
  });
}

/* ══════════════════════════════════════════════════════════════════════════
   yt-dlp Advanced Parameters Modal — Phase 8
   ══════════════════════════════════════════════════════════════════════════ */

const PARAM_GROUPS = [
  { id: 'network', label: '🌐 Rete', params: [
    { id: 'ratelimit',          type: 'text',   label: 'Rate limit',           ph: '1M · 500K · 100K', hint: 'Velocità massima download (es: 1M, 500K)' },
    { id: 'retries',            type: 'number', label: 'Tentativi',            ph: '10', min: 1, max: 100 },
    { id: 'socket_timeout',     type: 'number', label: 'Timeout socket (sec)', ph: '30' },
    { id: 'sleep_interval',     type: 'number', label: 'Sleep richieste (sec)',ph: '0', min: 0 },
    { id: 'proxy',              type: 'text',   label: 'Proxy',                ph: 'socks5://127.0.0.1:1080' },
    { id: 'geo_bypass',         type: 'check',  label: 'Geo-bypass' },
    { id: 'geo_bypass_country', type: 'text',   label: 'Paese geo-bypass (ISO 2)', ph: 'IT', maxlen: 2, dep: 'geo_bypass' },
  ]},
  { id: 'metadata', label: '📦 File & Metadati', params: [
    { id: 'writethumbnail',   type: 'check', label: 'Scrivi miniatura (file .jpg separato)' },
    { id: 'embedthumbnail',   type: 'check', label: 'Incorpora miniatura nel file', dep: 'writethumbnail' },
    { id: 'writedescription', type: 'check', label: 'Scrivi descrizione (.description)' },
    { id: 'writeinfojson',    type: 'check', label: 'Scrivi info JSON (.info.json)' },
    { id: 'addmetadata',      type: 'check', label: 'Aggiungi metadati ID3 / MP4' },
    { id: 'embedchapters',    type: 'check', label: 'Incorpora capitoli nel file' },
  ]},
  { id: 'sponsorblock', label: '🛡️ SponsorBlock', params: [
    { id: 'sponsorblock_remove', type: 'chips', label: 'Rimuovi segmenti', opts: [
      { v: 'sponsor',        l: 'Sponsor'     },
      { v: 'intro',          l: 'Intro'       },
      { v: 'outro',          l: 'Outro'       },
      { v: 'selfpromo',      l: 'Auto-promo'  },
      { v: 'interaction',    l: 'Interazione' },
      { v: 'preview',        l: 'Preview'     },
      { v: 'music_offtopic', l: 'Off-topic'   },
      { v: 'filler',         l: 'Filler'      },
    ]},
  ]},
  { id: 'behavior', label: '⚙️ Comportamento', params: [
    { id: 'no_overwrites',       type: 'check', label: 'Non sovrascrivere file esistenti' },
    { id: 'prefer_free_formats', type: 'check', label: 'Preferisci formati liberi (webm/opus)' },
    { id: 'keepvideo',           type: 'check', label: 'Mantieni video dopo post-processing' },
  ]},
  { id: 'extra', label: '🔧 Extra', params: [
    { id: 'user_agent', type: 'text', label: 'User-Agent', ph: 'Mozilla/5.0…' },
    { id: 'referer',    type: 'text', label: 'Referer',    ph: 'https://...'  },
  ]},
];

const YTDLP_REF = [
  { f: '--concurrent-fragments N',    d: 'Scarica N frammenti DASH/HLS in parallelo' },
  { f: '--playlist-items SPEC',        d: 'Voci playlist da scaricare (es: 1,3,5-8)' },
  { f: '--match-filter FILTER',        d: 'Filtra video per campo (es: duration < 600)' },
  { f: '--max-downloads N',            d: 'Numero massimo download per sessione' },
  { f: '--max-filesize SIZE',          d: 'Dimensione massima file (es: 100M, 1G)' },
  { f: '--min-filesize SIZE',          d: 'Dimensione minima file (es: 10M)' },
  { f: '--date YYYYMMDD',              d: 'Solo video caricati in questa data' },
  { f: '--datebefore DATE',            d: 'Solo video caricati prima di questa data' },
  { f: '--dateafter DATE',             d: 'Solo video caricati dopo questa data' },
  { f: '--break-on-existing',          d: 'Interrompi playlist se trova file già esistente' },
  { f: '--no-check-certificates',      d: 'Ignora errori certificato SSL' },
  { f: '--cookies-from-browser NAME',  d: 'Leggi cookie da browser (chrome, firefox…)' },
  { f: '--download-archive FILE',      d: 'File archivio per saltare video già scaricati' },
  { f: '--extract-flat',               d: 'Solo metadati playlist, non scaricare video' },
  { f: '--split-chapters',             d: 'Dividi video in file separati per capitolo' },
  { f: '--remove-chapters REGEX',      d: 'Rimuovi capitoli che matchano la regex' },
  { f: '--force-keyframes-at-cuts',    d: 'Keyframe precisi ai punti di taglio capitoli' },
  { f: '--convert-thumbnails FORMAT',  d: 'Converti miniatura (jpg / png / webp)' },
  { f: '--ffmpeg-location PATH',       d: 'Percorso personalizzato eseguibile FFmpeg' },
  { f: '--exec CMD',                   d: 'Esegui comando dopo download ({} = percorso file)' },
  { f: '--windows-filenames',          d: 'Forza nomi file compatibili Windows' },
  { f: '--restrict-filenames',         d: 'Usa solo caratteri ASCII nel nome file' },
  { f: '--trim-filenames N',           d: 'Tronca il nome file a N caratteri' },
  { f: '--fragment-retries N',         d: 'Tentativi per singolo frammento HLS/DASH' },
  { f: '--skip-unavailable-fragments', d: 'Salta frammenti non disponibili' },
  { f: '--fixup POLICY',               d: 'Fix metadati: never/warn/detect_or_warn/fix' },
  { f: '--add-headers FIELD:VALUE',    d: 'Aggiungi header HTTP personalizzati' },
  { f: '--sponsorblock-mark CATS',     d: 'Marca categorie SponsorBlock come capitoli' },
  { f: '--format-sort FIELDS',         d: 'Preferenza formati (es: res,ext:mp4:m4a,+size)' },
  { f: '--check-formats',              d: 'Verifica disponibilità formato prima download' },
  { f: '--source-address IP',          d: 'Indirizzo IP locale per le connessioni' },
  { f: '--force-ipv4',                 d: 'Forza connessioni IPv4' },
  { f: '--force-ipv6',                 d: 'Forza connessioni IPv6' },
  { f: '--hls-use-mpegts',             d: 'Usa MPEGTS per contenitori HLS (utile per live)' },
  { f: '--mtime',                      d: 'Imposta data file da Last-Modified del server' },
  { f: '--no-part',                    d: 'Non creare file .part durante il download' },
  { f: '--write-link',                 d: 'Scrivi URL sorgente in file separato' },
  { f: '--print FIELD',                d: 'Stampa campo specifico (es: id, title, url)' },
];

/* Modal runtime state */
const ModalState = {
  params:      {},
  applied:     {},
  activePreset: null,
  get activeCount() {
    return Object.entries(this.applied).filter(([, v]) =>
      Array.isArray(v) ? v.length > 0 : (typeof v === 'boolean' ? v : v !== null && v !== undefined && v !== '')
    ).length;
  },
};

/* ── Audio conversion modal ───────────────────────────────────────────────────
   AudioModalState.applied is the single effective value used for the NEXT
   "Add to queue" action (single video or whole playlist) — seeded from the
   Settings default (renderSettings/saveSettingsFromForm) and overridable via
   this modal, exactly like ModalState.applied above for yt-dlp params. */
const AudioModalState = { applied: null };   // null = Source (no conversion) | { format, bitrate }

// Only these audio codecs are broadly safe to mux into an MP4 container when
// the video is kept; the others (OGG/Opus/FLAC/WAV) need MKV.
const AUDIO_CONVERT_MP4_SAFE = new Set(['mp3', 'aac']);

function openAudioConvertModal(context) {
  const applied = AudioModalState.applied;
  const format  = applied?.format  || State.settings.audio_convert_format  || 'mp3';
  const bitrate = applied?.bitrate || State.settings.audio_convert_bitrate || 192;

  setChipSel('ac-mode-chips', applied ? 'convert' : 'source');
  _toggleAudioConvertFields(!!applied);
  selectAudioConvertFormat(format);
  const bitrateInput = qs('#ac-bitrate');
  if (bitrateInput) bitrateInput.value = bitrate;

  _refreshAudioConvertCompat();
  qs('#audio-convert-modal')?.classList.add('open');
}

function closeAudioConvertModal() {
  qs('#audio-convert-modal')?.classList.remove('open');
}

function setAudioConvertMode(mode) {
  setChipSel('ac-mode-chips', mode);
  _toggleAudioConvertFields(mode === 'convert');
}

function _toggleAudioConvertFields(show) {
  const el = qs('#ac-convert-fields');
  if (el) el.style.display = show ? '' : 'none';
}

function selectAudioConvertFormat(fmt) {
  setChipSel('ac-format-chips', fmt);
  const lossless = fmt === 'flac' || fmt === 'wav';
  const bitrateField = qs('#ac-bitrate-field');
  if (bitrateField) bitrateField.style.display = lossless ? 'none' : '';
}

// Video+audio downloads mux the (converted) audio track into the chosen
// container (mp4/mkv) — MP4 only reliably supports MP3/AAC audio, so grey
// out the other formats while MP4 is selected (audio-only downloads aren't
// muxed at all, so this doesn't apply to them, but the container choice
// isn't known per-item here — erring on the safe side avoids broken files).
function _refreshAudioConvertCompat() {
  const mp4  = (State.outputContainer || 'mp4') === 'mp4';
  const hint = qs('#ac-mp4-hint');
  if (hint) hint.style.display = mp4 ? '' : 'none';
  qsa('#ac-format-chips .format-chip').forEach(c =>
    c.classList.toggle('disabled', mp4 && !AUDIO_CONVERT_MP4_SAFE.has(c.dataset.val)));

  const current = getChipSel('ac-format-chips');
  if (mp4 && current && !AUDIO_CONVERT_MP4_SAFE.has(current)) {
    selectAudioConvertFormat('mp3');
  }
}

function applyAudioConvertModal() {
  const converting = getChipSel('ac-mode-chips') === 'convert';
  AudioModalState.applied = converting
    ? { format: getChipSel('ac-format-chips') || 'mp3',
        bitrate: parseInt(qs('#ac-bitrate')?.value) || 192 }
    : null;
  _updateAudioConvertBadge();
  closeAudioConvertModal();
}

function _updateAudioConvertBadge() {
  const label = AudioModalState.applied ? AudioModalState.applied.format.toUpperCase() : '';
  ['audio-convert-badge', 'audio-convert-pl-badge'].forEach(id => {
    const el = qs(`#${id}`);
    if (!el) return;
    el.textContent = label;
    el.classList.toggle('active', !!label);
  });
}

function initYtdlpModal() {
  // Build left navigation
  const nav = qs('#ytdlp-section-nav');
  if (!nav) return;
  nav.innerHTML = PARAM_GROUPS.map((g, i) => `
    <button class="ytdlp-nav-btn${i === 0 ? ' active' : ''}"
            id="ytdlp-nav-${g.id}"
            onclick="selectYtdlpSection('${g.id}')">
      ${g.label}
      <span class="ytdlp-nav-badge" id="ytdlp-nav-badge-${g.id}"></span>
    </button>`).join('');

  // Show first section
  selectYtdlpSection(PARAM_GROUPS[0].id);

  // Close on overlay click
  qs('#ytdlp-modal')?.addEventListener('click', e => {
    if (e.target.id === 'ytdlp-modal') closeYtdlpModal();
  });
}

function selectYtdlpSection(id) {
  // Update nav active state
  qsa('.ytdlp-nav-btn').forEach(b => b.classList.toggle('active', b.id === `ytdlp-nav-${id}`));

  // Render the section content
  const group   = PARAM_GROUPS.find(g => g.id === id);
  const content = qs('#ytdlp-section-content');
  if (!group || !content) return;
  content.innerHTML = `
    <div class="ytdlp-section-title">${group.label}</div>
    ${group.params.map(_buildParamRow).join('')}`;

  // Re-sync controls for this section from current ModalState.params
  group.params.forEach(p => {
    const v  = ModalState.params[p.id];
    const el = qs(`#mp-${p.id}`);
    if (!el) return;
    if (p.type === 'check') {
      el.checked = !!v;
    } else if (p.type === 'text' || p.type === 'number') {
      el.value = v || '';
    } else if (p.type === 'chips') {
      const sel = Array.isArray(v) ? v : [];
      qsa(`#mp-${p.id} .format-chip`).forEach(c =>
        c.classList.toggle('selected', sel.includes(c.dataset.val)));
    }
  });
  _refreshDeps();
}

function _buildParamRow(p) {
  let ctrl = '';
  if (p.type === 'check') {
    ctrl = `<label class="toggle toggle-sm" style="margin-left:auto">
      <input type="checkbox" id="mp-${p.id}" onchange="onMpChange('${p.id}',this.checked)">
      <span class="toggle-slider"></span></label>`;
  } else if (p.type === 'text') {
    ctrl = `<input type="text" class="input" id="mp-${p.id}" placeholder="${p.ph || ''}"
      ${p.maxlen ? `maxlength="${p.maxlen}"` : ''}
      oninput="onMpChange('${p.id}',this.value)">`;
  } else if (p.type === 'number') {
    ctrl = `<input type="number" class="input" id="mp-${p.id}" placeholder="${p.ph || ''}"
      ${p.min !== undefined ? `min="${p.min}"` : ''}
      ${p.max !== undefined ? `max="${p.max}"` : ''}
      oninput="onMpChange('${p.id}',this.value)">`;
  } else if (p.type === 'chips') {
    ctrl = `<div class="multichip-wrap" id="mp-${p.id}">
      ${(p.opts||[]).map(o =>
        `<button class="format-chip" data-val="${o.v}"
          onclick="toggleMpChip('${p.id}','${o.v}',this)">${o.l}</button>`
      ).join('')}</div>`;
  }
  const hint    = p.hint ? `<span class="param-hint" title="${p.hint}">ℹ</span>` : '';
  const depAttr = p.dep  ? `data-dep="${p.dep}"` : '';
  return `<div class="param-row${p.type==='chips'?' wide':''}" id="mpr-${p.id}" ${depAttr}>
    <span class="param-label">${p.label}${hint}</span>
    <div class="param-control">${ctrl}</div></div>`;
}

function openYtdlpModal() {
  ModalState.params = { ...ModalState.applied };
  _syncModalControls();
  _renderModalPresets();
  qs('#ytdlp-modal').classList.add('open');
}
function closeYtdlpModal() {
  hidePresetInput();
  qs('#ytdlp-modal').classList.remove('open');
}

function applyYtdlpModal() {
  ModalState.applied    = _readModalControls();
  closeYtdlpModal();
  _updateYtdlpBadge();
}
function resetYtdlpModal() {
  ModalState.params      = {};
  ModalState.activePreset = null;
  _syncModalControls();
  _renderModalPresets();
}

function _readModalControls() {
  // Sync the CURRENT visible section from DOM → ModalState.params
  // (the other sections are already in state via onMpChange)
  const activeId = qs('.ytdlp-nav-btn.active')?.id?.replace('ytdlp-nav-', '');
  const group    = PARAM_GROUPS.find(g => g.id === activeId);
  if (group) {
    group.params.forEach(p => {
      const el = qs(`#mp-${p.id}`);
      if (!el) return;
      if (p.type === 'check') {
        ModalState.params[p.id] = el.checked;
      } else if (p.type === 'text' || p.type === 'number') {
        ModalState.params[p.id] = el.value.trim();
      } else if (p.type === 'chips') {
        ModalState.params[p.id] = qsa(`#mp-${p.id} .format-chip.selected`).map(c => c.dataset.val);
      }
    });
  }
  // Return only meaningful (non-default) values from the full state
  const out = {};
  Object.entries(ModalState.params).forEach(([k, v]) => {
    if (Array.isArray(v) && v.length)             out[k] = v;
    else if (typeof v === 'boolean' && v)          out[k] = v;
    else if (typeof v === 'string' && v.trim())    out[k] = v.trim();
  });
  return out;
}

function _syncModalControls() {
  // Re-render current active section with updated params
  const activeNav = qs('.ytdlp-nav-btn.active');
  const activeId  = activeNav?.id?.replace('ytdlp-nav-', '');
  if (activeId) selectYtdlpSection(activeId);
  _updateSectionBadges();
  _refreshDeps();
}

function _updateSectionBadges() {
  PARAM_GROUPS.forEach(g => {
    const count = g.params.filter(p => {
      const v = ModalState.params[p.id];
      return Array.isArray(v) ? v.length > 0 : (typeof v === 'boolean' ? v : !!v);
    }).length;
    const badge = qs(`#ytdlp-nav-badge-${g.id}`);
    if (badge) {
      badge.textContent = count;
      badge.classList.toggle('visible', count > 0);
    }
  });
}

function onMpChange(id, value) { ModalState.params[id] = value; _refreshDeps(); }
function toggleMpChip(pid, v, btn) {
  btn.classList.toggle('selected');
  ModalState.params[pid] = qsa(`#mp-${pid} .format-chip.selected`).map(c => c.dataset.val);
}
function _refreshDeps() {
  qsa('[data-dep]').forEach(row => {
    const dep = row.dataset.dep;
    const el  = qs(`#mp-${dep}`);
    const on  = el?.type === 'checkbox' ? el.checked : !!el?.value;
    row.classList.toggle('disabled', !on);
  });
}
function _updateYtdlpBadge() {
  const n = ModalState.activeCount;
  [qs('#ytdlp-adv-badge'), qs('#ytdlp-pl-adv-badge')].forEach(badge => {
    if (!badge) return;
    badge.textContent = n;
    badge.classList.toggle('active', n > 0);
  });
  _updateSectionBadges();
}

/* Presets */
function _renderModalPresets() {
  const bar = qs('#modal-presets-bar');
  if (!bar) return;
  const presets = State.settings.presets || [];
  if (!presets.length) {
    bar.innerHTML = '<span style="font-size:11px;color:var(--text-3);padding:0 4px">Nessun preset</span>';
    return;
  }
  bar.innerHTML = presets.map((p, i) => `
    <div class="preset-chip ${ModalState.activePreset === p.name ? 'active' : ''}"
         onclick="loadYtdlpPreset(${i})">
      ${p.name}
      <button class="preset-del" onclick="event.stopPropagation();deleteYtdlpPreset(${i})" title="Elimina">×</button>
    </div>`).join('');
}
function showPresetInput() {
  qs('#preset-save-trigger').style.display  = 'none';
  qs('#preset-save-input-row').style.display = 'flex';
  const inp = qs('#preset-name-input');
  inp.value = '';
  inp.focus();
}
function hidePresetInput() {
  qs('#preset-save-trigger').style.display   = '';
  qs('#preset-save-input-row').style.display = 'none';
}
function onPresetInputKey(e) {
  if (e.key === 'Enter') confirmSavePreset();
  if (e.key === 'Escape') hidePresetInput();
}
async function confirmSavePreset() {
  const name = qs('#preset-name-input')?.value.trim();
  if (!name) return;
  hidePresetInput();
  const params  = _readModalControls();
  const presets = [...(State.settings.presets || [])];
  const idx     = presets.findIndex(p => p.name === name);
  if (idx >= 0) presets[idx] = { name, params };
  else          presets.push({ name, params });
  State.settings.presets  = presets;
  await API.saveSettings({ presets });
  ModalState.activePreset = name;
  _renderModalPresets();
  toast('Preset salvato', 'success');
}
function loadYtdlpPreset(idx) {
  const p = (State.settings.presets || [])[idx];
  if (!p) return;
  ModalState.params      = { ...p.params };
  ModalState.activePreset = p.name;
  _syncModalControls();
  _renderModalPresets();
}
async function deleteYtdlpPreset(idx) {
  const presets = [...(State.settings.presets || [])];
  const del     = presets.splice(idx, 1)[0];
  State.settings.presets = presets;
  await API.saveSettings({ presets });
  if (ModalState.activePreset === del?.name) ModalState.activePreset = null;
  _renderModalPresets();
}

/* ── Boot ──────────────────────────────────────────────────────────────────── */
document.addEventListener('DOMContentLoaded', async () => {
  // Outer try/catch: any uncaught error during initialisation is logged
  // clearly instead of surfacing as an opaque uncaught promise rejection.
  try {

    // Load persisted settings and apply theme + locale before rendering anything.
    await loadSettings();

    // Check ffmpeg availability → settings status line + header banner.
    refreshFfmpegStatus();

    // Show the app version next to the logo.
    loadVersion();

    // Register WebSocket event handlers, then open the connection.
    // The WS manager handles reconnection automatically if the connection drops.
    initWebSocket();
    API.WS.connect();

    // Fetch the current queue state so items survive an app restart.
    try {
      const { items, stats } = await API.getQueue();
      renderQueue(items, stats);
    } catch (err) {
      console.warn('[GRABBIT] Could not load initial queue state:', err);
    }

    // ── UI event bindings ───────────────────────────────────────────────────

    qs('#analyze-btn').addEventListener('click', handleAnalyze);
    qs('#url-input').addEventListener('keydown', e => {
      if (e.key === 'Enter') handleAnalyze();
    });

    qs('#theme-toggle')?.addEventListener('click', toggleTheme);
    qs('#add-queue-btn').addEventListener('click', addCurrentToQueue);

    // Close lang-pickers when clicking outside
    document.addEventListener('click', e => {
      if (!e.target.closest('.lang-picker')) {
        qsa('.lang-picker-dropdown.open').forEach(d => d.classList.remove('open'));
      }
    });

    // Format section accordions for single video (V/A/S)
    initFormatSectionAccordions();

    // Build yt-dlp advanced modal DOM
    initYtdlpModal();
    // Close the audio-conversion modal on overlay click (same as ytdlp-modal)
    qs('#audio-convert-modal')?.addEventListener('click', e => {
      if (e.target.id === 'audio-convert-modal') closeAudioConvertModal();
    });
    // ── Search-clear button: show X while typing, clear on click ───────────
    document.addEventListener('input', e => {
      if (!e.target.classList.contains('sub-search')) return;
      const clear = e.target.closest('.search-wrap')?.querySelector('.search-clear');
      if (clear) clear.classList.toggle('visible', e.target.value.length > 0);
    });
    document.addEventListener('click', e => {
      const clear = e.target.closest('.search-clear');
      if (!clear) return;
      const input = clear.closest('.search-wrap')?.querySelector('.sub-search');
      if (!input) return;
      input.value = '';
      clear.classList.remove('visible');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
    });

    // Subtitle search — single video
    qs('#sub-search')?.addEventListener('input', e => filterSingleVideoSubs(e.target.value));

    // Subtitle search — global playlist selector
    qs('#pl-subs-search')?.addEventListener('input', e =>
      filterPlSubtitleChips(e.target.value));

    qs('#save-settings-btn').addEventListener('click', saveSettingsFromForm);

    // Real-time language switch — no Save button needed
    qs('#s-lang')?.addEventListener('change', async e => {
      const lang = e.target.value;
      await I18N.setLocale(lang);
      State.settings.language = lang;
      try { await API.saveSettings({ language: lang }); } catch {}
    });

    // Native folder picker for output directory
    qs('#browse-dir-btn')?.addEventListener('click', async () => {
      if (!window.pywebview?.api?.pick_folder) return;
      try {
        const path = await window.pywebview.api.pick_folder();
        if (path) qs('#s-output-dir').value = path;
      } catch {}
    });

    // ── Per-download destination override (single + playlist) ───────────────
    const pickDest = async () => {
      if (!window.pywebview?.api?.pick_folder) return;
      try {
        const path = await window.pywebview.api.pick_folder();
        if (path) setDestDir(path);
      } catch {}
    };
    qs('#dest-browse-video')?.addEventListener('click', pickDest);
    qs('#dest-browse-pl')?.addEventListener('click', pickDest);
    qs('#dest-reset-video')?.addEventListener('click', () => setDestDir(State.settings.output_dir));
    qs('#dest-reset-pl')?.addEventListener('click',    () => setDestDir(State.settings.output_dir));

    // ── Diagnostics: open the log folder in the system file manager ─────────
    qs('#open-log-folder-btn')?.addEventListener('click', () => {
      try { window.pywebview?.api?.open_log_folder?.(); } catch {}
    });

    // ── Audio conversion default: grey out fields when disabled ─────────────
    qs('#s-audio-convert-enabled')?.addEventListener('change', e => {
      qs('#s-audio-convert-fields')?.classList.toggle('disabled-fields', !e.target.checked);
    });

    // ── FFmpeg: pick the binary manually ────────────────────────────────────
    qs('#ffmpeg-browse-btn')?.addEventListener('click', async () => {
      if (!window.pywebview?.api?.pick_file) return;
      try {
        const path = await window.pywebview.api.pick_file();
        if (path) qs('#s-ffmpeg-path').value = path;
      } catch {}
    });

    // ── Frameless window drag: mousedown on the header starts a native move.
    // Buttons (window controls) are excluded so they still click normally.
    qs('.app-header')?.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;              // left button only
      if (e.target.closest('button')) return;  // let the window controls work
      try { window.pywebview?.api?.start_drag?.(); } catch {}
    });

    // ── Template tokens: click to insert at cursor ──────────────────────────
    qsa('.tpl-token').forEach(btn => {
      btn.addEventListener('click', () => {
        const token = btn.dataset.token;
        const input = qs('#s-filename-tpl');
        if (!input) return;
        const start = input.selectionStart ?? input.value.length;
        const end   = input.selectionEnd   ?? input.value.length;
        input.value = input.value.slice(0, start) + token + input.value.slice(end);
        input.selectionStart = input.selectionEnd = start + token.length;
        input.focus();
      });
    });

    // ── Chip selectors: theme, output format, subtitle format ───────────────
    qsa('#theme-chip-row .format-chip').forEach(c => {
      c.addEventListener('click', () => {
        setChipSel('theme-chip-row', c.dataset.theme, 'data-theme');
        applyTheme(c.dataset.theme);
        API.saveSettings({ theme: c.dataset.theme });
      });
    });
    qsa('#output-format-chips .format-chip').forEach(c => {
      c.addEventListener('click', () => setChipSel('output-format-chips', c.dataset.val));
    });
    qsa('#sub-format-chips .format-chip').forEach(c => {
      c.addEventListener('click', () => setChipSel('sub-format-chips', c.dataset.val));
    });

    qs('#reset-settings-btn').addEventListener('click', async () => {
      const ok = await showDialog({
        title:       I18N.t('settings.reset_confirm_title'),
        message:     I18N.t('settings.reset_confirm'),
        confirmText: I18N.t('settings.reset'),
        cancelText:  I18N.t('dialog.cancel'),
        danger:      true,
      });
      if (ok) {
        try {
          State.settings = await API.resetSettings();
          await I18N.setLocale(State.settings.language || 'en');
          renderSettings();
          toast(I18N.t('settings.reset_done'), 'info');
        } catch (err) {
          console.error('[GRABBIT] Could not reset settings:', err);
        }
      }
    });

    // Global queue controls
    qs('#btn-pause-all').addEventListener('click', async () => {
      try { await API.pauseAll(); } catch {}
    });
    qs('#btn-resume-all').addEventListener('click', async () => {
      try { await API.resumeAll(); } catch {}
    });
    qs('#btn-clear-completed').addEventListener('click', clearCompleted);
    qs('#btn-clear-all').addEventListener('click', clearAll);

    // Playlist action buttons (present only on the download tab)
    qs('#playlist-select-all')?.addEventListener('click', () => selectAllPlaylist(true));
    qs('#playlist-deselect-all')?.addEventListener('click', () => selectAllPlaylist(false));
    qs('#playlist-add-all')?.addEventListener('click', addPlaylistToQueue);

    // Tab navigation
    qsa('.nav-tab').forEach(tab => {
      tab.addEventListener('click', () => switchTab(tab.dataset.tab));
    });

    // Global paste shortcut: Ctrl/Cmd+V focuses the URL input when
    // the user is not already typing in another input field.
    document.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'v' && document.activeElement.tagName !== 'INPUT') {
        qs('#url-input').focus();
      }
    });

    // ── Drag & drop URL onto the window ────────────────────────────────────
    // Show the overlay when something is dragged over the app window.
    document.addEventListener('dragover', e => {
      e.preventDefault();
      qs('#drag-overlay').classList.add('active');
    });

    // Hide the overlay when the drag leaves the window entirely.
    document.addEventListener('dragleave', e => {
      if (!e.relatedTarget) qs('#drag-overlay').classList.remove('active');
    });

    // On drop: extract the URL, put it in the input, and start analysis.
    document.addEventListener('drop', e => {
      e.preventDefault();
      qs('#drag-overlay').classList.remove('active');
      const url = (e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain') || '').trim();
      if (url) {
        switchTab('download');
        qs('#url-input').value = url;
        handleAnalyze();
      }
    });

    // ── Auto-paste from clipboard on window focus ───────────────────────────
    // Re-uses checkAndAutoPaste() — same logic as switching to the Download tab.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') checkAndAutoPaste();
    });

  } catch (err) {
    console.error('[GRABBIT] Initialization error:', err);
  }
});
