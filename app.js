/* Match Draw — Absolver community matchmaking lobby
   Static frontend + Supabase (auth, Postgres RPCs, Realtime). */
(function () {
  'use strict';

  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };
  var cfg = window.MATCH_DRAW_CONFIG || {};
  var ACTIVE_KEY = 'matchdraw.activeSession';
  var PROFILE_KEY = 'matchdraw.profile';
  var SOUND_KEY = 'matchdraw.soundMuted';
  var MASKS = Array.isArray(window.ABSOLVER_MASKS) ? window.ABSOLVER_MASKS : [];
  var MASK_BY_ID = {};
  MASKS.forEach(function (m) { if (m && m.id) MASK_BY_ID[m.id] = m; });
  var EYE_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.6-6.5 9.5-6.5S21.5 12 21.5 12s-3.6 6.5-9.5 6.5S2.5 12 2.5 12Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="12" cy="12" r="2.7" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>';
  var EYE_OFF_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.6-6.5 9.5-6.5S21.5 12 21.5 12s-3.6 6.5-9.5 6.5S2.5 12 2.5 12Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="12" cy="12" r="2.7" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M4 4l16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>';
  var REGION_MAP = { ALL: 'All regions', NA: 'North America', EU: 'Europe', ASIA: 'Asia', OCE: 'Oceania', LATAM: 'Latin America', RU: 'Russia', CN: 'China' };
  var PLATFORM_TAGS = ['PC', 'PS', 'XBOX'];
  var GAME_MOD_TAGS = ['REDUX', 'PLUS', 'VANILLA'];

  function tagCapsule(kind, value, title) {
    if (!value) return '';
    var v = String(value).toUpperCase();
    var slug = v.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    var label = kind === 'region' && v === 'ALL' ? 'ALL REGIONS' : v;
    var tip = title || (kind === 'region' ? (REGION_MAP[v] || v) : v);
    return '<span class="tag tag-' + kind + ' tag-' + kind + '--' + slug + '" title="' + esc(tip) + '">' + esc(label) + '</span>';
  }
  function renderPlayerTags(p) {
    if (!p) return '';
    var html = tagCapsule('region', p.region) + tagCapsule('platform', p.platform) + tagCapsule('mod', p.game_mod);
    return html ? '<span class="tag-list">' + html + '</span>' : '';
  }
  function renderRoomTags(room) {
    if (!room) return '';
    var region = room.region || 'ALL';
    var html = tagCapsule('region', region) + tagCapsule('platform', room.platform || 'PC') + tagCapsule('mod', room.game_mod || 'VANILLA');
    if (region !== 'ALL' && room.allow_cross_region) html += '<span class="tag tag-flag tag-flag--cross" title="Host allows players from other regions to ready up">Cross-region on</span>';
    return '<span class="tag-list">' + html + '</span>';
  }
  function tagMismatchReason() {
    var p = state.profile, s = state.session;
    if (!p || !p.region || !p.platform || !p.game_mod) return 'Set your region, platform and game mod tags in your player card before you can ready up.';
    if (!s) return null;
    var roomRegion = s.region || 'ALL';
    if (roomRegion !== 'ALL' && p.region !== roomRegion && !s.allow_cross_region) return 'Your region (' + p.region + ') does not match this ' + roomRegion + ' room. The host can enable cross-region play.';
    var roomPlatform = s.platform || 'PC';
    if (p.platform !== roomPlatform) return 'This room is ' + roomPlatform + ' only. ' + p.platform + ' players can wait in the breakroom but cannot ready up.';
    var roomMod = s.game_mod || 'VANILLA';
    if (p.game_mod !== roomMod) return 'This room is playing ' + roomMod + '. Your game mod tag is ' + p.game_mod + ' — change it to ' + roomMod + ' to ready up.';
    return null;
  }
  function syncCreateTagSelectors() {
    var r = $('#createRegion');
    if (r) r.value = state.createRegion || 'ALL';
    var pl = $('#createPlatform');
    if (pl) {
      var wanted = state.createPlatform || (state.profile && state.profile.platform) || 'PC';
      if (PLATFORM_TAGS.indexOf(wanted) < 0) wanted = 'PC';
      pl.value = wanted;
    }
    var m = $('#createMod');
    if (m) m.value = state.createMod || 'VANILLA';
  }

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  var store = {
    get: function (k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { window.localStorage.setItem(k, v); return true; } catch (e) { return false; } },
    remove: function (k) { try { window.localStorage.removeItem(k); } catch (e) { /* ignore */ } }
  };
  function formatError(err) {
    if (!err) return 'Something went wrong.';
    if (typeof err === 'string') return err;
    var msg = err.message || err.error_description || err.hint || err.details || '';
    if (err.code === '23505' && /unique/i.test(msg)) return 'That value is already in use.';
    return msg || 'Something went wrong.';
  }
  function normalizeError(err) {
    if (err instanceof Error) return err;
    var e = new Error(formatError(err));
    e.cause = err;
    return e;
  }
  function isMissingFunction(err) {
    var raw = (err && err.cause) || err || {};
    var code = raw.code || '';
    var msg = [raw.message, raw.details, raw.hint, err && err.message].filter(Boolean).join(' ');
    return code === 'PGRST202' || code === '42883' || /could not find the function|function .* does not exist/i.test(msg);
  }
  function isMissingColumn(err) {
    var raw = (err && err.cause) || err || {};
    var code = raw.code || '';
    var msg = [raw.message, raw.details, raw.hint, err && err.message].filter(Boolean).join(' ');
    return code === '42703' || /column .* does not exist/i.test(msg);
  }

  var state = {
    client: null,
    user: null,
    profile: null,
    profileRequired: false,
    activityCompact: true,
    isActivity: false,
    activityUser: null,
    accessToken: null,
    activityQuitSent: false,
    presenceSig: null,
    presenceWarned: false,
    createPublic: true,
    createRegion: 'ALL',
    createPlatform: '',
    createMod: 'VANILLA',
    publicRooms: [],
    publicRoomsLoading: false,
    route: 'boot',
    pendingAction: null,
    lobbyId: null,
    avatars: {},
    avatarsUnavailable: false,
    cosmeticsByUser: {},
    myCosmetics: null,
    achievements: null,
    achievementsError: '',
    achievementsReturn: 'home',
    achievementTab: 'titles',
    frames: null,
    framesError: '',
    isAdmin: false,
    session: null,
    players: [],
    matches: [],
    submissions: [],
    mySeat: null,
    myMatch: null,
    contact: null,
    ping: null,
    pingResult: null,
    chatMessages: [],
    chatForceScroll: false,
    ratingsByUser: {},
    online: new Set(),
    channel: null,
    pollTimer: null,
    tickTimer: null,
    autoTickInFlight: false,
    autoTickLast: 0,
    refreshSeq: 0,
    lobbyRefreshing: false,
    lobbyRefreshAgain: false,
    lobbyRefreshAgainInitial: false,
    lobbyRefreshWaiters: [],
    refreshTimer: null,
    lastMatchId: null,
    sideTab: 'standings',
    scoreDraft: null,
    editingScore: false,
    draftMatchId: null,
    selected: new Set(),
    homeSessions: [],
    homeMatches: [],
    historySession: null,
    matchLookup: new Map(),
    confirmResolve: null,
    resultMatchId: null,
    profileMaskDraft: '',
    profileTitleDraft: [],
    soundMuted: store.get(SOUND_KEY) === '1',
    audioCtx: null,
    matchPopupTimer: null,
    toastTimer: null,
    booted: false
  };
  /* ---------------------------------------------------------------- UI utils */
  function toast(message, kind) {
    var el = $('#toast');
    if (!el) return;
    el.textContent = message;
    el.className = 'toast is-visible' + (kind === 'error' ? ' is-error' : kind === 'good' ? ' is-good' : '');
    window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(function () { el.className = 'toast'; }, kind === 'error' ? 4200 : 3000);
  }
  function copyText(text, okMessage) {
    var value = String(text == null ? '' : text);
    if (!value) { toast('Nothing to copy.', 'error'); return; }
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = value; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      ta.remove();
      if (ok) toast(okMessage || 'Copied.'); else toast('Could not copy — select and copy manually.', 'error');
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(value).then(function () { toast(okMessage || 'Copied.'); }).catch(fallback);
    } else fallback();
  }
  function updateSoundToggles() {
    $$('[data-sound-toggle]').forEach(function (btn) {
      var muted = !!state.soundMuted;
      btn.classList.toggle('is-muted', muted);
      btn.setAttribute('aria-pressed', String(muted));
      var label = muted ? 'Unmute match sound' : 'Mute match sound';
      btn.setAttribute('aria-label', label);
      btn.setAttribute('title', label);
    });
  }
  function getAudioContext() {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!state.audioCtx) {
      try { state.audioCtx = new AC(); } catch (e) { return null; }
    }
    return state.audioCtx;
  }
  function unlockAudio() {
    var ctx = getAudioContext();
    if (!ctx) return;
    try { if (ctx.state === 'suspended') ctx.resume(); } catch (e) { /* ignore */ }
  }
  function playMatchPing(force) {
    if (state.soundMuted && !force) return;
    var ctx = getAudioContext();
    if (!ctx) return;
    try {
      if (ctx.state === 'suspended') ctx.resume();
      var t0 = ctx.currentTime + 0.02;
      var notes = [[659.25, 0, 0.2], [987.77, 0.11, 0.18], [1318.51, 0.22, 0.36]];
      notes.forEach(function (n) {
        var osc = ctx.createOscillator(), gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(n[0], t0 + n[1]);
        gain.gain.setValueAtTime(0.0001, t0 + n[1]);
        gain.gain.exponentialRampToValueAtTime(0.17, t0 + n[1] + 0.016);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + n[1] + n[2]);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0 + n[1]);
        osc.stop(t0 + n[1] + n[2] + 0.03);
      });
    } catch (e) { /* audio is optional */ }
  }
  function toggleSound() {
    state.soundMuted = !state.soundMuted;
    store.set(SOUND_KEY, state.soundMuted ? '1' : '0');
    updateSoundToggles();
    if (state.soundMuted) {
      toast('Match sound muted.');
    } else {
      playMatchPing(true);
      toast('Match sound on.');
    }
  }
  function hideMatchPopup() {
    if (state.matchPopupTimer) {
      window.clearTimeout(state.matchPopupTimer);
      state.matchPopupTimer = null;
    }
    var el = $('#matchPopup');
    if (!el) return;
    el.classList.remove('is-visible');
    el.hidden = true;
  }
  function showMatchPopup(oppName) {
    var el = $('#matchPopup');
    if (!el) return;
    var sub = $('#matchPopupSub');
    if (sub) sub.textContent = oppName ? 'You’ve been paired against ' + oppName + '. Check your match.' : 'Your match is ready.';
    el.hidden = false;
    el.classList.remove('is-visible');
    void el.offsetWidth;
    el.classList.add('is-visible');
    if (state.matchPopupTimer) window.clearTimeout(state.matchPopupTimer);
    state.matchPopupTimer = window.setTimeout(hideMatchPopup, 16000);
  }
  function initials(name) {
    var s = String(name || '').trim();
    if (!s) return '?';
    return s.charAt(0).toUpperCase();
  }
  function activityDisplayName(u) {
    var raw = u && (u.display_name || u.global_name || u.username);
    raw = String(raw || '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
    return raw || 'Player';
  }
  var AVATAR_COLORS = [
    ['#8d4c3c', '#fff6ef'], ['#3e7365', '#f1fbf7'], ['#46618e', '#f2f6fc'], ['#8a6a32', '#fff9ef'],
    ['#76508e', '#faf4ff'], ['#6c716c', '#f8f8f6'], ['#9a4d58', '#fff5f6'], ['#506b44', '#f6fbf2']
  ];
  function avatarStyle(name) {
    var s = String(name || ''), h = 0;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    var pair = AVATAR_COLORS[h % AVATAR_COLORS.length];
    return 'background:' + pair[0] + ';color:' + pair[1];
  }
  function maskById(id) {
    return id ? (MASK_BY_ID[id] || null) : null;
  }
  /* Achievement catalog. Edit the italic descriptions here. */
  var ACHIEVEMENTS = [
    { key: 'lion', title: 'The Lion', style: 'lion', description: 'Stayed in one room for 420 hours. Inspired by Emeria.' },
    { key: 'emperor', title: 'The Emperor', style: 'emperor', description: 'Defeated a player who holds The Emperor. Inspired by Boouu.' },
    { key: 'sweater', title: 'Ugly Sweater Gang', style: 'sweater', description: 'Hosted 67 rooms. Inspired by Edidalus.' },
    { key: 'overlord', title: 'OVERLORD', style: 'overlord', description: 'Won 99 REDUX matches against worthy rivals. Inspired by CHRL1E.' },
    { key: 'fold', title: 'Legend of the Fold', style: 'fold', description: 'Hosted 99 VANILLA rooms. Inspired by Alex Shakura.' },
    { key: 'sixtyseven', title: '67', style: 'sixtyseven', description: 'Typed 67 in one room’s chat, 67 times.' },
    { key: 'friendly', title: 'Friendly', style: 'friendly', description: 'Declare your Steam friend code.' },
    { key: 'noob', title: 'NOOB', style: 'noob', description: 'Lose 10 times in a row against worthy opponents.' },
    { key: 'smile', title: ':)', style: 'smile', description: 'Join a room of 5 people.' },
    { key: 'disciple', title: 'Grand Disciple', style: 'disciple', mystery: true, description: 'Invoke a forbidden spell.', condition: 'Type "Grand Disciple" in a chat room 3 times.' },
    { key: 'lag', title: 'LAG', style: 'lag', mystery: true, description: '"my f*cking internut!"', condition: 'Complete 5 cross-region matches.' },
    { key: 'prospect', title: 'Lost Prospect', style: 'prospect', mystery: true, description: 'Lost in the Fold.', condition: 'Go inactive for a month and come back to play a match. You must have Discord connected.' }
  ];
  function achievementInfo(key) {
    for (var i = 0; i < ACHIEVEMENTS.length; i++) {
      if (ACHIEVEMENTS[i].key === key) return ACHIEVEMENTS[i];
    }
    return null;
  }
  var FRAMES = [
    { key: 'christmas_hat', title: 'Christmas Hat', cls: 'avatar-frame--christmas', file: 'assets/frames/santa-hat.png', description: 'Wish someone a merry Christmas.' },
    { key: 'cat_ears', title: 'Cat Ears', cls: 'avatar-frame--cat-ears', file: 'assets/frames/cat-ears.png', mystery: true, description: 'ฅ^˵>⩊<˵^ฅ', condition: 'Type "meow" in chat 5 times.' }
  ];
  function frameInfo(key) {
    for (var i = 0; i < FRAMES.length; i++) {
      if (FRAMES[i].key === key) return FRAMES[i];
    }
    return null;
  }
  function ownedFramesList() {
    var c = state.myCosmetics || {};
    return Array.isArray(c.owned_frames) ? c.owned_frames.filter(function (f) { return f && f.key; }) : [];
  }
  function ownedTitlesList() {
    var c = state.myCosmetics || {};
    var list = Array.isArray(c.owned_titles) ? c.owned_titles.slice() : [];
    if (!list.length && c.title) {
      list = [{ key: 'custom', text: c.title, style: c.title_style || 'founder', source: 'custom' }];
    }
    return list.filter(function (t) { return t && t.key && t.text; });
  }
  function initialProfileTitleDraft(owned) {
    var c = state.myCosmetics || {};
    var keys = owned.map(function (t) { return t.key; });
    var draft = [];
    if (Array.isArray(c.display_titles)) {
      c.display_titles.forEach(function (k) {
        if (keys.indexOf(k) >= 0 && draft.indexOf(k) < 0 && draft.length < 2) draft.push(k);
      });
    } else if (keys.indexOf('custom') >= 0) {
      draft.push('custom');
    }
    return draft;
  }
  function cosmeticsFor(userId) {
    if (!userId) return null;
    var id = String(userId);
    if (state.user && id === String(state.user.id) && state.myCosmetics) return state.myCosmetics;
    if (state.cosmeticsByUser && state.cosmeticsByUser[id]) return state.cosmeticsByUser[id];
    if (state.user && id === String(state.user.id)) return state.myCosmetics || null;
    return null;
  }
  function titleBadgeHtml(userId) {
    var c = cosmeticsFor(userId);
    if (!c) return '';
    var titles = [];
    if (Array.isArray(c.titles)) {
      titles = c.titles.filter(function (t) { return t && String(t.text || '').trim(); }).slice(0, 2);
    }
    if (!titles.length && c.title && String(c.title).trim()) {
      titles = [{ text: String(c.title).trim(), style: c.title_style || 'founder' }];
    }
    if (!titles.length) return '';
    return ' <span class="player-titles">' + titles.map(function (t) {
      return '<span class="player-title title-style-' + esc(t.style || 'founder') + '">' + esc(String(t.text).trim()) + '</span>';
    }).join('') + '</span>';
  }
  function avatarSkinUrl(userId) {
    var c = cosmeticsFor(userId);
    var url = c && c.avatar_skin_url ? String(c.avatar_skin_url).trim() : '';
    if (!url) return '';
    if (/^(https?:\/\/|\/|assets\/)/i.test(url)) return url;
    return '';
  }
  function avatarFor(userId) {
    if (!userId) return null;
    if (state.user && userId === state.user.id && state.profile) return state.profile.avatar || null;
    return (state.avatars && state.avatars[userId]) || null;
  }
  function frameAssetsFor(userId) {
    var c = cosmeticsFor(userId);
    var key = c && c.frame ? String(c.frame) : '';
    return key ? frameInfo(key) : null;
  }
  function frameHtml(userId, frameOverride) {
    var f = null;
    if (frameOverride === null) return '';
    if (typeof frameOverride === 'string' && frameOverride) f = frameInfo(frameOverride);
    else f = frameAssetsFor(userId);
    if (!f) return '';
    return '<img class="avatar-frame ' + esc(f.cls) + '" src="' + esc(f.file) + '" alt="" aria-hidden="true">';
  }
  function avatarHtml(name, cls, avatarId, userId, frameOverride) {
    var skin = avatarSkinUrl(userId);
    var inner;
    if (skin) {
      inner = '<span class="avatar avatar--skin ' + (cls || '') + '" aria-hidden="true"><img src="' + esc(skin) + '" alt="" loading="lazy"></span>';
    } else {
      var m = maskById(avatarId);
      if (m) {
        inner = '<span class="avatar avatar--mask ' + (cls || '') + '" aria-hidden="true"><img src="' + esc(m.file) + '" alt="" loading="lazy"></span>';
      } else {
        inner = '<span class="avatar ' + (cls || '') + '" style="' + avatarStyle(name) + '" aria-hidden="true">' + esc(initials(name)) + '</span>';
      }
    }
    return '<span class="avatar-wrap">' + inner + frameHtml(userId, frameOverride) + '</span>';
  }
  function updateAvatarFrame(el, userId) {
    if (!el || !el.parentElement) return;
    var wrap = el.parentElement;
    if (!wrap.classList || !wrap.classList.contains('avatar-wrap')) return;
    var old = wrap.querySelectorAll('.avatar-frame');
    for (var i = 0; i < old.length; i++) old[i].remove();
    var f = frameAssetsFor(userId);
    if (!f) return;
    var img = document.createElement('img');
    img.className = 'avatar-frame ' + f.cls;
    img.src = f.file;
    img.alt = '';
    img.setAttribute('aria-hidden', 'true');
    wrap.appendChild(img);
  }
  function setAvatarEl(el, name, avatarId, cls, userId) {
    if (!el) return;
    var skin = avatarSkinUrl(userId);
    if (skin) {
      el.className = 'avatar' + (cls ? ' ' + cls : '') + ' avatar--skin';
      el.innerHTML = '<img src="' + esc(skin) + '" alt="">';
      el.removeAttribute('style');
    } else {
      var m = maskById(avatarId);
      if (m) {
        el.className = 'avatar' + (cls ? ' ' + cls : '') + ' avatar--mask';
        el.innerHTML = '<img src="' + esc(m.file) + '" alt="">';
        el.removeAttribute('style');
      } else {
        el.className = 'avatar' + (cls ? ' ' + cls : '');
        el.textContent = initials(name);
        el.setAttribute('style', avatarStyle(name));
      }
    }
    updateAvatarFrame(el, userId);
  }
  function fmtDate(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    try {
      return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(d);
    } catch (e) { return d.toLocaleString(); }
  }
  function fmtTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    try {
      return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(d);
    } catch (e) { return d.toLocaleTimeString(); }
  }
  function formatElapsed(iso) {
    if (!iso) return '0:00';
    var start = new Date(iso).getTime();
    if (!isFinite(start)) return '0:00';
    var secs = Math.max(0, Math.floor((Date.now() - start) / 1000));
    var h = Math.floor(secs / 3600);
    var m = Math.floor((secs % 3600) / 60);
    var sec = secs % 60;
    if (h > 0) return h + ':' + String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
    return m + ':' + String(sec).padStart(2, '0');
  }
  function updateFloorElapsed() {
    $$('[data-elapsed-since]').forEach(function (el) {
      el.textContent = 'Elapsed ' + formatElapsed(el.getAttribute('data-elapsed-since'));
    });
  }
  function formatPct(wins, played) { return played ? Math.round((wins / played) * 100) + '%' : '0%'; }

  function publicSiteBase() {
    var pub = cfg.PUBLIC_SITE_URL || (location.origin + location.pathname);
    return String(pub).replace(/\/+$/, '') + '/';
  }
  function inviteUrl(code) {
    return publicSiteBase() + '?join=' + encodeURIComponent(code);
  }
  function claimUrl(code) {
    return publicSiteBase() + '?claim=' + encodeURIComponent(code);
  }
  function activityUrl(extraQuery) {
    var p = new URLSearchParams(window.MATCH_DRAW_ACTIVITY_PARAMS || '');
    p.delete('join');
    p.delete('claim');
    if (extraQuery) {
      new URLSearchParams(extraQuery.replace(/^\?/, '')).forEach(function (v, k) { p.append(k, v); });
    }
    var q = p.toString();
    return location.pathname + (q ? '?' + q : '');
  }
  function clearUrl() {
    try {
      if (window.MATCH_DRAW_ACTIVITY_ACTIVE) history.replaceState(null, '', activityUrl(''));
      else history.replaceState(null, '', location.pathname);
    } catch (e) { /* ignore */ }
  }
  function setJoinUrl(code) {
    try {
      if (window.MATCH_DRAW_ACTIVITY_ACTIVE) {
        history.replaceState(null, '', activityUrl('?join=' + encodeURIComponent(code)));
      } else {
        history.replaceState(null, '', location.pathname + '?join=' + encodeURIComponent(code));
      }
    } catch (e) { /* ignore */ }
  }

  /* ---------------------------------------------------------------- dialogs */
  function showDialog(id) {
    var d = document.getElementById(id);
    if (!d) return;
    if (!d.open) {
      if (typeof d.showModal === 'function') d.showModal(); else d.setAttribute('open', 'open');
    }
    document.body.classList.add('modal-open');
  }
  function closeDialog(id) {
    var d = document.getElementById(id);
    if (!d) return;
    if (id === 'profileDialog' && state.profileRequired) return;
    if (d.open) {
      if (typeof d.close === 'function') d.close(); else d.removeAttribute('open');
    }
    syncModalClass();
  }
  function syncModalClass() {
    document.body.classList.toggle('modal-open', !!document.querySelector('dialog[open]'));
  }
  function dialogIsOpen(id) {
    var d = document.getElementById(id);
    return !!(d && d.open);
  }
  function askConfirm(opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      if (state.confirmResolve) { var old = state.confirmResolve; state.confirmResolve = null; old(false); }
      state.confirmResolve = resolve;
      $('#confirmTitle').textContent = opts.title || 'Are you sure?';
      $('#confirmBody').textContent = opts.body || '';
      var okBtn = $('#confirmOkBtn');
      okBtn.textContent = opts.confirmLabel || 'Confirm';
      okBtn.className = 'btn ' + (opts.danger === false ? 'btn-primary' : 'btn-danger');
      var reasonWrap = $('#confirmReasonWrap');
      var reason = $('#confirmReason');
      reason.value = '';
      if (opts.withReason) reasonWrap.hidden = false; else reasonWrap.hidden = true;
      showDialog('confirmDialog');
      window.setTimeout(function () { if (opts.withReason) reason.focus(); else okBtn.focus(); }, 30);
    });
  }
  $('#confirmForm').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var withReason = !$('#confirmReasonWrap').hidden;
    var value = withReason ? { reason: $('#confirmReason').value.trim() } : true;
    var resolve = state.confirmResolve;
    state.confirmResolve = null;
    closeDialog('confirmDialog');
    if (resolve) resolve(value);
  });
  $('#confirmCancelBtn').addEventListener('click', function () {
    var resolve = state.confirmResolve;
    state.confirmResolve = null;
    closeDialog('confirmDialog');
    if (resolve) resolve(false);
  });
  $('#confirmDialog').addEventListener('close', function () {
    var resolve = state.confirmResolve;
    state.confirmResolve = null;
    syncModalClass();
    if (resolve) resolve(false);
  });
  document.addEventListener('close', syncModalClass, true);
  $$('dialog').forEach(function (dlg) {
    dlg.addEventListener('click', function (ev) {
      if (ev.target !== dlg) return;
      if (dlg.id === 'profileDialog' && state.profileRequired) return;
      closeDialog(dlg.id);
    });
  });

  /* ---------------------------------------------------------------- profile */
  async function rpc(fn, args) {
    var res = await state.client.rpc(fn, args || {});
    if (res.error) throw normalizeError(res.error);
    return res.data;
  }
  async function loadProfile() {
    var res = await state.client.from('profiles').select('id,display_name,friend_code,avatar,region,platform,game_mod').eq('id', state.user.id).maybeSingle();
    if (res.error && isMissingColumn(res.error)) {
      res = await state.client.from('profiles').select('id,display_name,friend_code,avatar').eq('id', state.user.id).maybeSingle();
    }
    if (res.error && isMissingColumn(res.error)) {
      res = await state.client.from('profiles').select('id,display_name,friend_code').eq('id', state.user.id).maybeSingle();
    }
    if (res.error) throw normalizeError(res.error);
    state.profile = res.data || null;
    if (state.profile) {
      if (typeof state.profile.avatar === 'undefined') state.profile.avatar = null;
      if (typeof state.profile.region === 'undefined') state.profile.region = null;
      if (typeof state.profile.platform === 'undefined') state.profile.platform = null;
      if (typeof state.profile.game_mod === 'undefined') state.profile.game_mod = null;
    }
    if (state.profile) store.set(PROFILE_KEY, JSON.stringify(state.profile)); else store.remove(PROFILE_KEY);
    updateProfileChrome();
    syncCreateTagSelectors();
  }
  function updateProfileChrome() {
    var p = state.profile;
    var name = p ? p.display_name : 'Set name';
    var av = $('#profileAvatar'), txt = $('#profileBtnText'), btn = $('#profileBtn');
    if (av) setAvatarEl(av, p ? p.display_name : '', p ? p.avatar : null, null, state.user ? state.user.id : null);
    if (txt) txt.textContent = name;
    if (btn) btn.setAttribute('aria-label', p ? 'Open profile for ' + p.display_name : 'Set up your player name');
  }
  async function loadMyCosmetics() {
    if (!state.client || !state.user) return;
    try {
      var data = await rpc('api_get_my_cosmetics', {});
      state.myCosmetics = data && typeof data === 'object' ? data : null;
    } catch (e) {
      if (!isMissingFunction(e)) console.warn('Cosmetics load failed', e);
      state.myCosmetics = null;
    }
  }
  function activityParamSuffix() {
    var qs = '';
    try { qs = window.MATCH_DRAW_ACTIVITY_PARAMS || location.search || ''; } catch (e) { qs = ''; }
    if (!qs) return '';
    return qs.charAt(0) === '?' ? qs : '?' + qs;
  }
  async function refreshAdminLink() {
    var link = document.getElementById('adminLink');
    if (!state.client || !state.user) { if (link) { link.href = 'admin.html' + activityParamSuffix(); link.hidden = true; } return; }
    try {
      var data = await rpc('api_admin_me', {});
      if (data && data.is_admin) {
        state.isAdmin = true;
        var merged = {
          title: data.title || null,
          title_style: data.title_style || 'founder',
          avatar_skin_url: data.avatar_skin_url || null,
          avatar_frame_url: data.avatar_frame_url || null
        };
        if (Array.isArray(data.titles)) merged.titles = data.titles;
        if (Array.isArray(data.owned_titles)) merged.owned_titles = data.owned_titles;
        if (data.display_titles === null || Array.isArray(data.display_titles)) merged.display_titles = data.display_titles;
        state.myCosmetics = Object.assign({}, state.myCosmetics || {}, merged);
      } else {
        state.isAdmin = false;
      }
    } catch (e) {
      if (!isMissingFunction(e)) console.warn('Admin check failed', e);
      state.isAdmin = false;
    }
    if (link) {
      link.href = 'admin.html' + activityParamSuffix();
      link.hidden = !state.isAdmin;
    }
  }
  function renderProfileTitlePicker() {
    var host = $('#profileTitlesPicker');
    if (!host) return;
    var owned = ownedTitlesList();
    if (!owned.length) {
      host.innerHTML = '<p class="title-picker-empty">No titles yet. Unlock titles in Achievements — or an admin can give you a custom title.</p>';
      return;
    }
    var draft = state.profileTitleDraft || [];
    owned = owned.filter(function (t) { return draft.indexOf(t.key) >= 0; }).concat(owned.filter(function (t) { return draft.indexOf(t.key) < 0; }));
    var note = draft.length
      ? 'Showing ' + draft.length + ' of 2 title' + (draft.length === 1 ? '' : 's') + ' on your player card.'
      : 'No title selected — your player card will show your name without a title.';
    host.innerHTML = '<div class="title-picker" role="group" aria-label="Titles to display">' + owned.map(function (t) {
      var on = draft.indexOf(t.key) >= 0;
      var full = !on && draft.length >= 2;
      return '<button type="button" class="title-pick' + (on ? ' is-on' : '') + '" data-action="toggle-profile-title" data-title-key="' + esc(t.key) + '" aria-pressed="' + (on ? 'true' : 'false') + '"' + (full ? ' disabled' : '') + '>' +
        '<span class="title-pick-check" aria-hidden="true">' + (on ? '✓' : '') + '</span>' +
        '<span class="title-pick-text"><span class="player-title title-style-' + esc(t.style || 'founder') + '">' + esc(t.text) + '</span></span>' +
        '<span class="title-pick-tag">' + (t.source === 'custom' ? 'Custom' : 'Achievement') + '</span>' +
      '</button>';
    }).join('') + '</div><p class="title-picker-note">' + esc(note) + ' You can display up to 2 titles.</p>';
  }
  function toggleProfileTitle(key) {
    if (!key) return;
    var ownedKeys = ownedTitlesList().map(function (t) { return t.key; });
    if (ownedKeys.indexOf(key) < 0) return;
    var draft = (state.profileTitleDraft || []).slice();
    var idx = draft.indexOf(key);
    if (idx >= 0) {
      draft.splice(idx, 1);
    } else {
      if (draft.length >= 2) { toast('You can display up to 2 titles. Untick one first.', 'error'); return; }
      draft.push(key);
    }
    state.profileTitleDraft = draft;
    renderProfileTitlePicker();
  }
  async function saveTitleSelection() {
    if (!state.myCosmetics) return;
    var draft = (state.profileTitleDraft || []).slice(0, 2);
    try {
      var res = await rpc('api_set_display_titles', { p_titles: draft });
      state.myCosmetics = Object.assign({}, state.myCosmetics || {}, {
        titles: Array.isArray(res.titles) ? res.titles : [],
        owned_titles: Array.isArray(res.owned_titles) ? res.owned_titles : (state.myCosmetics.owned_titles || []),
        display_titles: Array.isArray(res.display_titles) ? res.display_titles : draft
      });
    } catch (e) {
      if (!isMissingFunction(e)) throw e;
    }
  }
  function openProfileDialog(opts) {
    opts = opts || {};
    var required = !!opts.required;
    if (!state.user && state.booted) return;
    state.profileRequired = required;
    var p = state.profile;
    $('#profileKicker').textContent = required ? 'First step' : 'Player profile';
    $('#profileTitle').textContent = required ? 'Pick your player name' : 'Your player card';
    $('#profileIntro').textContent = required
      ? 'Choose your name, region, platform and game mod. Tags decide who can ready up together. You can pick a mask and add a Steam friend code now or later.'
      : 'Your name, region, platform and game mod are used in rooms. Pick an Absolver mask, and add a friend code your opponent can copy in a match.';
    $('#profileName').value = p ? p.display_name : (!required && !state.activityUser ? '' : (state.isActivity && state.activityUser ? activityDisplayName(state.activityUser) : ''));
    $('#profileFriend').value = p && p.friend_code ? p.friend_code : '';
    $('#profileRegion').value = p && p.region ? p.region : '';
    $('#profilePlatform').value = p && p.platform ? p.platform : '';
    $('#profileMod').value = p && p.game_mod ? p.game_mod : '';
    state.profileMaskDraft = p && maskById(p.avatar) ? p.avatar : '';
    buildMaskGrid();
    var search = $('#maskSearch');
    if (search) search.value = '';
    filterMaskGrid('');
    syncMaskPicker();
    state.profileTitleDraft = initialProfileTitleDraft(ownedTitlesList());
    renderProfileTitlePicker();
    $('#profileError').hidden = true;
    $('#profileError').textContent = '';
    $('#profileCloseX').hidden = required;
    $('#profileCancelBtn').hidden = required;
    $('#profileSaveBtn').textContent = required ? 'Save and continue' : 'Save profile';
    showDialog('profileDialog');
    window.setTimeout(function () { $('#profileName').focus(); }, 40);
  }
  function buildMaskGrid() {
    var grid = $('#maskGrid');
    if (!grid || grid.dataset.built === '1') return;
    if (!MASKS.length) {
      grid.innerHTML = '<p class="mask-empty">Mask icons aren’t available right now.</p>';
      grid.dataset.built = '1';
      return;
    }
    grid.innerHTML = MASKS.map(function (m) {
      var meta = (m.name + ' ' + (m.rarity || '')).toLowerCase();
      return '<button type="button" class="mask-tile" role="option" aria-selected="false" data-action="pick-mask" data-mask-id="' + esc(m.id) + '" data-mask-search="' + esc(meta) + '" title="' + esc(m.name + (m.rarity ? ' · ' + m.rarity : '')) + '" aria-label="' + esc(m.name) + '">' +
        '<img src="' + esc(m.file) + '" alt="" loading="lazy"></button>';
    }).join('');
    grid.dataset.built = '1';
  }
  function filterMaskGrid(query) {
    var grid = $('#maskGrid');
    if (!grid) return;
    query = String(query || '').trim().toLowerCase();
    var existing = grid.querySelector('.mask-empty--search');
    if (existing) existing.remove();
    var shown = 0;
    $$('.mask-tile', grid).forEach(function (tile) {
      var hit = !query || (tile.dataset.maskSearch || '').indexOf(query) >= 0;
      tile.hidden = !hit;
      if (hit) shown++;
    });
    if (query && MASKS.length && !shown) {
      var p = document.createElement('p');
      p.className = 'mask-empty mask-empty--search';
      p.textContent = 'No masks match “' + query + '”.';
      grid.appendChild(p);
    }
  }
  function syncMaskPicker() {
    var p = state.profile || {};
    var m = maskById(state.profileMaskDraft);
    if (!m) state.profileMaskDraft = '';
    var input = $('#profileName');
    var liveName = (input && input.value.trim()) || p.display_name || '';
    setAvatarEl($('#profileMaskPreview'), liveName, m ? m.id : null, 'avatar--xl');
    var nameEl = $('#profileMaskName'), noteEl = $('#profileMaskNote');
    if (nameEl) nameEl.textContent = m ? m.name : 'Initial';
    if (noteEl) noteEl.textContent = m ? ((m.rarity || 'Absolver mask') + ' · Shown beside your name in rooms.') : 'Choose an Absolver mask or keep your initial.';
    var initBtn = $('#maskInitialBtn');
    if (initBtn) {
      initBtn.classList.toggle('is-selected', !m);
      initBtn.setAttribute('aria-pressed', String(!m));
    }
    $$('#maskGrid .mask-tile').forEach(function (tile) {
      var on = !!m && tile.dataset.maskId === m.id;
      tile.classList.toggle('is-selected', on);
      tile.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }
  function hideProfileError() { var e = $('#profileError'); e.hidden = true; e.textContent = ''; }
  async function saveProfileFromForm() {
    var name = $('#profileName').value.trim();
    var code = $('#profileFriend').value.trim();
    var region = $('#profileRegion') ? $('#profileRegion').value : '';
    var platform = $('#profilePlatform') ? $('#profilePlatform').value : '';
    var gameMod = $('#profileMod') ? $('#profileMod').value : '';
    if (!name) { showProfileError('Enter a display name.'); return; }
    if (!region) { showProfileError('Choose your region tag.'); return; }
    if (!platform) { showProfileError('Choose your platform tag.'); return; }
    if (!gameMod) { showProfileError('Choose your game mod tag.'); return; }
    showProfileError('');
    var btn = $('#profileSaveBtn');
    if (btn.disabled) return;
    btn.disabled = true;
    var oldText = btn.textContent;
    btn.textContent = 'Saving…';
    try {
      var draftAvatar = maskById(state.profileMaskDraft) ? state.profileMaskDraft : null;
      var data, missingV2 = false, tagsMissing = false;
      try {
        data = await rpc('api_save_profile_v2', {
          p_display_name: name,
          p_friend_code: code || null,
          p_avatar: draftAvatar,
          p_region: region,
          p_platform: platform,
          p_game_mod: gameMod
        });
      } catch (e) {
        if (!isMissingFunction(e)) throw e;
        try {
          data = await rpc('api_save_profile_v2', {
            p_display_name: name,
            p_friend_code: code || null,
            p_avatar: draftAvatar
          });
          tagsMissing = true;
        } catch (e2) {
          if (!isMissingFunction(e2)) throw e2;
          missingV2 = true;
          data = await rpc('api_save_profile', { p_display_name: name, p_friend_code: code || null });
        }
        data = Object.assign({}, data, {
          avatar: draftAvatar,
          region: region,
          platform: platform,
          game_mod: gameMod
        });
      }
      await saveTitleSelection();
      state.profile = data;
      store.set(PROFILE_KEY, JSON.stringify(data));
      state.profileRequired = false;
      updateProfileChrome();
      syncCreateTagSelectors();
      closeDialog('profileDialog');
      if (tagsMissing) toast('Profile saved. Run migration 0011 to store tags and enforce room eligibility.');
      else if (missingV2 && draftAvatar) toast('Profile saved. Run migration 0006 to store mask icons in your profile.');
      else toast('Profile saved.', 'good');
      if (state.route === 'achievements') {
        await Promise.all([loadAchievements(), loadFrames()]);
        renderAchievements();
        renderFrames();
        return;
      }
      if (state.pendingAction) {
        var ok = await consumePendingAction();
        if (ok) return;
      }
      if (state.route === 'lobby' && state.lobbyId) {
        await refreshLobby();
      } else {
        state.route = 'home';
        showView('home');
        renderHome();
        await loadHomeData();
      }
    } catch (e) {
      showProfileError(formatError(e));
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }
  function showProfileError(msg) {
    var e = $('#profileError');
    if (!msg) { e.hidden = true; e.textContent = ''; return; }
    e.textContent = msg; e.hidden = false;
  }

  /* ---------------------------------------------------------------- boot */
  function hideBoot() {
    var b = $('#bootScreen'); if (b) b.hidden = true;
  }
  function showBootError(msg) {
    var b = $('#bootScreen'); if (b) b.hidden = true;
    var e = $('#bootError'); if (e) e.hidden = false;
    var t = $('#bootErrorText'); if (t) t.textContent = msg;
  }
  function readUrlParams() {
    try {
      var params = new URLSearchParams(location.search);
      var join = params.get('join'), claim = params.get('claim');
      if (join && /^[A-Za-z0-9]{6}$/.test(join.trim())) return { type: 'join', code: join.trim().toUpperCase() };
      if (claim && /^[A-Za-z0-9]{6}$/.test(claim.trim())) return { type: 'claim', code: claim.trim().toUpperCase() };
    } catch (e) { /* ignore */ }
    return null;
  }
  async function joinAndEnter(data) {
    if (data && data.seat_name && state.profile && data.seat_name.toLowerCase() !== state.profile.display_name.toLowerCase()) {
      toast('Name already in use — you joined as ' + data.seat_name + '.');
    }
    await enterLobby(data.id);
  }
  async function consumePendingAction() {
    var p = state.pendingAction;
    if (!p) return false;
    state.pendingAction = null;
    try {
      var data;
      if (p.type === 'join') {
        data = await rpc('api_join_session', { p_code: p.code });
        clearUrl();
        await joinAndEnter(data);
      } else {
        data = await rpc('api_claim_invite', { p_invite_code: p.code });
        clearUrl();
        await enterLobby(data.id);
      }
      return state.route === 'lobby';
    } catch (e) {
      clearUrl();
      state.route = 'home';
      showView('home');
      renderHome();
      showHomeNotice(p.type === 'join'
        ? 'Couldn’t join ' + p.code + ': ' + formatError(e)
        : 'Couldn’t claim ' + p.code + ': ' + formatError(e));
      loadHomeData();
      return false;
    }
  }
  async function discoverActiveRoomId() {
    if (state.client && state.user) {
      try {
        var room = await rpc('api_get_active_room', {});
        if (room && room.id) return room.id;
        // The server RPC answered authoritatively: there is no live seated room.
        // Do not trust a stale local room ID in that case.
        return null;
      } catch (e) {
        if (!isMissingFunction(e)) console.warn('Active room lookup failed', e);
      }
    }
    return store.get(ACTIVE_KEY);
  }
  async function tryRestoreLobby() {
    var id = await discoverActiveRoomId();
    if (!id) return false;
    state.lobbyId = id;
    showView('lobby');
    var ok = await refreshLobby({ initial: true });
    if (ok && state.route === 'lobby' && state.session) {
      store.set(ACTIVE_KEY, state.session.id);
      subscribeLobby();
      startPoll();
      setJoinUrl(state.session.code);
      return true;
    }
    return false;
  }
  function isAlreadyInLiveRoomError(e) {
    return /already in (a|another) live session/i.test(formatError(e));
  }
  async function recoverActiveRoomFromConflict(e) {
    if (!isAlreadyInLiveRoomError(e)) return false;
    if (await tryRestoreLobby()) {
      toast('You already have an active room — reopened it.');
      return true;
    }
    return false;
  }
  function activityAutoLeave() {
    if (!state.isActivity || state.activityQuitSent) return;
    if (state.route !== 'lobby' || !state.lobbyId || !state.mySeat || !state.accessToken) return;
    // Closing the Activity counts as leaving: any active match is forfeited server-side.
    state.activityQuitSent = true;
    var url = location.origin + '/sb/rest/v1/rpc/api_quit_activity';
    try {
      fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': cfg.SUPABASE_KEY || '',
          'Authorization': 'Bearer ' + state.accessToken
        },
        body: JSON.stringify({ p_session_id: state.lobbyId }),
        keepalive: true,
        credentials: 'omit'
      }).catch(function () { /* best-effort on close */ });
    } catch (e) { /* ignore */ }
  }
  function syncActivityBarHeight() {
    if (!state.isActivity) return;
    var root = document.documentElement;
    var ua = navigator.userAgent || '';
    var iOS = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    var iOSPhone = /iPhone|iPod/.test(ua);
    var androidPhone = /Android.*Mobile/i.test(ua);
    var touch = false;
    try { touch = window.matchMedia('(hover: none), (pointer: coarse)').matches; } catch (e) { touch = false; }
    var touchPoints = navigator.maxTouchPoints || 0;
    var screenMin = Math.min(window.screen && window.screen.width || 9999, window.screen && window.screen.height || 9999);
    var phoneScreen = screenMin > 0 && screenMin <= 500;
    // Move the bar to the bottom only for phones. Some Discord iOS webviews
    // report desktop-like user agents / pointer media, so also use screen size
    // and touch support instead of relying on the UA alone.
    var bottom = iOSPhone || androidPhone || phoneScreen || (touchPoints > 0 && window.innerWidth <= 1024) || (touch && window.innerWidth <= 640);
    document.body.classList.toggle('activity-bottom-bar', bottom);
    var bar = $('.topbar');
    if (bar && bottom) {
      root.style.setProperty('--activity-bar-h', Math.ceil(bar.getBoundingClientRect().height) + 'px');
    } else {
      root.style.removeProperty('--activity-bar-h');
    }
    if (bottom && (iOS || iOSPhone || androidPhone || phoneScreen || touch)) {
      var portrait = window.innerHeight >= window.innerWidth;
      var cs = getComputedStyle(root);
      var discordTop = parseFloat(cs.getPropertyValue('--discord-safe-area-inset-top')) || 0;
      // Discord's mobile Activity webview can report no safe-area variables;
      // reserve a dark strip behind the status bar / Dynamic Island.
      var isAndroid = /Android/i.test(ua);
      var fallback = isAndroid ? 32 : 59;
      var top = portrait ? Math.max(discordTop, fallback) : discordTop;
      root.style.setProperty('--activity-top-safe', top + 'px');
    } else if (bottom) {
      root.style.setProperty('--activity-top-safe', 'var(--sait)');
    } else {
      root.style.removeProperty('--activity-top-safe');
    }
  }
  function applyActivityView() {
    var on = !!state.isActivity;
    document.body.classList.toggle('is-activity', on);
    document.body.classList.toggle('is-activity-compact', on && !!state.activityCompact);
    var btn = $('#activityViewBtn');
    if (btn) {
      btn.hidden = !on;
      btn.textContent = state.activityCompact ? 'Full site' : 'Compact view';
      btn.title = state.activityCompact ? 'Show the full Match Draw site' : 'Return to the compact Activity view';
    }
    if (on) syncActivityBarHeight();
    else document.body.classList.remove('activity-bottom-bar');
  }
  function richPresenceActivity() {
    var inRoom = !!(state.route === 'lobby' && state.session && state.mySeat);
    if (!inRoom) {
      return { type: 0, state: 'Lurking', details: null };
    }
    var details = 'Queuing for a match';
    if (state.myMatch) details = 'Duking it out';
    else if (state.mySeat.state === 'break') details = 'Taking A break';
    return { type: 0, state: 'In a room', details: details };
  }
  function presenceFailed(sig, err) {
    if (state.presenceSig === sig) state.presenceSig = null;
    if (!state.presenceWarned) {
      state.presenceWarned = true;
      console.warn('Rich Presence update failed', err);
    }
  }
  function syncRichPresence() {
    if (!state.isActivity) return;
    var sdk = window.MATCH_DRAW_DISCORD_SDK;
    if (!sdk || !sdk.commands || typeof sdk.commands.setActivity !== 'function') return;
    var activity = richPresenceActivity();
    var sig = JSON.stringify(activity);
    if (sig === state.presenceSig) return;
    state.presenceSig = sig;
    try {
      var result = sdk.commands.setActivity({ activity: activity });
      if (result && typeof result.catch === 'function') {
        result.catch(function (err) { presenceFailed(sig, err); });
      }
    } catch (err) {
      presenceFailed(sig, err);
    }
  }
  async function boot() {
    if (!window.supabase || !cfg.SUPABASE_URL || !cfg.SUPABASE_KEY) {
      showBootError('Supabase configuration is missing. Check config.js.');
      return;
    }
    try {
      var activity = window.MATCH_DRAW_ACTIVITY_READY ? await window.MATCH_DRAW_ACTIVITY_READY : { active: false };
      var isActivity = !!(activity && activity.active);
      if (isActivity) {
        state.isActivity = true;
        state.activityUser = activity.discordUser || null;
        window.MATCH_DRAW_ACTIVITY_ACTIVE = true;
      }
      applyActivityView();
      syncRichPresence();
      if (isActivity) {
        window.addEventListener('resize', syncActivityBarHeight);
        window.addEventListener('orientationchange', syncActivityBarHeight);
        window.addEventListener('pageshow', syncActivityBarHeight);
        if (window.visualViewport) window.visualViewport.addEventListener('resize', syncActivityBarHeight);
        if (window.ResizeObserver && $('.topbar')) {
          try { new ResizeObserver(syncActivityBarHeight).observe($('.topbar')); } catch (e) { /* ignore */ }
        }
      }
      var supabaseUrl = isActivity && activity.supabaseUrl ? activity.supabaseUrl : cfg.SUPABASE_URL;
      state.client = window.supabase.createClient(supabaseUrl, cfg.SUPABASE_KEY, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
      });
      var session;
      if (isActivity) {
        var verifyRes = await state.client.auth.verifyOtp({ token_hash: activity.tokenHash, type: 'magiclink' });
        if (verifyRes.error) throw verifyRes.error;
        session = verifyRes.data.session;
        if (!session) throw new Error('Discord sign-in did not return a session.');
      } else {
        var sessionRes = await state.client.auth.getSession();
        if (sessionRes.error) throw sessionRes.error;
        session = sessionRes.data.session;
        if (!session) {
          var signRes = await state.client.auth.signInAnonymously();
          if (signRes.error) {
            var hint = /anonymous/i.test(signRes.error.message || '') ? ' Enable anonymous sign-ins in Supabase: Authentication → Providers → Anonymous sign-ins.' : '';
            throw new Error(formatError(signRes.error) + hint);
          }
          session = signRes.data.session;
        }
      }
      state.user = session.user;
      state.accessToken = session.access_token || null;
      var achBtnBoot = $('#achievementsBtn');
      if (achBtnBoot) achBtnBoot.hidden = false;
      if (state.client.auth && state.client.auth.onAuthStateChange) {
        try {
          state.client.auth.onAuthStateChange(function (ev, sess) {
            if (sess && sess.access_token) state.accessToken = sess.access_token;
            if (ev === 'SIGNED_OUT') state.accessToken = null;
          });
        } catch (e) { /* ignore */ }
      }
      await loadProfile();
      await loadMyCosmetics();
      await refreshAdminLink();
      hideBoot();
      state.booted = true;
      state.route = 'home';
      showView('home');
      renderHome();
      updateProfileChrome();
      var pending = readUrlParams();
      if (pending) state.pendingAction = pending;
      if (!state.profile) {
        openProfileDialog({ required: true });
        return;
      }
      if (state.pendingAction) {
        var done = await consumePendingAction();
        if (done) return;
      }
      var restored = await tryRestoreLobby();
      if (restored) return;
      clearUrl();
      await loadHomeData();
    } catch (e) {
      showBootError(formatError(e));
    }
  }

  /* ---------------------------------------------------------------- home */
  function showView(name) {
    state.route = name;
    $('#viewHome').hidden = name !== 'home';
    $('#viewLobby').hidden = name !== 'lobby';
    var achievementsView = document.getElementById('viewAchievements');
    if (achievementsView) achievementsView.hidden = name !== 'achievements';
    if (!$('#bootError').hidden) $('#bootError').hidden = true;
    syncRichPresence();
  }
  function showHomeNotice(msg) {
    var el = $('#homeNotice');
    if (!msg) { el.hidden = true; el.textContent = ''; return; }
    el.textContent = msg; el.hidden = false;
  }
  function myRecord(matches) {
    var wins = 0, losses = 0, played = 0;
    var uid = state.user ? state.user.id : null;
    for (var i = 0; i < matches.length; i++) {
      var m = matches[i];
      if (m.status !== 'completed' || !m.winner_user_id) continue;
      if (m.a_user_id !== uid && m.b_user_id !== uid) continue;
      played++;
      if (m.winner_user_id === uid) wins++; else losses++;
    }
    return { wins: wins, losses: losses, played: played };
  }
  function renderHome() {
    if (!state.user) return;
    updateTopbarSession();
    var strip = $('#homeProfileStrip');
    if (state.profile) {
      var rec = myRecord(state.homeMatches || []);
      var friend = state.profile.friend_code ? 'Friend code saved' : 'No friend code yet';
      strip.hidden = false;
      strip.innerHTML = '<div class="profile-strip-inner">' +
        avatarHtml(state.profile.display_name, 'avatar--lg', state.profile.avatar, state.user.id) +
        '<div class="profile-strip-main"><div class="profile-strip-name-row"><strong>' + esc(state.profile.display_name) + '</strong>' + titleBadgeHtml(state.user.id) + renderPlayerTags(state.profile) + '</div>' +
        '<span class="profile-strip-meta">' + esc(friend) + ' · All-time ' + rec.wins + '–' + rec.losses +
        (rec.played ? ' (' + formatPct(rec.wins, rec.played) + ')' : '') + '</span></div>' +
        '<button type="button" class="btn btn-outline btn-sm" data-action="open-profile">Edit profile</button></div>';
    } else {
      strip.hidden = true; strip.innerHTML = '';
    }
    renderRecent();
    renderPublicRooms();
    updateCreateVisibility();
    syncCreateTagSelectors();
  }
  function updateCreateVisibility() {
    $$('#createVisibility .vis-option').forEach(function (btn) {
      var on = (btn.dataset.public === '1') === !!state.createPublic;
      btn.classList.toggle('is-selected', on);
      btn.setAttribute('aria-pressed', String(on));
    });
    syncCreateTagSelectors();
  }
  function renderPublicRooms() {
    var count = $('#publicRoomsCount'), empty = $('#publicRoomsEmpty'), list = $('#publicRoomsList');
    if (!count || !empty || !list) return;
    var rooms = state.publicRooms || [];
    count.textContent = String(rooms.length);
    if (!rooms.length) {
      empty.hidden = false;
      list.innerHTML = '';
      return;
    }
    empty.hidden = true;
    list.innerHTML = rooms.map(function (r) {
      var meta = [
        'Host ' + esc(r.host_name || 'Host'),
        'First to ' + esc(String(r.first_to || 3)),
        r.mode === 'auto' ? 'Automatic' : 'Manual',
        esc(String(r.ready_count || 0)) + ' ready',
        esc(String(r.player_count || 0)) + ' in room'
      ];
      return '<div class="public-room-row">' +
        '<div class="public-room-main">' +
          '<div class="public-room-name">' + esc(r.name) + ' <span class="code-tag">' + esc(r.code) + '</span>' + renderRoomTags(r) + '</div>' +
          '<div class="public-room-meta">' + meta.map(function (part) { return '<span>' + part + '</span>'; }).join('<span class="dot">·</span>') + '</div>' +
        '</div>' +
        '<div class="public-room-actions">' +
          '<button type="button" class="btn btn-primary btn-sm" data-action="join-public-room" data-room-id="' + esc(r.id) + '">Join</button>' +
        '</div>' +
      '</div>';
    }).join('');
  }
  async function loadPublicRooms() {
    if (!state.client || !state.user || state.publicRoomsLoading) return;
    state.publicRoomsLoading = true;
    try {
      var rows = await rpc('api_list_public_rooms', {});
      state.publicRooms = Array.isArray(rows) ? rows : [];
    } catch (e) {
      if (!isMissingFunction(e)) console.warn('Public rooms load failed', e);
      state.publicRooms = [];
    } finally {
      state.publicRoomsLoading = false;
    }
    renderPublicRooms();
  }
  function renderRecent() {
    var section = $('#recentSection'), host = $('#recentSessions');
    var sessions = state.homeSessions || [];
    if (!sessions.length) { section.hidden = true; host.innerHTML = ''; return; }
    section.hidden = false;
    var uid = state.user.id;
    host.innerHTML = sessions.map(function (s) {
      var matches = (state.homeMatches || []).filter(function (m) { return m.session_id === s.id; });
      var rec = myRecord(matches);
      var live = s.status === 'live';
      return '<div class="recent-item">' +
        '<div class="recent-main"><div class="recent-name">' + esc(s.name) +
        ' <span class="code-tag">' + esc(s.code) + '</span>' +
        ' <span class="status-chip sm ' + (live ? 'st-active' : 'st-completed') + '">' + (live ? 'Live' : 'Ended') + '</span>' +
        (s.host_id === uid ? ' <span class="badge badge-host">Host</span>' : '') + '</div>' +
        '<div class="recent-meta">' + fmtDate(s.created_at) + ' · First to ' + (s.race_to || 3) + ' · You ' + rec.wins + '–' + rec.losses +
        (rec.played ? ' · ' + formatPct(rec.wins, rec.played) + ' win rate' : '') + '</div></div>' +
        '<div class="recent-actions">' +
        (live ? '<button type="button" class="btn btn-primary btn-sm" data-action="home-rejoin" data-code="' + esc(s.code) + '">Open room</button>' : '') +
        '<button type="button" class="btn btn-outline btn-sm" data-action="home-history" data-session-id="' + esc(s.id) + '">History</button></div></div>';
    }).join('');
  }
  async function loadHomeData() {
    if (!state.client || !state.user) return;
    try {
      var sres = await state.client.from('sessions').select('*').order('created_at', { ascending: false }).limit(30);
      if (sres.error) throw normalizeError(sres.error);
      var sessions = sres.data || [];
      var matches = [];
      var ids = sessions.map(function (s) { return s.id; });
      if (ids.length) {
        var mres = await state.client.from('matches').select('*').in('session_id', ids).order('created_at', { ascending: false });
        if (mres.error) throw normalizeError(mres.error);
        matches = mres.data || [];
      }
      state.homeSessions = sessions;
      state.homeMatches = matches;
    } catch (e) {
      // keep whatever we had; only mention on initial home load if empty
      console.warn('Home load failed', e);
    }
    renderHome();
    await loadPublicRooms();
  }
  async function refreshHome() {
    var btn = $('#refreshHomeBtn');
    if (btn) btn.disabled = true;
    try { await loadHomeData(); toast('Sessions refreshed.'); }
    finally { if (btn) btn.disabled = false; }
  }

  /* ---------------------------------------------------------------- lobby data */
  function activeSeats() {
    return state.players.filter(function (p) { return ['pool', 'ready', 'break', 'matched'].indexOf(p.state) >= 0; });
  }
  function invitedSeats() {
    return state.players.filter(function (p) { return p.state === 'invited'; });
  }
  function isHost() {
    return !!(state.session && state.user && state.session.host_id === state.user.id);
  }
  function amSideA(m) { return m && state.user && m.a_user_id === state.user.id; }
  function opponentName(m) {
    if (!m) return '';
    return amSideA(m) ? m.b_name : m.a_name;
  }
  function opponentUserId(m) {
    if (!m) return null;
    return amSideA(m) ? m.b_user_id : m.a_user_id;
  }
  function involvesMe(m) { return m && state.user && (m.a_user_id === state.user.id || m.b_user_id === state.user.id); }
  function matchStatusLabel(s, m) {
    if (s === 'completed' && m && m.forfeit_by) return 'Forfeit';
    return { active: 'Active', disputed: 'Score mismatch', completed: 'Confirmed', voided: 'Voided' }[s] || s;
  }
  function forfeitPlayerName(m) {
    if (!m || !m.forfeit_by) return null;
    if (m.forfeit_by === m.a_user_id) return m.a_name;
    if (m.forfeit_by === m.b_user_id) return m.b_name;
    return 'A player';
  }
  function seatStatusLabel(s) {
    return { pool: 'Not ready', ready: 'Ready', break: 'On break', matched: 'In match', invited: 'Invited', left: 'Left', removed: 'Removed' }[s] || s;
  }
  function mySubmissionFor(m) {
    if (!m) return null;
    return state.submissions.find(function (s) { return s.match_id === m.id && s.user_id === state.user.id; }) || null;
  }
  function otherSubmissionFor(m) {
    if (!m) return null;
    var opp = opponentUserId(m);
    return state.submissions.find(function (s) { return s.match_id === m.id && s.user_id === opp; }) || null;
  }
  function sessionNameFor(sessionId) {
    if (state.session && state.session.id === sessionId) return state.session.name;
    if (state.historySession && state.historySession.session.id === sessionId) return state.historySession.session.name;
    var found = (state.homeSessions || []).find(function (s) { return s.id === sessionId; });
    return found ? found.name : '';
  }

  function stopRealtime() {
    if (state.channel && state.client) {
      try { state.client.removeChannel(state.channel); } catch (e) { /* ignore */ }
    }
    state.channel = null;
    state.online = new Set();
  }
  function stopPoll() {
    if (state.pollTimer) { window.clearInterval(state.pollTimer); state.pollTimer = null; }
    if (state.tickTimer) { window.clearInterval(state.tickTimer); state.tickTimer = null; }
    if (state.refreshTimer) { window.clearTimeout(state.refreshTimer); state.refreshTimer = null; }
  }
  function leaveLobbyLocal() {
    cleanupPing(true);
    stopRealtime();
    stopPoll();
    hideMatchPopup();
    store.remove(ACTIVE_KEY);
    state.lobbyId = null;
    state.lobbyLoaded = false;
    state.session = null;
    state.players = [];
    state.avatars = {};
    state.cosmeticsByUser = {};
    state.matches = [];
    state.submissions = [];
    state.mySeat = null;
    state.myMatch = null;
    state.contact = null;
    state.chatMessages = [];
    state.chatForceScroll = false;
    state.ratingsByUser = {};
    state.selected = new Set();
    state.sideTab = 'standings';
    state.scoreDraft = null;
    state.editingScore = false;
    state.draftMatchId = null;
    state.lastMatchId = null;
    state.refreshSeq++;
    state.resultMatchId = null;
    state.autoTickInFlight = false;
    state.autoTickLast = 0;
    document.title = 'Match Draw — Absolver community matchmaking';
    syncRichPresence();
  }
  function loseLobby(message, kind) {
    leaveLobbyLocal();
    clearUrl();
    showView('home');
    renderHome();
    loadHomeData();
    if (message) toast(message, kind);
  }
  async function enterLobby(sessionId) {
    stopRealtime();
    stopPoll();
    hideMatchPopup();
    state.lobbyId = sessionId;
    state.lobbyLoaded = false;
    state.session = null;
    state.players = [];
    state.avatars = {};
    state.cosmeticsByUser = {};
    state.matches = [];
    state.submissions = [];
    state.mySeat = null;
    state.myMatch = null;
    state.contact = null;
    state.chatMessages = [];
    state.chatForceScroll = false;
    state.ratingsByUser = {};
    state.selected = new Set();
    state.sideTab = 'standings';
    state.scoreDraft = null;
    state.editingScore = false;
    state.draftMatchId = null;
    state.lastMatchId = null;
    state.activityQuitSent = false;
    showView('lobby');
    $('#lobbyLoading').hidden = false;
    $('#lobbyContent').hidden = true;
    updateTopbarSession();
    try { window.scrollTo(0, 0); } catch (e) { /* ignore */ }
    var waited = 0;
    while (state.lobbyRefreshing && waited < 40) {
      await new Promise(function (resolve) { window.setTimeout(resolve, 100); });
      waited++;
    }
    var ok = await refreshLobby({ initial: true });
    if (ok && state.route === 'lobby' && state.session) {
      store.set(ACTIVE_KEY, state.session.id);
      setJoinUrl(state.session.code);
      subscribeLobby();
      startPoll();
    }
  }
  async function refreshLobby(opts) {
    opts = opts || {};
    var sid = state.lobbyId;
    if (!sid || !state.client || !state.user) return false;
    if (state.lobbyRefreshing) {
      state.lobbyRefreshAgain = true;
      if (opts.initial) state.lobbyRefreshAgainInitial = true;
      return new Promise(function (resolve) { state.lobbyRefreshWaiters.push(resolve); });
    }
    state.lobbyRefreshing = true;
    var result = false;
    try {
      var first = await Promise.all([
        state.client.from('sessions').select('*').eq('id', sid).maybeSingle(),
        state.client.from('session_players').select('*').eq('session_id', sid).order('joined_at', { ascending: true }),
        state.client.from('matches').select('*').eq('session_id', sid).order('created_at', { ascending: false }),
        state.client.from('session_messages').select('*').eq('session_id', sid).order('created_at', { ascending: false }).limit(200)
      ]);
      var sres = first[0], pres = first[1], mres = first[2], cres = first[3];
      if (sres.error) throw normalizeError(sres.error);
      if (pres.error) throw normalizeError(pres.error);
      if (mres.error) throw normalizeError(mres.error);
      if (cres.error) throw normalizeError(cres.error);
      if (state.lobbyId !== sid) {
        result = false;
      } else if (!sres.data) {
        loseLobby('This room is no longer available.');
        result = false;
      } else if (sres.data.status === 'ended') {
        loseLobby('This room has ended.', '');
        result = false;
      } else {
        var sess = sres.data;
        var players = pres.data || [];
        var matches = mres.data || [];
        var chatMessages = (cres.data || []).slice().reverse();
        var mySeat = players.find(function (p) {
          return p.user_id === state.user.id && p.state !== 'removed' && p.state !== 'left';
        });
        if (!mySeat) {
          var mine = players.find(function (p) { return p.user_id === state.user.id; });
          if (mine && mine.state === 'left') loseLobby('You left this room.', '');
          else if (mine && mine.state === 'removed') loseLobby('You were removed from this room.', 'error');
          else loseLobby('You are no longer seated in this room.', 'error');
          result = false;
        } else {
          var myMatch = matches.find(function (m) {
            return (m.status === 'active' || m.status === 'disputed') && (m.a_user_id === state.user.id || m.b_user_id === state.user.id);
          }) || null;

          var subsPromise = (async function () {
            var subs = [];
            for (var i = 0; i < matches.length; i += 50) {
              var ids = matches.slice(i, i + 50).map(function (m) { return m.id; });
              var subres = await state.client.from('match_submissions').select('*').in('match_id', ids);
              if (subres.error) throw normalizeError(subres.error);
              subs = subs.concat(subres.data || []);
            }
            return subs;
          })();
          var contactPromise = myMatch
            ? rpc('api_get_match_contact', { p_match_id: myMatch.id }).catch(function () { return null; })
            : Promise.resolve(null);
          var ratingsPromise = sess.host_id === state.user.id
            ? rpc('api_host_get_ratings', { p_session_id: sid }).catch(function () { return []; })
            : Promise.resolve([]);
          var avatarsPromise = state.avatarsUnavailable
            ? Promise.resolve({})
            : rpc('api_get_room_avatars', { p_session_id: sid }).catch(function (e) {
              if (isMissingFunction(e)) state.avatarsUnavailable = true;
              return {};
            });
          var cosmeticsPromise = rpc('api_get_room_cosmetics', { p_session_id: sid }).catch(function (e) {
            if (!isMissingFunction(e)) console.warn('Room cosmetics failed', e);
            return {};
          });
          var extras = await Promise.all([subsPromise, contactPromise, ratingsPromise, avatarsPromise, cosmeticsPromise]);
          if (state.lobbyId !== sid) {
            result = false;
          } else {
            var prevMatch = state.myMatch;
            state.session = sess;
            state.players = players;
            state.matches = matches;
            state.chatMessages = chatMessages;
            state.submissions = extras[0];
            state.avatars = extras[3] && typeof extras[3] === 'object' && !Array.isArray(extras[3]) ? extras[3] : {};
            state.cosmeticsByUser = extras[4] && typeof extras[4] === 'object' && !Array.isArray(extras[4]) ? extras[4] : {};
            state.mySeat = mySeat;
            state.myMatch = myMatch;
            state.contact = extras[1];
            var ratingsMap = {};
            if (sess.host_id === state.user.id && Array.isArray(extras[2])) {
              extras[2].forEach(function (r) {
                if (r && r.user_id) ratingsMap[r.user_id] = r;
              });
            }
            state.ratingsByUser = ratingsMap;
            state.lobbyLoaded = true;

            var mid = myMatch ? myMatch.id : null;
            if (state.draftMatchId !== mid) {
              cleanupPing(true);
              state.draftMatchId = mid;
              state.scoreDraft = null;
              state.editingScore = false;
            }
            if (state.pingResult && state.pingResult.matchId !== mid) state.pingResult = null;
            if (!myMatch) { state.scoreDraft = null; state.editingScore = false; }

            var readyIds = new Set(players.filter(function (p) { return p.state === 'ready'; }).map(function (p) { return p.id; }));
            Array.from(state.selected).forEach(function (id) { if (!readyIds.has(id)) state.selected.delete(id); });

            if (!opts.initial) {
              if (myMatch) {
                if (!prevMatch || prevMatch.id !== myMatch.id) {
                  showMatchPopup(opponentName(myMatch));
                  playMatchPing();
                } else if (prevMatch.status !== myMatch.status && myMatch.status === 'disputed') {
                  toast('Opponent submitted a different score. Check both entries.', 'error');
                }
              } else if (prevMatch) {
                hideMatchPopup();
                var oldMatch = matches.find(function (m) { return m.id === prevMatch.id; });
                if (oldMatch && oldMatch.status === 'completed') {
                  var iWon = oldMatch.winner_user_id === state.user.id;
                  toast('Score confirmed · ' + (iWon ? 'you win.' : 'opponent wins.'), 'good');
                } else if (oldMatch && oldMatch.status === 'voided') {
                  toast('Match voided.');
                }
              }
            }
            state.lastMatchId = mid;

            matches.forEach(function (m) { state.matchLookup.set(m.id, m); });
            renderLobby();
            result = true;
          }
        }
      }
    } catch (e) {
      if (opts.initial) {
        loseLobby('Couldn’t load this room: ' + formatError(e), 'error');
      } else {
        console.warn('Lobby refresh failed', e);
      }
      result = false;
    } finally {
      state.lobbyRefreshing = false;
    }
    var finalResult = result;
    if (state.lobbyRefreshAgain) {
      state.lobbyRefreshAgain = false;
      var againInitial = state.lobbyRefreshAgainInitial;
      state.lobbyRefreshAgainInitial = false;
      if (state.route === 'lobby' && state.lobbyId === sid && state.user) {
        finalResult = await refreshLobby({ initial: againInitial, silent: !againInitial });
      }
    }
    var waiters = state.lobbyRefreshWaiters;
    state.lobbyRefreshWaiters = [];
    waiters.forEach(function (resolve) { resolve(finalResult); });
    return finalResult;
  }
  function scheduleRefresh() {
    if (state.refreshTimer) window.clearTimeout(state.refreshTimer);
    state.refreshTimer = window.setTimeout(function () {
      state.refreshTimer = null;
      if (state.route === 'lobby' && state.lobbyId) refreshLobby({ silent: true });
    }, 160);
  }
  function subscribeLobby() {
    stopRealtime();
    var sid = state.lobbyId, uid = state.user.id;
    if (!sid || !state.client) return;
    var channel = state.client.channel('lobby:' + sid, { config: { presence: { key: uid } } });
    channel
      .on('postgres_changes', { event: '*', schema: 'public', table: 'sessions', filter: 'id=eq.' + sid }, scheduleRefresh)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'session_players', filter: 'session_id=eq.' + sid }, scheduleRefresh)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'matches', filter: 'session_id=eq.' + sid }, scheduleRefresh)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'session_messages', filter: 'session_id=eq.' + sid }, scheduleRefresh)
      .on('broadcast', { event: 'rtc-signal' }, function (msg) {
        if (msg && msg.payload) handleRtcSignal(msg.payload);
      })
      .on('presence', { event: 'sync' }, function () {
        try {
          var st = channel.presenceState() || {};
          state.online = new Set(Object.keys(st));
        } catch (e) { /* ignore */ }
        renderOnlineOnly();
      })
      .subscribe(function (status) {
        if (status === 'SUBSCRIBED') {
          try {
            channel.track({ user_id: uid, name: state.profile ? state.profile.display_name : '' }).catch(function () {});
          } catch (e) { /* ignore */ }
          refreshLobby({ silent: true });
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          console.warn('Realtime channel status:', status);
        }
      });
    state.channel = channel;
  }
  function startPoll() {
    stopPoll();
    state.pollTimer = window.setInterval(function () {
      if (state.route === 'lobby' && state.lobbyId && document.visibilityState === 'visible') {
        refreshLobby({ silent: true });
      }
    }, 12000);
    state.tickTimer = window.setInterval(function () {
      if (state.route === 'lobby' && state.session && document.visibilityState === 'visible') {
        updateAutoCountdowns();
        updateFloorElapsed();
        maybeAutoTick();
      }
    }, 500);
  }
  function renderOnlineOnly() {
    var el = document.getElementById('onlineCount');
    if (el) el.textContent = Math.max(state.online.size, 1) + ' online';
  }
  function updateTopbarSession() {
    var host = $('#topbarSession');
    if (!host) return;
    if (state.route !== 'lobby' || !state.session) {
      host.hidden = true; host.innerHTML = '';
      return;
    }
    var s = state.session;
    host.hidden = false;
    var target = 'First to ' + (s.race_to || 3);
    host.innerHTML =
      '<div class="session-title-wrap">' +
        '<span class="session-title" title="' + esc(s.name) + '">' + esc(s.name) + '</span>' +
        '<span class="session-code" title="Room code">' + esc(s.code) + '</span>' +
        '<span class="target-pill">' + esc(target) + '</span>' +
        '<button type="button" class="icon-chip" data-action="copy-code">Copy code</button>' +
        '<button type="button" class="icon-chip" data-action="copy-link">Copy link</button>' +
      '</div>' +
      '<span class="session-meta"><span class="live-dot"></span><span class="online-count" id="onlineCount">' + Math.max(state.online.size, 1) + ' online</span>' +
        '<span class="meta-dot">·</span><span' + (s.matchmaking_mode === 'auto' ? ' data-auto-countdown' : '') + '>' + (s.matchmaking_mode === 'auto' ? esc(autoCountdownLabel()) : 'Manual pairing') + '</span></span>';
    updateAutoCountdowns();
    syncActivityBarHeight();
  }

  /* ---------------------------------------------------------------- lobby rendering */
  function activeMatchList() {
    return state.matches.filter(function (m) { return m.status === 'active' || m.status === 'disputed'; });
  }
  function autoCountdownLabel() {
    var s = state.session;
    if (!s || s.matchmaking_mode !== 'auto') return 'Automatic';
    var readyCount = state.players.filter(function (p) { return p.state === 'ready'; }).length;
    if (readyCount < 2) return 'Automatic · ' + readyCount + ' ready';
    if (!s.auto_pair_at) return 'Pairing soon…';
    var ms = new Date(s.auto_pair_at).getTime() - Date.now();
    if (ms <= 0) return 'Pairing now…';
    return 'Pairing in ' + Math.max(1, Math.ceil(ms / 1000)) + 's · ' + readyCount + ' ready';
  }
  function autoClockModel() {
    var s = state.session, seat = state.mySeat;
    var readyCount = state.players.filter(function (p) { return p.state === 'ready'; }).length;
    if (!s) return { mode: 'idle', kicker: 'Pairing', note: 'Waiting for a match', sub: 'Ready up to join', secs: null, pct: 0 };
    if (s.matchmaking_mode !== 'auto') {
      var notReady = seat && seat.state !== 'ready';
      return {
        mode: 'manual', kicker: 'Manual pairing',
        note: notReady ? (seat && seat.state === 'break' ? 'On a break' : 'Not in queue') : 'Waiting for the host',
        sub: notReady ? 'Press Ready when you are' : readyCount + ' ready',
        secs: null, pct: 0
      };
    }
    if (!seat || seat.state !== 'ready') {
      var onBreak = seat && seat.state === 'break', matched = seat && seat.state === 'matched';
      return {
        mode: 'idle', kicker: 'Auto queue',
        note: matched ? 'In a match' : (onBreak ? 'On a break' : 'Not in queue'),
        sub: matched ? 'Finish your match first' : 'Ready up to join the queue',
        secs: null, pct: 0
      };
    }
    if (readyCount < 2 || !s.auto_pair_at) {
      return { mode: 'waiting', kicker: 'Queued', note: 'Waiting for a match', sub: readyCount < 2 ? readyCount + ' / 2 ready' : readyCount + ' ready', secs: null, pct: 0 };
    }
    var ms = new Date(s.auto_pair_at).getTime() - Date.now();
    if (ms <= 0) {
      return { mode: 'now', kicker: 'Queued', note: 'Pairing now…', sub: readyCount + ' ready', secs: 0, pct: 100 };
    }
    var windowMs = 12000;
    var secs = Math.max(1, Math.ceil(ms / 1000));
    return {
      mode: 'countdown', kicker: 'Next pairing', note: 'Waiting for a match', sub: readyCount + ' ready',
      secs: secs, pct: Math.max(0, Math.min(100, (ms / windowMs) * 100))
    };
  }
  function stationClockHtml() {
    return '<div class="station-clock station-clock--idle" id="stationClock" role="timer" aria-live="off" aria-label="Pairing status">' +
      '<span class="station-clock-kicker">Queued</span>' +
      '<div class="station-clock-display">' +
        '<span class="station-idle-mark" aria-hidden="true"><svg viewBox="0 0 40 40" width="42" height="42"><path d="M20 4 34.5 20 20 36 5.5 20Z" fill="none" stroke="currentColor" stroke-width="2"/><path d="M20 12 27.5 20 20 28 12.5 20Z" fill="none" stroke="currentColor" stroke-width="1.4" opacity=".65"/></svg></span>' +
        '<div class="diamond-loader" aria-hidden="true"><i></i><i></i><i></i></div>' +
        '<span class="station-clock-num"></span><span class="station-clock-unit">secs</span>' +
      '</div>' +
      '<span class="station-clock-track" aria-hidden="true"><span class="station-clock-bar"></span></span>' +
      '<strong class="station-clock-note">Waiting for a match</strong>' +
      '<span class="station-clock-sub">Ready up to join</span>' +
    '</div>';
  }
  function updateStationClock() {
    var el = $('#stationClock');
    if (!el || !state.session) return;
    var m = autoClockModel();
    var urgent = m.mode === 'countdown' && m.secs <= 3;
    el.className = 'station-clock station-clock--' + m.mode + (urgent ? ' is-urgent' : '');
    var k = $('.station-clock-kicker', el); if (k) k.textContent = m.kicker;
    var num = $('.station-clock-num', el); if (num) num.textContent = m.mode === 'countdown' ? String(m.secs) : '';
    var unit = $('.station-clock-unit', el); if (unit) unit.textContent = m.mode === 'countdown' ? (m.secs === 1 ? 'sec' : 'secs') : '';
    var bar = $('.station-clock-bar', el); if (bar) bar.style.width = (m.mode === 'countdown' ? m.pct.toFixed(1) : (m.mode === 'now' ? '100' : '0')) + '%';
    var note = $('.station-clock-note', el); if (note) note.textContent = m.note;
    var sub = $('.station-clock-sub', el); if (sub) sub.textContent = m.sub;
    el.setAttribute('aria-label', [m.kicker, m.mode === 'countdown' ? m.secs + ' seconds' : m.note, m.sub].join(' · '));
  }
  function updateAutoCountdowns() {
    var label = autoCountdownLabel();
    $$('[data-auto-countdown]').forEach(function (el) { el.textContent = label; });
    updateStationClock();
  }
  function maybeAutoTick() {
    var s = state.session;
    if (!s || s.matchmaking_mode !== 'auto' || state.route !== 'lobby' || state.autoTickInFlight) return;
    var readyCount = state.players.filter(function (p) { return p.state === 'ready'; }).length;
    if (readyCount < 2) return;
    var now = Date.now();
    var deadline = s.auto_pair_at ? new Date(s.auto_pair_at).getTime() : null;
    if (deadline !== null && deadline > now + 50) return;
    if (now - state.autoTickLast < 1000) return;
    state.autoTickLast = now;
    state.autoTickInFlight = true;
    rpc('api_auto_tick', { p_session_id: state.lobbyId }).then(function (data) {
      state.autoTickInFlight = false;
      if (state.route !== 'lobby' || !data) return;
      var newAt = data.auto_pair_at ? new Date(data.auto_pair_at).getTime() : null;
      if (data.paired > 0 || newAt !== deadline || (deadline === null && newAt !== null)) {
        refreshLobby({ silent: true });
      }
    }).catch(function () {
      state.autoTickInFlight = false;
    });
  }
  function renderHostStrip() {
    if (!isHost()) return '';
    var mode = state.session.matchmaking_mode;
    var readyCount = state.players.filter(function (p) { return p.state === 'ready'; }).length;
    var selCount = state.selected.size;
    var isPublic = !!state.session.is_public;
    var roomRegion = state.session.region || 'ALL';
    var allowCross = !!state.session.allow_cross_region;
    var crossButton = roomRegion === 'ALL' ? '' : '<div class="mode-switch"><span class="host-label">Cross-region</span>' +
      '<button type="button" class="vis-host-btn' + (allowCross ? ' is-public' : '') + '" data-action="toggle-cross-region" aria-pressed="' + allowCross + '" title="' + (allowCross ? 'Cross-region play is on. Players from other regions can ready up in this room. Click to turn off.' : 'Cross-region play is off. Only ' + esc(roomRegion) + ' players can ready up. Click to allow other regions.') + '">' +
      '<span>' + (allowCross ? 'On' : 'Off') + '</span></button></div>';
    var visButton = '<div class="mode-switch"><span class="host-label">Visibility</span>' +
      '<button type="button" class="vis-host-btn' + (isPublic ? ' is-public' : '') + '" data-action="toggle-visibility" aria-pressed="' + isPublic + '" title="' + (isPublic ? 'Public — visible on the home page. Click to make private.' : 'Private — only people with the code or invite can join. Click to make public.') + '">' +
      (isPublic ? EYE_SVG : EYE_OFF_SVG) + '<span>' + (isPublic ? 'Public' : 'Private') + '</span></button></div>';
    var modeButtons = '';
    var optionsRow = '';
    if (mode === 'manual') {
      modeButtons =
        '<button type="button" class="btn btn-gold btn-sm" data-action="pair-selected"' + (selCount !== 2 ? ' disabled' : '') + '>Pair selected' + (selCount ? ' (' + selCount + '/2)' : '') + '</button>';
    } else {
      modeButtons =
        '<span class="auto-note" data-auto-countdown>' + esc(autoCountdownLabel()) + '</span>' +
        '<button type="button" class="btn btn-gold btn-sm" data-action="pair-now"' + (readyCount < 2 ? ' disabled' : '') + '>Pair now</button>';
      var preferNew = !!state.session.prefer_new_opponents;
      var balanceElo = !!state.session.balance_elo;
      var optHelp = preferNew && balanceElo
        ? 'Fresh matchups first; hidden Elo breaks ties.'
        : preferNew
          ? 'Avoid rematches and favour players with fewer games.'
          : balanceElo
            ? 'Pair closest hidden ratings; new opponents are not prioritised.'
            : 'Oldest Ready players are paired first.';
      optionsRow = '<div class="host-options-row">' +
        '<span class="host-label">Pairing logic</span>' +
        '<button type="button" class="opt-chip' + (preferNew ? ' is-on' : '') + '" data-action="toggle-option" data-option="prefer_new" aria-pressed="' + preferNew + '">' + (preferNew ? '✓ ' : '') + 'New opponents first</button>' +
        '<button type="button" class="opt-chip' + (balanceElo ? ' is-on' : '') + '" data-action="toggle-option" data-option="balance_elo" aria-pressed="' + balanceElo + '">' + (balanceElo ? '✓ ' : '') + 'Balance by hidden Elo</button>' +
        '<span class="host-options-help">' + esc(optHelp) + '</span>' +
      '</div>';
    }
    return '<section class="host-strip" aria-label="Host controls">' +
      '<div class="host-strip-head"><div><p class="host-kicker">Host controls</p><h2>' + (mode === 'manual' ? 'Manual pairing' : 'Automatic queue') + '</h2></div><div class="host-head-tags">' + renderRoomTags(state.session) + '<span class="host-pill">Host</span></div></div>' +
      '<div class="host-row">' +
        '<div class="mode-switch"><span class="host-label">Matching</span><div class="seg-dark" role="group" aria-label="Matchmaking mode">' +
          '<button type="button" class="seg-btn' + (mode === 'manual' ? ' is-active' : '') + '" data-action="set-mode" data-mode="manual" aria-pressed="' + (mode === 'manual') + '">Manual</button>' +
          '<button type="button" class="seg-btn' + (mode === 'auto' ? ' is-active' : '') + '" data-action="set-mode" data-mode="auto" aria-pressed="' + (mode === 'auto') + '">Automatic</button>' +
        '</div></div>' +
        visButton +
        crossButton +
        '<p class="host-mode-help">' + (mode === 'manual' ? 'Select two Ready players, then pair them.' : 'Ready players join the queue, then pair when the timer ends.') + '</p>' +
        '<div class="host-actions">' +
          '<button type="button" class="btn btn-olight btn-sm" data-action="open-invite">+ Add player</button>' +
          modeButtons +
          '<button type="button" class="btn btn-danger btn-sm" data-action="end-session">End room</button>' +
        '</div>' +
      '</div>' + optionsRow + '</section>';
  }
  function friendInlineHtml() {
    var p = state.profile;
    if (p && p.friend_code) {
      return '<span class="friend-inline"><span class="friend-label">Your friend code</span>' +
        '<code class="friend-code">' + esc(p.friend_code) + '</code>' +
        '<button type="button" class="btn-inline-link" data-action="copy-friend">Copy</button></span>';
    }
    return '<span class="friend-inline friend-inline--empty"><span class="friend-label">Friend code</span>' +
      '<button type="button" class="btn-inline-link" data-action="open-profile">Add your Steam friend code</button></span>';
  }
  function renderYourStation() {
    if (state.myMatch) return renderMatchFocus();
    var seat = state.mySeat;
    var mode = state.session.matchmaking_mode;
    var s = seat.state;
    var title, copy;
    if (s === 'ready') {
      title = 'Ready to play';
      copy = mode === 'auto' ? 'You are in the queue. Pairing runs when the countdown ends.' : 'You are on the Ready list. The host will pair Ready players by hand.';
    } else if (s === 'break') {
      title = 'On a break';
      copy = 'You will not be matched until you return to the pool.';
    } else {
      title = 'Not ready yet';
      copy = mode === 'auto' ? 'Press Ready to join the queue. Ready players are paired when the countdown ends.' : 'Press Ready when you want the host to pair you.';
    }
    var mismatch = tagMismatchReason();
    var notice = mismatch
      ? '<div class="tag-notice"><span>' + esc(mismatch) + '</span>' +
        '<button type="button" class="btn btn-outline btn-sm" data-action="open-profile">Change tags</button></div>'
      : '';
    var actions = '';
    if (s === 'break') {
      actions = '<button type="button" class="btn btn-outline" data-action="set-break" data-break="0"' + (mismatch ? ' disabled' : '') + '>I’m back</button>';
    } else {
      actions =
        (s === 'ready'
          ? '<button type="button" class="btn btn-outline" data-action="set-ready" data-ready="0">Cancel ready</button>'
          : '<button type="button" class="btn btn-ready" data-action="set-ready" data-ready="1"' + (mismatch ? ' disabled' : '') + '>Ready up</button>') +
        '<button type="button" class="btn btn-ghost" data-action="set-break" data-break="1">Take a break</button>';
    }
    return '<section class="card lobby-card station-card station-card--' + esc(s) + '">' +
      '<div class="station-layout">' +
        '<div class="station-main">' +
          '<div class="station-head"><div><p class="eyebrow-small">Your status</p><h2>' + title + '</h2></div>' +
          '<span class="status-chip st-' + esc(s) + '">' + esc(seatStatusLabel(s)) + '</span></div>' +
          '<p class="station-copy">' + copy + '</p>' +
          '<div class="station-room-line"><span class="field-label">Room tags</span>' + renderRoomTags(state.session) + '</div>' +
          notice +
          '<div class="station-actions">' + actions + '</div>' +
          '<div class="station-foot">' + friendInlineHtml() +
            (isHost() ? '' : '<button type="button" class="btn btn-danger btn-sm" data-action="leave-session">Leave room</button>') +
          '</div>' +
        '</div>' +
        stationClockHtml() +
      '</div></section>';
  }
  function currentScoreDraft(m, sub) {
    if (state.scoreDraft && state.scoreDraft.matchId === m.id) return state.scoreDraft;
    return { matchId: m.id, for: sub ? String(sub.score_for) : '', opp: sub ? String(sub.score_against) : '' };
  }
  function renderScoreForm(m, sub, disputed) {
    var draft = currentScoreDraft(m, sub);
    var race = state.session.race_to;
    var editingExisting = !!sub && !disputed;
    var btnLabel = disputed ? 'Resubmit score' : (editingExisting ? 'Update score' : 'Submit score');
    return '<form class="score-form" id="scoreForm" data-match-id="' + esc(m.id) + '" novalidate>' +
      '<p class="score-title">' + (disputed ? 'Resubmit the agreed score' : (editingExisting ? 'Edit your score' : 'Submit the result')) + '</p>' +
      '<div class="score-inputs">' +
        '<label class="score-field"><span>Your score</span><input id="scoreFor" type="number" min="0" max="99" step="1" inputmode="numeric" autocomplete="off" value="' + esc(draft.for) + '" aria-label="Your score"></label>' +
        '<span class="score-dash" aria-hidden="true">–</span>' +
        '<label class="score-field"><span>' + esc(opponentName(m)) + '’s score</span><input id="scoreOpp" type="number" min="0" max="99" step="1" inputmode="numeric" autocomplete="off" value="' + esc(draft.opp) + '" aria-label="' + esc(opponentName(m)) + '’s score"></label>' +
      '</div>' +
      '<p class="score-hint">First to ' + race + '. Winning entry: ' + race + '–0, ' + race + '–1 or ' + race + '–2.</p>' +
      '<div class="score-actions"><button type="submit" class="btn btn-ink" id="scoreSubmitBtn">' + btnLabel + '</button>' +
        (editingExisting && state.editingScore ? '<button type="button" class="btn btn-ghost btn-sm" data-action="cancel-edit-score">Cancel</button>' : '') +
      '</div></form>';
  }
  function renderMatchFocus() {
    var m = state.myMatch;
    var sub = mySubmissionFor(m);
    var oppSub = otherSubmissionFor(m);
    var oppName = opponentName(m);
    var disputed = m.status === 'disputed';
    var contact = state.contact;
    var contactHtml;
    if (contact && contact.friend_code) {
      contactHtml = '<span class="field-label">' + esc(oppName) + '’s Steam friend code</span>' +
        '<div class="contact-code-row"><code class="contact-code">' + esc(contact.friend_code) + '</code>' +
        '<button type="button" class="btn btn-outline btn-sm" data-action="copy-opponent-code" data-code="' + esc(contact.friend_code) + '">Copy</button></div>' +
        '<p class="match-help">Add them on Steam, then host the match.</p>';
    } else if (contact && contact.friend_code_saved === false) {
      contactHtml = '<span class="field-label">' + esc(oppName) + '’s Steam friend code</span>' +
        '<p class="match-missing">' + esc(oppName) + ' hasn’t saved a friend code yet.</p>' +
        '<p class="match-help">You can still arrange the match in chat. They can add it under Profile.</p>';
    } else {
      contactHtml = '<span class="field-label">Steam friend code</span><p class="match-help">Couldn’t load the friend code right now. Refresh in a moment.</p>';
    }

    var scoreHtml;
    if (disputed) {
      var claimsHtml = '';
      if (sub && oppSub) {
        claimsHtml = '<div class="claim-grid">' +
          '<div><span class="claim-label">Your entry</span><strong>You ' + sub.score_for + ' – ' + sub.score_against + ' ' + esc(oppName) + '</strong></div>' +
          '<div><span class="claim-label">' + esc(oppName) + '’s entry</span><strong>You ' + oppSub.score_against + ' – ' + oppSub.score_for + ' ' + esc(oppName) + '</strong></div>' +
          '</div>';
      } else {
        claimsHtml = '<p class="score-hint">Both players have submitted different scores.</p>';
      }
      scoreHtml = '<div class="dispute-box"><p class="score-title">Scores don’t match</p>' + claimsHtml +
        '<p class="score-hint">Agree on the real result, correct your entry below and resubmit.</p></div>' +
        renderScoreForm(m, sub, true);
    } else if (sub && !state.editingScore) {
      scoreHtml = '<div class="score-submitted"><p class="score-title">Score submitted</p>' +
        '<div class="submitted-line"><span class="you">You ' + sub.score_for + '</span><span class="score-dash">–</span><span>' + sub.score_against + ' ' + esc(oppName) + '</span></div>' +
        '<p class="score-hint">Waiting for ' + esc(oppName) + ' to submit their score.</p>' +
        '<div class="score-actions"><button type="button" class="btn btn-outline btn-sm" data-action="edit-score">Edit score</button></div></div>';
    } else {
      scoreHtml = renderScoreForm(m, sub, false);
    }

    var raceTo = state.session.race_to || 3;
    return '<section class="card lobby-card match-focus' + (disputed ? ' is-disputed' : '') + '">' +
      '<div class="match-head"><div><p class="eyebrow-small">Your match</p>' +
        '<div class="match-title-row">' + avatarHtml(oppName, '', avatarFor(opponentUserId(m)), opponentUserId(m)) +
        '<h2><span class="player-name">You</span>' + titleBadgeHtml(state.user.id) + ' <span class="vs-small">vs</span> <span class="player-name">' + esc(oppName) + '</span>' + titleBadgeHtml(opponentUserId(m)) + '</h2></div></div>' +
        '<div class="match-badges"><span class="target-pill target-pill--light">First to ' + esc(String(raceTo)) + '</span>' +
        '<span class="status-chip st-' + esc(m.status) + '">' + esc(matchStatusLabel(m.status, m)) + '</span></div></div>' +
      '<div class="match-body">' +
        '<div class="match-side-card">' + contactHtml + '<div class="ping-panel" id="pingPanel">' + pingPanelHtml() + '</div></div>' +
        '<div class="score-zone">' + scoreHtml + '</div>' +
      '</div>' +
      '<div class="match-foot">' +
        (isHost()
          ? '<button type="button" class="btn btn-outline btn-sm" data-action="host-result" data-match-id="' + esc(m.id) + '">' + (disputed ? 'Confirm result' : 'Set result') + '</button>' +
            '<button type="button" class="btn btn-danger-soft btn-sm" data-action="void-match" data-match-id="' + esc(m.id) + '">Void match</button>'
          : '<button type="button" class="btn btn-danger btn-sm" data-action="leave-session">Forfeit &amp; leave</button>') +
      '</div>' +
      '</section>';
  }
  function renderFloor() {
    var active = activeMatchList();
    if (!active.length) return '<p class="empty-line">No active matches right now.</p>';
    return '<div class="floor-list">' + active.map(function (m) {
      return '<div class="floor-row">' +
        '<div class="floor-main"><div class="floor-players"><span class="player-name">' + esc(m.a_name) + '</span>' + titleBadgeHtml(m.a_user_id) +
          (m.a_user_id === state.user.id ? ' <span class="badge badge-you">You</span>' : '') +
          (eloChip(m.a_user_id) ? ' ' + eloChip(m.a_user_id) : '') +
          ' <span class="vs-small">vs</span> <span class="player-name">' + esc(m.b_name) + '</span>' + titleBadgeHtml(m.b_user_id) +
          (m.b_user_id === state.user.id ? ' <span class="badge badge-you">You</span>' : '') +
          (eloChip(m.b_user_id) ? ' ' + eloChip(m.b_user_id) : '') + '</div>' +
          '<div class="floor-meta"><span class="status-chip sm st-' + esc(m.status) + '">' + esc(matchStatusLabel(m.status, m)) + '</span>' +
          '<span class="time-text">Started ' + esc(fmtTime(m.created_at)) + '</span>' +
          '<span class="time-text floor-elapsed" data-elapsed-since="' + esc(m.created_at || '') + '">Elapsed ' + esc(formatElapsed(m.created_at)) + '</span></div></div>' +
        '<div class="floor-side"><button type="button" class="btn-mini" data-action="open-match" data-match-id="' + esc(m.id) + '">Details</button>' +
          (isHost() ? '<button type="button" class="btn-mini danger" data-action="void-match" data-match-id="' + esc(m.id) + '">Void</button>' : '') +
        '</div></div>';
    }).join('') + '</div>';
  }
  function eloChip(userId) {
    if (!isHost() || !userId) return '';
    var r = state.ratingsByUser && state.ratingsByUser[userId];
    if (!r) return '';
    var val = Math.round(Number(r.rating));
    if (!isFinite(val)) val = 1000;
    var tip = 'Hidden Elo · ' + r.played + (r.played === 1 ? ' match' : ' matches') + ' · ' + r.wins + 'W ' + r.losses + 'L (host only)';
    return '<span class="elo-chip" title="' + esc(tip) + '">Elo ' + val + '</span>';
  }
  function renderSeatRow(p, kind) {
    var self = p.user_id === state.user.id;
    var hostSeat = p.user_id === state.session.host_id;
    var badges = (hostSeat ? ' <span class="badge badge-host">Host</span>' : '') + (self ? ' <span class="badge badge-you">You</span>' : '');
    var actions = [];
    if (isHost()) {
      if (kind === 'invited') {
        actions.push('<span class="invite-chip">' + esc(p.invite_code || '') + '</span>');
        actions.push('<button type="button" class="btn-mini" data-action="copy-invite-code" data-code="' + esc(p.invite_code || '') + '">Copy code</button>');
        actions.push('<button type="button" class="btn-mini" data-action="copy-invite-link" data-code="' + esc(p.invite_code || '') + '">Copy link</button>');
        actions.push('<button type="button" class="btn-mini danger" data-action="remove-player" data-player-id="' + esc(p.id) + '" data-name="' + esc(p.display_name) + '">Remove</button>');
      } else {
        if (state.session.matchmaking_mode === 'manual' && p.state === 'ready') {
          var sel = state.selected.has(p.id);
          actions.push('<button type="button" class="btn-mini' + (sel ? ' is-selected' : '') + '" data-action="toggle-select" data-player-id="' + esc(p.id) + '" aria-pressed="' + sel + '">' + (sel ? 'Selected' : 'Select') + '</button>');
        }
        if (!self) {
          if (p.state === 'pool' || p.state === 'ready') actions.push('<button type="button" class="btn-mini" data-action="break-player" data-player-id="' + esc(p.id) + '">Break</button>');
          if (p.state === 'break') actions.push('<button type="button" class="btn-mini" data-action="return-player" data-player-id="' + esc(p.id) + '">Return</button>');
          if (p.user_id) actions.push('<button type="button" class="btn-mini" data-action="make-host" data-player-id="' + esc(p.id) + '" data-name="' + esc(p.display_name) + '">Make host</button>');
          actions.push('<button type="button" class="btn-mini danger" data-action="remove-player" data-player-id="' + esc(p.id) + '" data-name="' + esc(p.display_name) + '" data-matched="' + (p.state === 'matched' ? '1' : '0') + '">Remove</button>');
        }
      }
    }
    var av = kind === 'invited' ? '<span class="avatar avatar--sm avatar--dashed" aria-hidden="true">?</span>' : avatarHtml(p.display_name, 'avatar--sm', avatarFor(p.user_id), p.user_id);
    return '<div class="seat-row">' + av +
      '<div class="seat-main"><span class="seat-name">' + esc(p.display_name) + '</span>' + (kind === 'invited' ? '' : titleBadgeHtml(p.user_id)) + (kind === 'invited' ? '' : renderPlayerTags(p)) + badges + eloChip(p.user_id) + '</div>' +
      (actions.length ? '<div class="seat-actions">' + actions.join('') + '</div>' : '') +
      '</div>';
  }
  function renderSeatGroup(kind, title, seats, opts) {
    opts = opts || {};
    if (opts.hideEmpty && !seats.length) return '';
    var body = seats.length ? seats.map(function (p) { return renderSeatRow(p, kind); }).join('') :
      (opts.empty ? '<p class="empty-line">' + esc(opts.empty) + '</p>' : '');
    return '<section class="seat-group seat-group--' + kind + '">' +
      '<div class="seat-group-head"><h3><span class="status-dot st-' + kind + '"></span>' + esc(title) + ' <span class="group-count">' + seats.length + '</span></h3>' +
      (opts.hint ? '<span class="group-hint">' + esc(opts.hint) + '</span>' : '') + '</div>' +
      '<div class="seat-list">' + body + '</div></section>';
  }
  function renderPeople() {
    var all = activeSeats();
    var ready = all.filter(function (p) { return p.state === 'ready'; }).sort(function (a, b) {
      return String(a.ready_at || '').localeCompare(String(b.ready_at || ''));
    });
    var pool = all.filter(function (p) { return p.state === 'pool'; }).sort(function (a, b) {
      return String(a.joined_at || '').localeCompare(String(b.joined_at || ''));
    });
    var brk = all.filter(function (p) { return p.state === 'break'; }).sort(function (a, b) {
      return String(a.updated_at || '').localeCompare(String(b.updated_at || ''));
    });
    var html = '';
    html += renderSeatGroup('ready', 'Ready', ready, {
      empty: 'No one is ready yet.',
      hint: isHost() && state.session.matchmaking_mode === 'manual' ? 'Select two to pair manually' : ''
    });
    html += renderSeatGroup('pool', 'Pool', pool, { empty: 'No one is waiting in the pool.' });
    html += renderSeatGroup('break', 'Breakroom', brk, { empty: 'Breakroom is empty.' });
    if (isHost()) {
      html += renderSeatGroup('invited', 'Invites', invitedSeats().sort(function (a, b) {
        return String(a.joined_at || '').localeCompare(String(b.joined_at || ''));
      }), { empty: 'No open invites.', hideEmpty: false });
    }
    return html;
  }
  function computeStandings(seats, matches) {
    var stats = new Map();
    function ensure(uid, name) {
      if (!uid) return null;
      if (!stats.has(uid)) stats.set(uid, { user_id: uid, name: name, wins: 0, losses: 0, played: 0 });
      return stats.get(uid);
    }
    (seats || []).forEach(function (p) {
      if (p.user_id && ['removed', 'left', 'invited'].indexOf(p.state) < 0) ensure(p.user_id, p.display_name);
    });
    (matches || []).forEach(function (m) {
      if (m.status !== 'completed' || !m.winner_user_id) return;
      var aWon = m.winner_user_id === m.a_user_id;
      var winner = ensure(aWon ? m.a_user_id : m.b_user_id, aWon ? m.a_name : m.b_name);
      var loser = ensure(aWon ? m.b_user_id : m.a_user_id, aWon ? m.b_name : m.a_name);
      if (winner) { winner.wins++; winner.played++; }
      if (loser) { loser.losses++; loser.played++; }
    });
    return Array.from(stats.values()).sort(function (a, b) {
      return (b.wins - a.wins) ||
        ((b.played ? b.wins / b.played : 0) - (a.played ? a.wins / a.played : 0)) ||
        a.name.localeCompare(b.name);
    });
  }
  function renderStandingsTable(rows) {
    if (!rows.length) return '<p class="side-empty">No players yet.</p>';
    var uid = state.user.id;
    return '<table class="standings-table"><thead><tr><th>#</th><th>Player</th><th class="num">W</th><th class="num">L</th><th class="num">Win%</th></tr></thead><tbody>' +
      rows.map(function (r, i) {
        return '<tr' + (r.user_id === uid ? ' class="is-you"' : '') + '>' +
          '<td class="rank">' + (i + 1) + '</td>' +
          '<td><span class="p-name">' + avatarHtml(r.name, 'avatar--sm', avatarFor(r.user_id), r.user_id) + '<span class="player-name">' + esc(r.name) + '</span>' + titleBadgeHtml(r.user_id) + '</span></td>' +
          '<td class="num">' + r.wins + '</td><td class="num">' + r.losses + '</td><td class="num">' + formatPct(r.wins, r.played) + '</td></tr>';
      }).join('') + '</tbody></table>';
  }
  function matchScoreDisplay(m) {
    if (m.status === 'completed' && m.forfeit_by) return { text: 'Forfeit', dim: false };
    if (m.status === 'completed') return { text: m.score_a + '–' + m.score_b, dim: false };
    if (m.status === 'voided' && m.score_a != null && m.score_b != null) return { text: 'was ' + m.score_a + '–' + m.score_b, dim: true };
    if (m.status === 'disputed') return { text: '?', dim: true };
    if (m.status === 'voided') return { text: 'void', dim: true };
    return { text: '—', dim: true };
  }
  function renderHistoryItem(m, opts) {
    opts = opts || {};
    var sc = matchScoreDisplay(m);
    var hostLive = !!(opts.hostControls && isHost() && state.session && state.session.status === 'live');
    var showResult = hostLive && m.status !== 'voided';
    var showVoid = hostLive && m.status !== 'voided';
    return '<div class="hist-item" data-action="open-match" data-match-id="' + esc(m.id) + '" role="button" tabindex="0" aria-label="Open match details: ' + esc(m.a_name) + ' vs ' + esc(m.b_name) + '">' +
      '<div class="hist-main"><div class="hist-players">' + esc(m.a_name) + ' <span class="vs-small">vs</span> ' + esc(m.b_name) + '</div>' +
      '<div class="hist-meta">' + esc(matchStatusLabel(m.status, m)) + ' · ' + fmtDate(m.created_at) + '</div></div>' +
      '<span class="hist-score' + (sc.dim ? ' is-dim' : '') + '">' + esc(sc.text) + '</span>' +
      (showResult ? '<button type="button" class="btn-mini" data-action="host-result" data-match-id="' + esc(m.id) + '">' + (m.status === 'completed' ? 'Edit' : 'Result') + '</button>' : '') +
      (showVoid ? '<button type="button" class="btn-mini danger" data-action="void-match" data-match-id="' + esc(m.id) + '">Void</button>' : '') +
      '</div>';
  }
  function renderSideTabs() {
    var histCount = state.matches.length;
    return '<button type="button" role="tab" class="side-tab' + (state.sideTab === 'standings' ? ' is-active' : '') + '" data-action="side-tab" data-tab="standings" aria-selected="' + (state.sideTab === 'standings') + '">Standings</button>' +
      '<button type="button" role="tab" class="side-tab' + (state.sideTab === 'history' ? ' is-active' : '') + '" data-action="side-tab" data-tab="history" aria-selected="' + (state.sideTab === 'history') + '">History <span class="tab-count">' + histCount + '</span></button>';
  }
  function renderHistoryPanel() {
    if (!state.matches.length) return '<p class="side-empty">No matches yet. Draw or ready up to start one.</p>';
    return '<div class="hist-list">' + state.matches.map(function (m) { return renderHistoryItem(m, { hostControls: true }); }).join('') + '</div>';
  }
  function renderStandingsPanel() {
    var rows = computeStandings(state.players, state.matches);
    return '<div class="standings-wrap">' + renderStandingsTable(rows) +
      '<p class="side-foot">Current room · confirmed matches only</p></div>';
  }
  function renderSide() {
    var tabs = $('#sideTabs'), panel = $('#sidePanel');
    if (!tabs || !panel) return;
    tabs.innerHTML = renderSideTabs();
    panel.innerHTML = state.sideTab === 'history' ? renderHistoryPanel() : renderStandingsPanel();
  }
  function renderLobby() {
    if (!state.session || !state.mySeat) return;
    syncRichPresence();
    $('#lobbyLoading').hidden = true;
    $('#lobbyContent').hidden = false;
    updateTopbarSession();
    var activeEl = document.activeElement;
    var activeId = activeEl && (activeEl.id === 'scoreFor' || activeEl.id === 'scoreOpp') ? activeEl.id : null;
    var selStart = null, selEnd = null;
    if (activeId) {
      try { selStart = activeEl.selectionStart; selEnd = activeEl.selectionEnd; } catch (e) { /* ignore */ }
    }
    $('#hostStrip').innerHTML = renderHostStrip();
    $('#hostStrip').hidden = !isHost();
    $('#yourStation').innerHTML = renderYourStation();
    var floor = renderFloor();
    $('#activeMatches').innerHTML = floor;
    $('#activeCount').textContent = String(activeMatchList().length);
    updateFloorElapsed();
    $('#playersSummary').textContent = activeSeats().length + ' in room · ' + invitedSeats().length + ' invited';
    $('#peopleLists').innerHTML = renderPeople();
    renderSide();
    renderChat();
    renderAnnouncements();
    updateAutoCountdowns();
    maybeAutoTick();
    document.title = state.myMatch ? '● Match found · Match Draw' : 'Match Draw — Absolver community matchmaking';
    if (activeId) {
      var el = document.getElementById(activeId);
      if (el) {
        try { el.focus({ preventScroll: true }); if (selStart != null) el.setSelectionRange(selStart, selEnd); } catch (e) { /* ignore */ }
      }
    }
  }

  /* ---------------------------------------------------------------- chat + announcements */
  function renderChat() {
    var list = $('#chatList');
    if (!list || !state.session) return;
    var msgs = state.chatMessages || [];
    var count = $('#chatCount');
    if (count) count.textContent = msgs.length + (msgs.length === 1 ? ' message' : ' messages');
    var hostId = state.session.host_id;
    var lastKey = msgs.length ? msgs[msgs.length - 1].id : '';
    var sig = state.session.id + '|' + lastKey + '|' + hostId + '|' + msgs.length;
    if (list.dataset.sig === sig) return;
    var nearBottom = state.chatForceScroll || !list.dataset.ready || (list.scrollHeight - list.scrollTop - list.clientHeight < 70);
    if (!msgs.length) {
      list.innerHTML = '<p class="chat-empty">No messages yet. Say hello.</p>';
    } else {
      list.innerHTML = msgs.map(function (m) {
        var isHostMsg = m.user_id === hostId;
        return '<div class="chat-msg' + (isHostMsg ? ' chat-msg--host' : '') + '">' +
          avatarHtml(m.display_name, '', avatarFor(m.user_id), m.user_id) +
          '<div class="chat-msg-main">' +
            '<div class="chat-msg-head">' +
              '<span class="chat-msg-name">' + esc(m.display_name) + '</span>' + titleBadgeHtml(m.user_id) +
              (isHostMsg ? '<span class="badge badge-host">Host</span>' : '') +
              '<span class="chat-msg-time" title="' + esc(fmtDate(m.created_at)) + '">' + esc(fmtTime(m.created_at)) + '</span>' +
            '</div>' +
            '<div class="chat-msg-body">' + esc(m.body) + '</div>' +
          '</div>' +
        '</div>';
      }).join('');
    }
    list.dataset.sig = sig;
    list.dataset.ready = '1';
    if (nearBottom) {
      list.scrollTop = list.scrollHeight;
      state.chatForceScroll = false;
    }
  }
  function renderAnnouncements() {
    var list = $('#announceList');
    if (!list || !state.session) return;
    var matches = (state.matches || []).slice().sort(function (a, b) {
      return new Date(b.created_at) - new Date(a.created_at);
    });
    var count = $('#annCount');
    if (count) count.textContent = matches.length + (matches.length === 1 ? ' match' : ' matches');
    var sig = state.session.id + '|' + matches.map(function (m) {
      return m.id + ':' + m.a_name + ':' + m.b_name + ':' + m.created_at;
    }).join(',');
    if (list.dataset.sig === sig) return;
    if (!matches.length) {
      list.innerHTML = '<p class="announce-empty">No matches announced yet.</p>';
    } else {
      list.innerHTML = matches.map(function (m, idx) {
        return '<div class="ann-item' + (idx === 0 ? ' ann-item--latest' : '') + '">' +
          '<span class="ann-icon" aria-hidden="true">VS</span>' +
          '<div class="ann-main">' +
            '<div class="ann-title">' + esc(m.a_name) + ' <span class="vs-small">vs</span> ' + esc(m.b_name) + '</div>' +
            '<div class="ann-meta">' +
              (idx === 0 ? '<span class="ann-new">New match</span><span>·</span>' : '<span>Match made</span><span>·</span>') +
              '<span>' + esc(fmtDate(m.created_at)) + '</span>' +
            '</div>' +
          '</div>' +
        '</div>';
      }).join('');
    }
    list.dataset.sig = sig;
  }
  async function handleChatSubmit(ev) {
    ev.preventDefault();
    if (!state.lobbyId) return;
    if (!state.channel || state.channel.state !== 'joined') {
      toast('Chat is still connecting — try again in a moment.', 'error');
      return;
    }
    var input = $('#chatInput');
    var body = input.value.trim();
    if (!body) { input.focus(); return; }
    var btn = $('#chatSendBtn');
    var data = await withBusyButton(btn, async function () {
      try {
        return await rpc('api_send_message', { p_session_id: state.lobbyId, p_body: body });
      } catch (e) { toast(formatError(e), 'error'); return null; }
    }, 'Sending…');
    if (!data) return;
    input.value = '';
    state.chatForceScroll = true;
    await refreshLobby({ silent: true });
    input.focus();
  }

  /* ---------------------------------------------------------------- actions / forms */
  async function withBusyButton(btn, fn, label) {
    if (!btn) return fn();
    var oldHtml = btn.innerHTML;
    var oldDisabled = btn.disabled;
    btn.disabled = true;
    if (label) btn.textContent = label;
    try { return await fn(); }
    finally {
      if (btn.isConnected) { btn.disabled = oldDisabled; btn.innerHTML = oldHtml; }
    }
  }
  async function act(btn, fn) {
    return withBusyButton(btn, async function () {
      try { return await fn(); }
      catch (e) { toast(formatError(e), 'error'); return null; }
    });
  }
  async function submitScoreForm(form) {
    var m = state.myMatch;
    if (!m) return;
    var forEl = $('#scoreFor', form), oppEl = $('#scoreOpp', form);
    if (!forEl || !oppEl) return;
    var rawF = forEl.value.trim(), rawO = oppEl.value.trim();
    if (!/^\d+$/.test(rawF) || !/^\d+$/.test(rawO)) {
      toast('Enter whole-number scores for both players.', 'error');
      (rawF ? oppEl : forEl).focus();
      return;
    }
    var my = parseInt(rawF, 10), opp = parseInt(rawO, 10);
    var race = state.session.race_to;
    if (!((my === race && opp < race) || (opp === race && my < race))) {
      toast('First to ' + race + ': winning score must be ' + race + ' with the opponent below ' + race + '.', 'error');
      return;
    }
    var btn = $('#scoreSubmitBtn', form);
    var result = await withBusyButton(btn, async function () {
      try {
        return await rpc('api_submit_score', { p_match_id: m.id, p_my_score: my, p_opp_score: opp });
      } catch (e) { toast(formatError(e), 'error'); return null; }
    });
    if (!result) return;
    state.scoreDraft = null;
    state.editingScore = false;
    await refreshLobby({ silent: true });
    if (result.status === 'completed') toast('Score confirmed. Both players are back in the pool.', 'good');
    else if (result.status === 'disputed') toast('Scores don’t match. Check both entries and resubmit.', 'error');
    else toast('Score submitted. Waiting for ' + opponentName(m) + '.', 'good');
  }

  async function handleCreate(ev) {
    ev.preventDefault();
    showHomeNotice('');
    if (!state.profile) { openProfileDialog({ required: true }); return; }
    var name = $('#createName').value.trim();
    if (!name) { toast('Enter a room name.', 'error'); $('#createName').focus(); return; }
    var raceSel = $('#createRaceTo');
    var raceTo = parseInt(raceSel ? raceSel.value : '3', 10);
    if (!isFinite(raceTo)) raceTo = 3;
    raceTo = Math.max(1, Math.min(10, raceTo));
    var isPublicRoom = !!state.createPublic;
    var regionSel = $('#createRegion');
    var platformSel = $('#createPlatform');
    var modSel = $('#createMod');
    var region = regionSel ? regionSel.value : 'ALL';
    var platform = platformSel ? platformSel.value : '';
    var gameMod = modSel ? modSel.value : 'VANILLA';
    if (!region) region = 'ALL';
    if (!platform) platform = (state.profile && state.profile.platform) || 'PC';
    if (!gameMod) gameMod = 'VANILLA';
    var btn = $('#createSubmit');
    await withBusyButton(btn, async function () {
      try {
        var sess, fallback = false, visibilityFallback = false, tagsFallback = false;
        try {
          sess = await rpc('api_create_room', {
            p_name: name,
            p_mode: 'auto',
            p_race_to: raceTo,
            p_is_public: isPublicRoom,
            p_region: region,
            p_platform: platform,
            p_game_mod: gameMod
          });
        } catch (e) {
          if (!isMissingFunction(e)) throw e;
          tagsFallback = true;
          try {
            sess = await rpc('api_create_room', { p_name: name, p_mode: 'auto', p_race_to: raceTo, p_is_public: isPublicRoom });
          } catch (e2) {
            if (!isMissingFunction(e2)) throw e2;
            try {
              sess = await rpc('api_create_room', { p_name: name, p_mode: 'auto', p_race_to: raceTo });
              visibilityFallback = true;
            } catch (e3) {
              if (!isMissingFunction(e3)) throw e3;
              fallback = true;
              visibilityFallback = true;
              sess = await rpc('api_create_session', { p_name: name, p_mode: 'auto' });
            }
          }
        }
        $('#createName').value = '';
        if (raceSel) raceSel.value = '3';
        state.createPublic = true;
        state.createRegion = 'ALL';
        state.createPlatform = '';
        state.createMod = 'VANILLA';
        updateCreateVisibility();
        syncCreateTagSelectors();
        await enterLobby(sess.id);
        if (tagsFallback) {
          toast('Room created, but region, platform and mod tags need migration 0011.');
        } else if (visibilityFallback && isPublicRoom) {
          toast('Room created, but public rooms need migration 0009.');
        } else if (fallback && raceTo !== (sess.race_to || 3)) {
          toast('Room created at First to ' + (sess.race_to || 3) + '. Run migration 0006 to choose another target.');
        }
      } catch (e) {
        if (await recoverActiveRoomFromConflict(e)) return;
        toast(formatError(e), 'error');
      }
    }, 'Creating…');
  }
  async function handleJoin(ev) {
    ev.preventDefault();
    showHomeNotice('');
    if (!state.profile) { openProfileDialog({ required: true }); return; }
    var code = $('#joinCode').value.trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(code)) { toast('Enter a 6-character room code.', 'error'); $('#joinCode').focus(); return; }
    var btn = $('#joinSubmit');
    await withBusyButton(btn, async function () {
      try {
        var sess = await rpc('api_join_session', { p_code: code });
        $('#joinCode').value = '';
        await joinAndEnter(sess);
      } catch (e) {
        if (await recoverActiveRoomFromConflict(e)) return;
        toast(formatError(e), 'error');
      }
    }, 'Joining…');
  }
  async function handleClaim(ev) {
    ev.preventDefault();
    showHomeNotice('');
    if (!state.profile) { openProfileDialog({ required: true }); return; }
    var code = $('#claimCode').value.trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(code)) { toast('Enter a 6-character invite code.', 'error'); $('#claimCode').focus(); return; }
    var btn = ev.target.querySelector('button[type="submit"]');
    await withBusyButton(btn, async function () {
      try {
        var sess = await rpc('api_claim_invite', { p_invite_code: code });
        $('#claimCode').value = '';
        await enterLobby(sess.id);
      } catch (e) {
        if (await recoverActiveRoomFromConflict(e)) return;
        toast(formatError(e), 'error');
      }
    }, 'Claiming…');
  }

  function resetInviteDialog() {
    $('#inviteFormBody').hidden = false;
    $('#inviteResultBody').hidden = true;
    var err = $('#inviteError'); err.hidden = true; err.textContent = '';
    $('#inviteName').value = '';
    var btn = $('#inviteCreateBtn'); btn.hidden = false; btn.disabled = false; btn.textContent = 'Create invite';
    $('#inviteCancelBtn').textContent = 'Close';
  }
  function openInviteDialog() {
    if (!isHost()) return;
    resetInviteDialog();
    showDialog('inviteDialog');
    window.setTimeout(function () { $('#inviteName').focus(); }, 40);
  }
  function showInviteError(msg) {
    var el = $('#inviteError');
    if (!msg) { el.hidden = true; el.textContent = ''; return; }
    el.textContent = msg; el.hidden = false;
  }
  async function handleInviteSubmit(ev) {
    ev.preventDefault();
    if ($('#inviteResultBody').hidden === false) return;
    var name = $('#inviteName').value.trim();
    if (!name) { showInviteError('Enter a player name.'); $('#inviteName').focus(); return; }
    showInviteError('');
    var btn = $('#inviteCreateBtn');
    var data = await withBusyButton(btn, async function () {
      try {
        return await rpc('api_invite_player', { p_session_id: state.lobbyId, p_display_name: name });
      } catch (e) { showInviteError(formatError(e)); return null; }
    }, 'Creating…');
    if (!data) return;
    $('#inviteResultName').textContent = data.display_name;
    $('#inviteResultCode').textContent = data.invite_code;
    $('#inviteResultLink').value = claimUrl(data.invite_code);
    $('#inviteFormBody').hidden = true;
    $('#inviteResultBody').hidden = false;
    $('#inviteCreateBtn').hidden = true;
    $('#inviteCancelBtn').textContent = 'Done';
    refreshLobby({ silent: true });
  }

  /* ---------------------------------------------------------------- peer connection check (WebRTC) */
  function pingPanelHtml() {
    var m = state.myMatch;
    if (!m) return '';
    if (state.isActivity) {
      return '<span class="field-label">Connection check</span>' +
        '<p class="ping-help">Direct browser-to-browser checks aren’t available inside Discord Activities. You can still play, submit scores and confirm results normally.</p>';
    }
    var p = state.ping, res = state.pingResult;
    var html = '<span class="field-label">Connection check</span>';
    if (p && p.matchId === m.id && (p.status === 'connecting' || p.status === 'measuring')) {
      var label = p.status === 'measuring' ? 'Measuring ping…' : 'Connecting to opponent…';
      html += '<div class="ping-row"><span class="spinner spinner--sm" aria-hidden="true"></span><span class="ping-text">' + label + '</span></div>';
      if (p.role === 'responder' && p.status === 'connecting') html += '<span class="ping-help">Opponent started the check. Keep this page open.</span>';
      return html;
    }
    if (res && res.matchId === m.id) {
      if (res.error) {
        return html + '<div class="ping-row"><span class="ping-error">' + esc(res.error) + '</span></div>' +
          '<button type="button" class="btn-mini" data-action="start-ping">Try again</button>';
      }
      var qual = res.avg < 60 ? 'good' : res.avg < 120 ? 'fair' : 'poor';
      var word = qual === 'good' ? 'Good' : qual === 'fair' ? 'Fair' : 'High';
      return html + '<div class="ping-row"><span class="ping-badge ping-badge--' + qual + '">' + res.avg + ' ms</span>' +
        '<span class="ping-text">avg · ' + res.min + '–' + res.max + ' ms · jitter ' + res.jitter + ' ms · ' + word + '</span></div>' +
        '<button type="button" class="btn-mini" data-action="start-ping">Check again</button>';
    }
    return html + '<p class="ping-help">Measure browser-to-browser latency to your opponent. Both players need this page open.</p>' +
      '<button type="button" class="btn btn-outline btn-sm" data-action="start-ping">Check connection</button>';
  }
  function updatePingPanel() {
    var el = document.getElementById('pingPanel');
    if (el) el.innerHTML = pingPanelHtml();
  }
  function closeRtcResources(p) {
    if (!p) return;
    ['pingTimer', 'finishTimer', 'timeoutTimer', 'closeTimer'].forEach(function (k) {
      if (p[k]) { window.clearInterval(p[k]); window.clearTimeout(p[k]); p[k] = null; }
    });
    try { if (p.dc && p.dc.readyState !== 'closed') p.dc.close(); } catch (e) { /* ignore */ }
    try { if (p.pc) p.pc.close(); } catch (e) { /* ignore */ }
    p.pc = null; p.dc = null;
  }
  function cleanupPing(clearResult) {
    var p = state.ping;
    state.ping = null;
    if (p) closeRtcResources(p);
    if (clearResult) state.pingResult = null;
    updatePingPanel();
  }
  function failPing(p, message) {
    if (state.ping !== p) return;
    state.ping = null;
    closeRtcResources(p);
    state.pingResult = { matchId: p.matchId, error: message, at: Date.now() };
    updatePingPanel();
  }
  function sendRtcSignal(p, kind, data) {
    if (!state.channel) return Promise.reject(new Error('No realtime channel.'));
    return state.channel.send({
      type: 'broadcast', event: 'rtc-signal',
      payload: { matchId: p.matchId, from: state.user.id, to: p.peer, kind: kind, data: data }
    });
  }
  function newRtcPeer(p) {
    var pc = new RTCPeerConnection({
      iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }],
      iceCandidatePoolSize: 2
    });
    p.pc = pc;
    pc.onicecandidate = function (ev) {
      if (ev.candidate) {
        var cand = ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate;
        sendRtcSignal(p, 'ice', cand).catch(function () { /* ignore */ });
      }
    };
    pc.onconnectionstatechange = function () {
      if (state.ping !== p || !pc) return;
      if (pc.connectionState === 'failed') {
        failPing(p, 'Could not open a direct connection. One player may be behind a strict NAT.');
      }
    };
    return pc;
  }
  function addRtcIce(p, cand) {
    if (!cand || !p || !p.pc) return;
    if (p.pc.remoteDescription && p.pc.remoteDescription.type) {
      p.pc.addIceCandidate(cand).catch(function () { /* ignore */ });
    } else {
      p.pendingIce.push(cand);
    }
  }
  function flushRtcIce(p) {
    var list = p.pendingIce.slice();
    p.pendingIce = [];
    return list.reduce(function (chain, cand) {
      return chain.then(function () {
        if (!p.pc) return null;
        return p.pc.addIceCandidate(cand).catch(function () { /* ignore */ });
      });
    }, Promise.resolve());
  }
  function attachRtcChannel(p, dc) {
    p.dc = dc;
    dc.onopen = function () {
      if (state.ping !== p) return;
      if (p.timeoutTimer) { window.clearTimeout(p.timeoutTimer); p.timeoutTimer = null; }
      p.status = 'measuring';
      updatePingPanel();
      startPingLoop(p);
    };
    dc.onmessage = function (ev) {
      if (state.ping === p) handlePingMessage(p, ev.data);
    };
    dc.onclose = function () {
      if (state.ping === p && p.status === 'measuring') finishPing(p);
    };
    dc.onerror = function () {
      if (state.ping === p && p.status === 'measuring') failPing(p, 'Connection dropped during the ping check.');
    };
  }
  function startPingLoop(p) {
    if (!p || !p.dc) return;
    if (p.pingTimer) { window.clearInterval(p.pingTimer); p.pingTimer = null; }
    if (p.finishTimer) { window.clearTimeout(p.finishTimer); p.finishTimer = null; }
    p.nextId = 1; p.sentCount = 0; p.rtts = []; p.sent = new Map();
    p.status = 'measuring';
    updatePingPanel();
    p.pingTimer = window.setInterval(function () {
      if (state.ping !== p) return;
      if (p.sentCount >= 8) return;
      var id = p.nextId++;
      var now = performance.now();
      p.sent.set(id, now);
      p.sentCount++;
      try { p.dc.send(JSON.stringify({ type: 'ping', id: id, t: now })); } catch (e) { /* ignore */ }
      if (p.sentCount >= 8) {
        window.clearInterval(p.pingTimer); p.pingTimer = null;
        p.finishTimer = window.setTimeout(function () {
          if (state.ping === p && p.status === 'measuring') finishPing(p);
        }, 2000);
      }
    }, 180);
  }
  function handlePingMessage(p, data) {
    var msg;
    try { msg = JSON.parse(data); } catch (e) { return; }
    if (msg.type === 'ping') {
      try { p.dc.send(JSON.stringify({ type: 'pong', id: msg.id, t: msg.t })); } catch (e) { /* ignore */ }
    } else if (msg.type === 'pong') {
      var sentAt = p.sent.get(msg.id);
      if (sentAt == null) return;
      p.sent.delete(msg.id);
      p.rtts.push(performance.now() - sentAt);
      if (p.sentCount >= 8 && p.sent.size === 0) finishPing(p);
    }
  }
  function finishPing(p) {
    if (state.ping !== p || p.status === 'done') return;
    if (p.pingTimer) { window.clearInterval(p.pingTimer); p.pingTimer = null; }
    if (p.finishTimer) { window.clearTimeout(p.finishTimer); p.finishTimer = null; }
    if (p.timeoutTimer) { window.clearTimeout(p.timeoutTimer); p.timeoutTimer = null; }
    var rtts = p.rtts.slice();
    if (rtts.length < 3) {
      failPing(p, 'Ping check timed out before enough replies arrived.');
      return;
    }
    var min = Math.min.apply(null, rtts), max = Math.max.apply(null, rtts);
    var sum = rtts.reduce(function (a, b) { return a + b; }, 0);
    var avg = sum / rtts.length;
    var jitter = 0;
    if (rtts.length > 1) {
      for (var i = 1; i < rtts.length; i++) jitter += Math.abs(rtts[i] - rtts[i - 1]);
      jitter /= (rtts.length - 1);
    }
    p.status = 'done';
    state.pingResult = {
      matchId: p.matchId, avg: Math.round(avg), min: Math.round(min), max: Math.round(max),
      jitter: Math.round(jitter), count: rtts.length, at: Date.now()
    };
    updatePingPanel();
    p.closeTimer = window.setTimeout(function () {
      if (state.ping === p) {
        closeRtcResources(p);
        state.ping = null;
        updatePingPanel();
      }
    }, 3000);
  }
  function startConnectionCheck() {
    if (typeof RTCPeerConnection === 'undefined') {
      toast('This browser does not support WebRTC, so the peer ping cannot run.', 'error');
      return;
    }
    var m = state.myMatch;
    if (!m) return;
    if (!state.channel || state.channel.state !== 'joined') {
      toast('Connection is still setting up — try again in a moment.', 'error');
      return;
    }
    if (state.ping) cleanupPing(true); else if (state.pingResult) state.pingResult = null;
    var p = {
      matchId: m.id, peer: opponentUserId(m), role: 'initiator', pc: null, dc: null,
      pendingIce: [], sent: new Map(), rtts: [], nextId: 1, sentCount: 0, status: 'connecting',
      pingTimer: null, finishTimer: null, timeoutTimer: null, closeTimer: null
    };
    state.ping = p;
    updatePingPanel();
    try {
      var pc = newRtcPeer(p);
      var dc = pc.createDataChannel('ping', { ordered: true });
      attachRtcChannel(p, dc);
      p.timeoutTimer = window.setTimeout(function () {
        if (state.ping === p && p.status === 'connecting') {
          failPing(p, 'No answer from opponent. Make sure their match page is open, then try again.');
        }
      }, 12000);
      pc.createOffer().then(function (offer) {
        if (state.ping !== p) return null;
        var sendPromise = sendRtcSignal(p, 'offer', { type: offer.type, sdp: offer.sdp });
        var localPromise = pc.setLocalDescription(offer);
        return Promise.all([sendPromise, localPromise]);
      }).catch(function () {
        if (state.ping === p) failPing(p, 'Could not start the connection check.');
      });
    } catch (e) {
      failPing(p, 'Could not start the connection check.');
    }
  }
  function handleRtcOffer(msg) {
    if (typeof RTCPeerConnection === 'undefined') return;
    var existing = state.ping;
    if (existing && existing.matchId === msg.matchId && existing.peer === msg.from && existing.role === 'initiator') {
      if (state.user.id < msg.from) return;
      cleanupPing(true);
    } else if (existing) {
      cleanupPing(true);
    } else if (state.pingResult) {
      state.pingResult = null;
    }
    var p = {
      matchId: msg.matchId, peer: msg.from, role: 'responder', pc: null, dc: null,
      pendingIce: [], sent: new Map(), rtts: [], nextId: 1, sentCount: 0, status: 'connecting',
      pingTimer: null, finishTimer: null, timeoutTimer: null, closeTimer: null
    };
    state.ping = p;
    updatePingPanel();
    try {
      var pc = newRtcPeer(p);
      pc.ondatachannel = function (ev) {
        if (state.ping === p) attachRtcChannel(p, ev.channel);
      };
      p.timeoutTimer = window.setTimeout(function () {
        if (state.ping === p && p.status === 'connecting') failPing(p, 'Connection check timed out.');
      }, 12000);
      pc.setRemoteDescription(msg.data).then(function () {
        return flushRtcIce(p);
      }).then(function () {
        return pc.createAnswer();
      }).then(function (answer) {
        if (state.ping !== p) return null;
        var sendPromise = sendRtcSignal(p, 'answer', { type: answer.type, sdp: answer.sdp });
        var localPromise = pc.setLocalDescription(answer);
        return Promise.all([sendPromise, localPromise]);
      }).catch(function () {
        if (state.ping === p) failPing(p, 'Could not answer the connection check.');
      });
    } catch (e) {
      failPing(p, 'Could not answer the connection check.');
    }
  }
  function handleRtcAnswer(msg) {
    var p = state.ping;
    if (!p || p.role !== 'initiator' || p.matchId !== msg.matchId || p.peer !== msg.from || !p.pc) return;
    if (p.pc.signalingState !== 'have-local-offer') return;
    p.pc.setRemoteDescription(msg.data).then(function () {
      return flushRtcIce(p);
    }).catch(function () {
      if (state.ping === p) failPing(p, 'Could not complete the connection handshake.');
    });
  }
  function handleRtcSignal(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (!state.myMatch || msg.matchId !== state.myMatch.id) return;
    if (msg.to !== state.user.id) return;
    if (msg.from === state.user.id) return;
    if (msg.from !== opponentUserId(state.myMatch)) return;
    if (msg.kind === 'offer') handleRtcOffer(msg);
    else if (msg.kind === 'answer') handleRtcAnswer(msg);
    else if (msg.kind === 'ice') {
      var p = state.ping;
      if (p && p.matchId === msg.matchId && p.peer === msg.from) addRtcIce(p, msg.data);
    }
  }

  /* ---------------------------------------------------------------- host result dialog */
  function showResultError(msg) {
    var el = $('#resultError');
    if (!msg) { el.hidden = true; el.textContent = ''; return; }
    el.textContent = msg; el.hidden = false;
  }
  function openResultDialog(matchId) {
    var m = state.matchLookup.get(matchId);
    if (!m || !isHost() || !state.session) return;
    state.resultMatchId = m.id;
    $('#resultSub').textContent = [sessionNameFor(m.session_id), matchStatusLabel(m.status, m)].filter(Boolean).join(' · ');
    $('#resultNameA').textContent = m.a_name;
    $('#resultNameB').textContent = m.b_name;
    $('#resultScoreA').setAttribute('aria-label', 'Score for ' + m.a_name);
    $('#resultScoreB').setAttribute('aria-label', 'Score for ' + m.b_name);
    $('#resultScoreA').value = m.score_a != null ? String(m.score_a) : '';
    $('#resultScoreB').value = m.score_b != null ? String(m.score_b) : '';
    $('#resultTitle').textContent = m.status === 'completed' ? 'Alter match result' : (m.status === 'disputed' ? 'Confirm match result' : 'Set match result');
    $('#resultSaveBtn').textContent = m.status === 'completed' ? 'Save new result' : 'Confirm result';
    var race = state.session.race_to;
    $('#resultHint').textContent = 'First to ' + race + '. Winning score must be ' + race + ' with the opponent below ' + race + '.';
    showResultError('');
    showDialog('resultDialog');
    window.setTimeout(function () { $('#resultScoreA').focus(); }, 40);
  }
  async function saveResultFromForm(ev) {
    ev.preventDefault();
    var m = state.matchLookup.get(state.resultMatchId);
    if (!m) { closeDialog('resultDialog'); return; }
    var rawA = $('#resultScoreA').value.trim(), rawB = $('#resultScoreB').value.trim();
    if (!/^\d+$/.test(rawA) || !/^\d+$/.test(rawB)) {
      showResultError('Enter whole-number scores for both players.');
      (rawA ? $('#resultScoreB') : $('#resultScoreA')).focus();
      return;
    }
    var a = parseInt(rawA, 10), b = parseInt(rawB, 10);
    var race = state.session ? state.session.race_to : 3;
    if (!((a === race && b < race) || (b === race && a < race))) {
      showResultError('First to ' + race + ': winning score must be ' + race + ' with the opponent below ' + race + '.');
      return;
    }
    showResultError('');
    var btn = $('#resultSaveBtn');
    var data = await withBusyButton(btn, async function () {
      try {
        return await rpc('api_host_set_result', { p_match_id: m.id, p_score_a: a, p_score_b: b });
      } catch (e) { showResultError(formatError(e)); return null; }
    }, 'Saving…');
    if (!data) return;
    closeDialog('resultDialog');
    if (dialogIsOpen('matchDialog')) closeDialog('matchDialog');
    await refreshLobby({ silent: true });
    toast('Match result confirmed.');
  }

  /* ---------------------------------------------------------------- match + history dialogs */
  async function openMatchDialog(matchId) {
    var m = state.matchLookup.get(matchId);
    if (!m) { toast('Match details are not available.', 'error'); return; }
    var claims = state.submissions.filter(function (s) { return s.match_id === matchId; });
    if (!claims.length) {
      try {
        var res = await state.client.from('match_submissions').select('*').eq('match_id', matchId);
        if (!res.error && res.data) claims = res.data;
      } catch (e) { /* ignore */ }
    }
    renderMatchDialog(m, claims);
    showDialog('matchDialog');
  }
  function scoreClaimsHtml(m, claims) {
    if (!claims || !claims.length) return '';
    var order = claims.slice().sort(function (a, b) {
      return (a.user_id === m.a_user_id ? 0 : 1) - (b.user_id === m.a_user_id ? 0 : 1);
    });
    return '<div class="claims-box"><h3>Score entries</h3>' + order.map(function (s) {
      var isA = s.user_id === m.a_user_id;
      var name = isA ? m.a_name : m.b_name;
      return '<div class="claim-row"><span>' + esc(name) + (s.user_id === state.user.id ? ' (you)' : '') + '</span><b>' + s.score_for + '–' + s.score_against + '</b></div>';
    }).join('') + '</div>';
  }
  function renderMatchDialog(m, claims) {
    var winner = m.winner_user_id ? (m.winner_user_id === m.a_user_id ? m.a_name : m.b_name) : null;
    var hasScore = m.score_a != null && m.score_b != null;
    var rows = [];
    rows.push(['Status', matchStatusLabel(m.status, m)]);
    rows.push(['Room', sessionNameFor(m.session_id) || '—']);
    if (winner) rows.push(['Winner', winner]);
    if (m.forfeit_by) rows.push(['Forfeit by', (forfeitPlayerName(m) || 'A player') + (m.forfeit_at ? ' · ' + fmtDate(m.forfeit_at) : '')]);
    rows.push(['Started', fmtDate(m.created_at)]);
    if (m.completed_at) rows.push(['Completed', fmtDate(m.completed_at)]);
    if (m.confirmed_by) rows.push(['Confirmed by', 'Host' + (m.confirmed_at ? ' · ' + fmtDate(m.confirmed_at) : '')]);
    if (m.voided_at) rows.push(['Voided', fmtDate(m.voided_at)]);
    var detailHtml = rows.map(function (r) {
      return '<div class="detail-row"><span>' + esc(r[0]) + '</span><b>' + esc(r[1]) + '</b></div>';
    }).join('');
    var canVoid = isHost() && state.session && state.session.status === 'live' && m.session_id === state.lobbyId && m.status !== 'voided';
    var canHostResult = canVoid;
    var resultLabel = m.status === 'completed' ? 'Alter result' : (m.status === 'disputed' ? 'Confirm result' : 'Set result');
    var body =
      '<div class="dialog-head"><div><p class="eyebrow-small">Match details</p>' +
        '<h2 id="matchDialogTitle">' + esc(m.a_name) + ' <span class="vs-small">vs</span> ' + esc(m.b_name) + '</h2>' +
        '<p class="dialog-sub">' + esc(sessionNameFor(m.session_id) || 'Room match') + '</p></div>' +
        '<button type="button" class="icon-btn" data-close-dialog="matchDialog" aria-label="Close match details">×</button></div>' +
      '<div class="dialog-body">' +
        '<div class="match-dialog-score"><div><div class="match-dialog-players">' + esc(m.a_name) + ' <span class="vs-small">vs</span> ' + esc(m.b_name) + '</div>' +
          '<div class="floor-meta"><span class="status-chip sm st-' + esc(m.status) + '">' + esc(matchStatusLabel(m.status, m)) + '</span>' +
          (winner ? '<span class="time-text">Winner: ' + esc(winner) + '</span>' : '') + '</div></div>' +
          '<div class="big-score">' + (m.forfeit_by ? 'Forfeit' : (hasScore ? m.score_a + '–' + m.score_b : '—')) + '</div></div>' +
        (detailHtml ? '<div class="detail-grid">' + detailHtml + '</div>' : '') +
        (m.void_reason ? '<div class="void-reason"><strong>Void reason</strong>' + esc(m.void_reason) + '</div>' : '') +
        scoreClaimsHtml(m, claims) +
        ((canVoid || canHostResult) ? '<div class="match-foot">' +
          (canHostResult ? '<button type="button" class="btn btn-outline btn-sm" data-action="host-result" data-match-id="' + esc(m.id) + '">' + resultLabel + '</button>' : '') +
          (canVoid ? '<button type="button" class="btn btn-danger-soft btn-sm" data-action="void-match" data-match-id="' + esc(m.id) + '">Void match</button>' : '') +
          '</div>' : '') +
      '</div>';
    $('#matchDialogBody').innerHTML = body;
  }

  async function openSessionHistory(sessionId) {
    try {
      var sess = (state.homeSessions || []).find(function (s) { return s.id === sessionId; });
      if (!sess) {
        var r = await state.client.from('sessions').select('*').eq('id', sessionId).maybeSingle();
        if (r.error) throw normalizeError(r.error);
        sess = r.data;
      }
      if (!sess) { toast('Room not found.', 'error'); return; }
      var results = await Promise.all([
        state.client.from('matches').select('*').eq('session_id', sessionId).order('created_at', { ascending: false }),
        state.client.from('session_players').select('*').eq('session_id', sessionId).order('joined_at', { ascending: true })
      ]);
      if (results[0].error) throw normalizeError(results[0].error);
      if (results[1].error) throw normalizeError(results[1].error);
      var matches = results[0].data || [];
      var players = results[1].data || [];
      matches.forEach(function (m) { state.matchLookup.set(m.id, m); });
      state.historySession = { session: sess, matches: matches, players: players };
      renderSessionHistory();
      showDialog('sessionHistoryDialog');
    } catch (e) { toast(formatError(e), 'error'); }
  }
  function renderSessionHistory() {
    var h = state.historySession;
    if (!h) return;
    var s = h.session;
    var standings = computeStandings(h.players, h.matches);
    var confirmed = h.matches.filter(function (m) { return m.status === 'completed'; }).length;
    var rec = myRecord(h.matches);
    var listHtml = h.matches.length
      ? '<div class="hist-list">' + h.matches.map(function (m) { return renderHistoryItem(m, { hostControls: false }); }).join('') + '</div>'
      : '<p class="empty-line">No matches were played in this room.</p>';
    var body =
      '<div class="dialog-head"><div><p class="eyebrow-small">Room history</p>' +
        '<h2 id="sessionHistoryTitle">' + esc(s.name) + '</h2>' +
        '<p class="dialog-sub">Code ' + esc(s.code) + ' · ' + (s.status === 'live' ? 'Live' : 'Ended') + ' · ' + fmtDate(s.created_at) + '</p></div>' +
        '<button type="button" class="icon-btn" data-close-dialog="sessionHistoryDialog" aria-label="Close room history">×</button></div>' +
      '<div class="dialog-body">' +
        '<div class="history-summary-grid">' +
          '<div class="mini-stat"><span>Confirmed</span><strong>' + confirmed + '</strong></div>' +
          '<div class="mini-stat"><span>Players</span><strong>' + standings.length + '</strong></div>' +
          '<div class="mini-stat"><span>Your record</span><strong>' + rec.wins + '–' + rec.losses + '</strong></div>' +
        '</div>' +
        '<div class="history-section-title"><span class="field-label">Standings</span></div>' +
        renderStandingsTable(standings) +
        '<div class="history-section-title"><span class="field-label">Matches</span>' +
          (s.host_id === state.user.id ? '<button type="button" class="btn-mini" data-action="download-history-csv">Download CSV</button>' : '') +
        '</div>' + listHtml +
      '</div>';
    $('#sessionHistoryBody').innerHTML = body;
  }
  function downloadHistoryCsv() {
    var h = state.historySession;
    if (!h) return;
    function cell(v) {
      var s = String(v == null ? '' : v);
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    }
    var rows = [['match_id', 'status', 'player_a', 'player_b', 'score_a', 'score_b', 'winner', 'created_at', 'completed_at', 'voided_at', 'void_reason']];
    h.matches.forEach(function (m) {
      var winner = m.winner_user_id ? (m.winner_user_id === m.a_user_id ? m.a_name : m.b_name) : '';
      rows.push([m.id, m.status, m.a_name, m.b_name, m.score_a == null ? '' : m.score_a, m.score_b == null ? '' : m.score_b, winner,
        m.created_at, m.completed_at || '', m.voided_at || '', m.void_reason || '']);
    });
    var csv = '\ufeff' + rows.map(function (r) { return r.map(cell).join(','); }).join('\r\n');
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = 'match-draw-' + h.session.code + '.csv';
    document.body.appendChild(a); a.click(); a.remove();
    window.setTimeout(function () { URL.revokeObjectURL(url); }, 1200);
    toast('CSV downloaded.');
  }

  /* ---------------------------------------------------------------- event handling */
  async function loadFrames() {
    state.framesError = '';
    if (!state.client || !state.user) { state.frames = []; return; }
    try {
      var data = await rpc('api_get_frames', {});
      state.frames = Array.isArray(data) ? data : [];
    } catch (e) {
      if (isMissingFunction(e)) state.framesError = 'Avatar frames are not available yet. Run migration 0018 in Supabase.';
      else state.framesError = formatError(e);
      state.frames = [];
    }
  }
  function renderFramesMine() {
    var host = $('#framesMine');
    if (!host) return;
    if (!state.user) { host.hidden = true; host.innerHTML = ''; return; }
    var c = state.myCosmetics || {};
    var eq = c.frame ? frameInfo(c.frame) : null;
    var name = state.profile ? state.profile.display_name : '';
    var avatar = state.profile ? state.profile.avatar : null;
    host.hidden = false;
    host.innerHTML = '<div class="achievements-mine-row">' +
      avatarHtml(name, 'avatar--xl', avatar, state.user.id) +
      '<div class="achievements-mine-copy"><p class="eyebrow-small">Your player card</p>' +
      '<div class="achievements-mine-name"><strong>' + esc(name || 'Player') + '</strong>' + titleBadgeHtml(state.user.id) + '</div>' +
      '<span class="achievements-mine-note">' + (eq ? 'Equipped frame: ' + esc(eq.title) : 'No avatar frame equipped. Claim or equip one below.') + '</span></div>' +
      (eq ? '<button type="button" class="btn btn-outline btn-sm" data-action="unequip-frame">Unequip frame</button>' : '') +
    '</div>';
  }
  function frameCardHtml(info, a, name, avatar) {
    var claimed = !!(a && a.claimed);
    var eligible = !!(a && a.eligible);
    var mystery = !!info.mystery;
    var revealed = !mystery || claimed || eligible || !!(a && a.revealed);
    if (!revealed) {
      return '<article class="card frame-card is-mystery-locked" data-frame-key="' + esc(info.key) + '">' +
        '<div class="frame-card-top"><div class="frame-demo frame-demo--wide frame-demo--locked"><span class="frame-demo-cover" role="img" aria-label="Hidden mystery frame preview">???</span></div>' +
        '<div class="frame-card-head"><span class="frame-pill frame-pill--mystery">Mystery frame</span><span class="frame-name frame-name--hidden" role="img" aria-label="Hidden mystery frame">???</span></div></div>' +
        '<p class="frame-desc">' + esc(info.description) + '</p>' +
        '<div class="frame-card-foot"><span class="frame-holders">Title &amp; condition hidden</span></div>' +
      '</article>';
    }
    var c = state.myCosmetics || {};
    var equipped = (c.frame === info.key) || !!(a && a.equipped);
    var rawCount = a ? a.holder_count : 0;
    var count = rawCount == null ? null : Number(rawCount || 0);
    var holderText = count == null
      ? 'Holder count hidden'
      : (count === 0
        ? 'No players have this frame yet · admins excluded'
        : count + (count === 1 ? ' player has' : ' players have') + ' this frame · admins excluded');
    var status = '';
    if (claimed) {
      status += '<span class="frame-claimed"><span class="frame-tick" aria-hidden="true">✓</span>Claimed</span>';
      if (equipped) status += '<button type="button" class="frame-btn frame-btn--equipped" disabled>Equipped</button>';
      else status += '<button type="button" class="frame-btn" data-action="equip-frame" data-key="' + esc(info.key) + '">Equip</button>';
    } else if (eligible) {
      status += '<button type="button" class="frame-btn frame-btn--claim" data-action="claim-frame" data-key="' + esc(info.key) + '">Claim frame</button>';
    } else {
      status += '<span class="ach-locked">Not earned yet</span>';
    }
    return '<article class="card frame-card' + (claimed ? ' is-claimed' : (eligible ? ' is-ready' : '')) + (mystery ? ' is-mystery-revealed' : '') + '" data-frame-key="' + esc(info.key) + '">' +
      '<div class="frame-card-top"><div class="frame-demo frame-demo--wide">' + avatarHtml(name, '', avatar, state.user.id, info.key) + '</div>' +
      '<div class="frame-card-head"><span class="frame-pill ' + (mystery ? 'frame-pill--mystery' : 'frame-pill--visible') + '">' + (mystery ? 'Mystery revealed' : 'Visible') + '</span>' +
      '<div class="frame-name">' + esc(info.title) + '</div></div></div>' +
      '<p class="frame-desc">' + esc(info.description) + '</p>' +
      (info.condition && mystery ? '<p class="frame-condition"><b>Condition</b>' + esc(info.condition) + '</p>' : '') +
      '<div class="frame-card-foot"><span class="frame-holders">' + esc(holderText) + '</span><span class="frame-status">' + status + '</span></div>' +
    '</article>';
  }
  function renderFrames() {
    var host = $('#framesList');
    if (!host) return;
    renderFramesMine();
    var errEl = $('#framesError');
    if (errEl) { errEl.hidden = !state.framesError; errEl.textContent = state.framesError || ''; }
    if (!state.frames || !state.frames.length) {
      host.innerHTML = state.framesError
        ? '<div class="card achievements-empty"><p>Could not load avatar frames right now.</p><button type="button" class="btn btn-outline btn-sm" data-action="refresh-frames">Try again</button></div>'
        : '<div class="card achievements-empty"><span class="spinner" aria-hidden="true"></span> Loading avatar frames…</div>';
      return;
    }
    var byKey = {};
    state.frames.forEach(function (f) { if (f && f.key) byKey[f.key] = f; });
    var name = state.profile ? state.profile.display_name : '';
    var avatar = state.profile ? state.profile.avatar : null;
    host.innerHTML = FRAMES.map(function (info) { return frameCardHtml(info, byKey[info.key] || {}, name, avatar); }).join('');
  }
  function setAchievementTab(tab) {
    state.achievementTab = tab === 'frames' ? 'frames' : 'titles';
    var titlesPanel = $('#achievementsTitlesPanel');
    var framesPanel = $('#achievementsFramesPanel');
    if (titlesPanel) titlesPanel.hidden = state.achievementTab !== 'titles';
    if (framesPanel) framesPanel.hidden = state.achievementTab !== 'frames';
    var tabs = document.querySelectorAll('.ach-tab');
    for (var i = 0; i < tabs.length; i++) {
      var on = tabs[i].getAttribute('data-tab') === state.achievementTab;
      tabs[i].classList.toggle('is-active', on);
      tabs[i].setAttribute('aria-selected', on ? 'true' : 'false');
    }
  }
  async function loadAchievements() {
    state.achievementsError = '';
    if (!state.client || !state.user) { state.achievements = []; return; }
    try {
      var data = await rpc('api_get_achievements', {});
      state.achievements = Array.isArray(data) ? data : [];
    } catch (e) {
      if (isMissingFunction(e)) state.achievementsError = 'Achievements are not available yet. Run migration 0014 in Supabase.';
      else state.achievementsError = formatError(e);
      state.achievements = [];
    }
  }
  function renderAchievementsMine() {
    var host = $('#achievementsMine');
    if (!host) return;
    if (!state.user) { host.hidden = true; host.innerHTML = ''; return; }
    var name = state.profile ? state.profile.display_name : '';
    var titles = ownedTitlesList();
    host.hidden = false;
    host.innerHTML = '<div class="achievements-mine-row">' +
      avatarHtml(name, 'avatar--lg', state.profile ? state.profile.avatar : null, state.user.id) +
      '<div class="achievements-mine-copy"><p class="eyebrow-small">Your player card</p>' +
      '<div class="achievements-mine-name"><strong>' + esc(name || 'Player') + '</strong>' + titleBadgeHtml(state.user.id) + '</div>' +
      '<span class="achievements-mine-note">' + (titles.length
        ? 'Choose up to 2 of your ' + titles.length + ' title' + (titles.length === 1 ? '' : 's') + ' to show beside your name.'
        : 'You have no titles yet. Claim one below or ask an admin for a custom title.') + '</span></div>' +
      '<button type="button" class="btn btn-outline btn-sm" data-action="open-profile">Choose titles</button>' +
    '</div>';
  }
  function renderAchievements() {
    var host = $('#achievementsList');
    if (!host) return;
    renderAchievementsMine();
    var errEl = $('#achievementsError');
    if (errEl) {
      errEl.hidden = !state.achievementsError;
      errEl.textContent = state.achievementsError || '';
    }
    if (!state.achievements || !state.achievements.length) {
      if (!state.achievementsError) {
        host.innerHTML = '<div class="card achievements-empty"><span class="spinner" aria-hidden="true"></span> Loading achievements…</div>';
      } else {
        host.innerHTML = '<div class="card achievements-empty"><p>Could not load achievements right now.</p><button type="button" class="btn btn-outline btn-sm" data-action="refresh-achievements">Try again</button></div>';
      }
      return;
    }
    var byKey = {};
    state.achievements.forEach(function (a) { if (a && a.key) byKey[a.key] = a; });
    host.innerHTML = ACHIEVEMENTS.map(function (info) {
      var a = byKey[info.key] || {};
      var claimed = !!a.claimed;
      var eligible = !!a.eligible;
      var isMystery = !!info.mystery;
      var revealed = !isMystery || claimed || eligible || !!a.revealed;
      if (!revealed) {
        return '<article class="card achievement-card is-mystery-locked" data-key="' + esc(info.key) + '">' +
          '<div class="achievement-head"><div class="achievement-status"><span class="ach-mystery-pill">Mystery</span></div>' +
          '<div class="achievement-title"><span class="ach-mystery-cover" role="img" aria-label="Hidden mystery title">???</span></div></div>' +
          '<p class="achievement-desc">' + esc(info.description) + '</p>' +
          '<p class="achievement-holders">Title &amp; condition hidden</p>' +
        '</article>';
      }
      var displayTitle = (a.name && String(a.name).trim()) || info.title;
      var displayStyle = (a.style && String(a.style).trim()) || info.style;
      var rawCount = a.holder_count;
      var count = rawCount == null ? null : Number(rawCount || 0);
      var countText = count == null
        ? 'Holder count hidden'
        : (count === 0
          ? 'No players have this title yet · admins excluded'
          : count + (count === 1 ? ' player has' : ' players have') + ' this title · admins excluded');
      return '<article class="card achievement-card' + (claimed ? ' is-claimed' : (eligible ? ' is-ready' : '')) + (isMystery ? ' is-mystery-revealed' : '') + '" data-key="' + esc(info.key) + '">' +
        '<div class="achievement-head"><div class="achievement-status">' + (claimed
          ? '<span class="ach-claimed"><span class="ach-tick" aria-hidden="true">✓</span> Claimed</span>'
          : (eligible
            ? '<button type="button" class="btn btn-primary btn-sm" data-action="claim-achievement" data-key="' + esc(info.key) + '">Claim title</button>'
            : '<span class="ach-locked">Not earned yet</span>')) + '</div>' +
        '<div class="achievement-title"><span class="player-title title-style-' + esc(displayStyle) + '">' + esc(displayTitle) + '</span></div></div>' +
        '<p class="achievement-desc">' + esc(info.description) + '</p>' +
        (info.condition ? '<p class="achievement-condition"><span class="achievement-condition-label">Condition</span>' + esc(info.condition) + '</p>' : '') +
        '<p class="achievement-holders">' + esc(countText) + '</p>' +
      '</article>';
    }).join('');
  }
  async function openAchievements() {
    if (state.route === 'lobby' && state.lobbyId) state.achievementsReturn = 'lobby';
    else if (state.route !== 'achievements') state.achievementsReturn = 'home';
    showView('achievements');
    try { window.scrollTo(0, 0); } catch (e) { /* ignore */ }
    state.achievements = null;
    state.achievementsError = '';
    state.frames = null;
    state.framesError = '';
    state.achievementTab = 'titles';
    setAchievementTab('titles');
    renderAchievements();
    renderFrames();
    await Promise.all([loadMyCosmetics(), loadFrames()]);
    updateProfileChrome();
    renderAchievementsMine();
    renderFrames();
    await loadAchievements();
    renderAchievements();
  }
  async function closeAchievements() {
    var back = state.achievementsReturn;
    if (back === 'lobby' && state.lobbyId) {
      showView('lobby');
      try { window.scrollTo(0, 0); } catch (e) { /* ignore */ }
      await refreshLobby({ silent: true });
    } else {
      showView('home');
      renderHome();
      if (state.user) {
        try { await loadHomeData(); } catch (e) { /* ignore */ }
      }
    }
  }

  async function handleDocumentClick(ev) {
    var closer = ev.target && ev.target.closest ? ev.target.closest('[data-close-dialog]') : null;
    if (closer) {
      closeDialog(closer.getAttribute('data-close-dialog'));
      return;
    }
    var target = ev.target && ev.target.closest ? ev.target.closest('[data-action]') : null;
    if (!target) return;
    var action = target.dataset.action;

    switch (action) {
      case 'open-profile':
        openProfileDialog({ required: false });
        return;
      case 'open-achievements':
        await openAchievements();
        return;
      case 'close-achievements':
        await closeAchievements();
        return;
      case 'refresh-achievements':
        state.achievementsError = '';
        renderAchievements();
        await loadAchievements();
        renderAchievements();
        return;
      case 'claim-achievement': {
        var claimKey = target.dataset.key;
        if (!claimKey || target.disabled) return;
        target.disabled = true;
        var claimOldLabel = target.textContent;
        target.textContent = 'Claiming…';
        try {
          var claimRes = await rpc('api_claim_achievement', { p_key: claimKey });
          var claimInfo = achievementInfo(claimKey);
          toast(claimRes && claimRes.already_claimed ? 'Title already claimed.' : 'Title claimed: ' + (claimInfo ? claimInfo.title : claimKey), 'good');
          await loadMyCosmetics();
          await loadAchievements();
          renderAchievements();
        } catch (e) {
          toast(formatError(e), 'error');
        } finally {
          if (target.isConnected) { target.disabled = false; target.textContent = claimOldLabel; }
        }
        return;
      }
      case 'achievement-tab':
        setAchievementTab(target.getAttribute('data-tab'));
        if (state.achievementTab === 'frames') renderFrames(); else renderAchievementsMine();
        return;
      case 'refresh-frames':
        state.framesError = '';
        renderFrames();
        await loadFrames();
        renderFrames();
        return;
      case 'claim-frame': {
        var frameKey = target.getAttribute('data-key');
        if (!frameKey || target.disabled) return;
        target.disabled = true;
        var frameOldLabel = target.textContent;
        target.textContent = 'Claiming…';
        try {
          var frameRes = await rpc('api_claim_frame', { p_key: frameKey });
          var frameMeta = frameInfo(frameKey);
          toast(frameRes && frameRes.already_claimed ? 'Frame already claimed.' : 'Frame unlocked: ' + (frameMeta ? frameMeta.title : frameKey), 'good');
          await loadMyCosmetics();
          updateProfileChrome();
          await loadFrames();
          renderFrames();
        } catch (e) {
          toast(formatError(e), 'error');
        } finally {
          if (target.isConnected) { target.disabled = false; target.textContent = frameOldLabel; }
        }
        return;
      }
      case 'equip-frame':
      case 'unequip-frame': {
        var equipKey = action === 'equip-frame' ? target.getAttribute('data-key') : null;
        if (action === 'equip-frame' && !equipKey) return;
        target.disabled = true;
        try {
          await rpc('api_set_equipped_frame', { p_frame: equipKey });
          await loadMyCosmetics();
          updateProfileChrome();
          await loadFrames();
          renderFrames();
          toast(equipKey ? 'Frame equipped.' : 'Frame unequipped.', 'good');
        } catch (e) {
          toast(formatError(e), 'error');
          target.disabled = false;
        }
        return;
      }
      case 'toggle-profile-title':
        toggleProfileTitle(target.dataset.titleKey);
        return;
      case 'toggle-activity-view':
        if (!state.isActivity) return;
        state.activityCompact = !state.activityCompact;
        applyActivityView();
        return;
      case 'start-ping':
        startConnectionCheck();
        return;
      case 'set-create-visibility':
        state.createPublic = target.dataset.public === '1';
        updateCreateVisibility();
        return;
      case 'toggle-visibility': {
        if (!isHost() || !state.session) return;
        var nextPublic = !state.session.is_public;
        await act(target, async function () {
          await rpc('api_set_room_visibility', { p_session_id: state.lobbyId, p_is_public: nextPublic });
          await refreshLobby({ silent: true });
          toast(nextPublic ? 'Room is now public — anyone can join from the home page.' : 'Room is now private — invite or code only.');
        });
        return;
      }
      case 'pick-mask': {
        var picked = target.dataset.maskId || '';
        state.profileMaskDraft = maskById(picked) ? picked : '';
        syncMaskPicker();
        return;
      }
      case 'toggle-sound':
        toggleSound();
        return;
      case 'dismiss-popup':
        hideMatchPopup();
        return;
      case 'copy-code':
        copyText(state.session ? state.session.code : '', 'Room code copied.');
        return;
      case 'copy-link':
        if (state.session) copyText(inviteUrl(state.session.code), 'Invite link copied.');
        return;
      case 'copy-friend':
        if (state.profile && state.profile.friend_code) copyText(state.profile.friend_code, 'Friend code copied.');
        else toast('Add a friend code in your profile first.', 'error');
        return;
      case 'copy-opponent-code':
        copyText(target.dataset.code || '', 'Friend code copied.');
        return;
      case 'copy-invite-code':
        copyText(target.dataset.code || '', 'Claim code copied.');
        return;
      case 'copy-invite-link':
        if (target.dataset.code) copyText(claimUrl(target.dataset.code), 'Claim link copied.');
        return;
      case 'side-tab':
        state.sideTab = target.dataset.tab === 'history' ? 'history' : 'standings';
        renderSide();
        return;
      case 'open-match':
        openMatchDialog(target.dataset.matchId);
        return;
      case 'home-history':
        openSessionHistory(target.dataset.sessionId);
        return;
      case 'download-history-csv':
        downloadHistoryCsv();
        return;
      case 'open-invite':
        openInviteDialog();
        return;
      case 'join-public-room': {
        var publicRoomId = target.dataset.roomId || '';
        if (!publicRoomId) return;
        if (!state.profile) { openProfileDialog({ required: true }); return; }
        await withBusyButton(target, async function () {
          try {
            var joined = await rpc('api_join_public_room', { p_session_id: publicRoomId });
            showHomeNotice('');
            await joinAndEnter(joined);
          } catch (e) {
            if (await recoverActiveRoomFromConflict(e)) return;
            toast(formatError(e), 'error');
            loadPublicRooms();
          }
        }, 'Joining…');
        return;
      }
      case 'home-rejoin': {
        var joinCode = target.dataset.code || '';
        await act(target, async function () {
          var sess = await rpc('api_join_session', { p_code: joinCode });
          showHomeNotice('');
          await joinAndEnter(sess);
        });
        return;
      }
      case 'set-ready': {
        var ready = target.dataset.ready === '1';
        await act(target, async function () {
          var res = await rpc('api_set_ready', { p_session_id: state.lobbyId, p_ready: ready });
          await refreshLobby({ silent: true });
          if (res && res.ok === false) toast(res.message || 'You cannot ready up with your current tags.', 'error');
        });
        return;
      }
      case 'set-break': {
        var onBreak = target.dataset.break === '1';
        await act(target, async function () {
          var res = await rpc('api_set_break', { p_session_id: state.lobbyId, p_break: onBreak });
          await refreshLobby({ silent: true });
          if (res && res.ok === false) toast(res.message || 'Change your tags to match this room before leaving the breakroom.', 'error');
        });
        return;
      }
      case 'edit-score':
        state.editingScore = true;
        state.scoreDraft = null;
        renderLobby();
        return;
      case 'cancel-edit-score':
        state.editingScore = false;
        state.scoreDraft = null;
        renderLobby();
        return;
      case 'set-mode': {
        var mode = target.dataset.mode;
        if (!state.session || state.session.matchmaking_mode === mode) return;
        var modeBeforeMatch = state.myMatch ? state.myMatch.id : null;
        await act(target, async function () {
          await rpc('api_set_mode', { p_session_id: state.lobbyId, p_mode: mode });
          state.selected.clear();
          await refreshLobby({ silent: true });
          var modeAfterMatch = state.myMatch ? state.myMatch.id : null;
          if (modeAfterMatch === modeBeforeMatch) toast(mode === 'auto' ? 'Automatic queue on.' : 'Manual pairing on.');
        });
        return;
      }
      case 'toggle-cross-region': {
        if (!isHost() || !state.session) return;
        var nextCross = !state.session.allow_cross_region;
        await act(target, async function () {
          var res = await rpc('api_set_room_cross_region', { p_session_id: state.lobbyId, p_allow_cross_region: nextCross });
          await refreshLobby({ silent: true });
          var moved = res && res.moved_to_break ? Number(res.moved_to_break) : 0;
          toast(nextCross
            ? 'Cross-region play on.'
            : 'Cross-region play off.' + (moved ? ' ' + moved + (moved === 1 ? ' player moved' : ' players moved') + ' to the breakroom.' : ''));
        });
        return;
      }
      case 'pair-now': {
        await act(target, async function () {
          var res = await rpc('api_pair_ready_now', { p_session_id: state.lobbyId });
          await refreshLobby({ silent: true });
          if (res && res.paired > 0) {
            if (!state.myMatch) toast('Paired ' + res.paired + (res.paired === 1 ? ' match.' : ' matches.'));
          } else if (res) {
            toast('No Ready players to pair.');
          }
        });
        return;
      }
      case 'toggle-option': {
        if (!isHost() || !state.session || state.session.matchmaking_mode !== 'auto') return;
        var opt = target.dataset.option;
        var newPrefer = !!state.session.prefer_new_opponents;
        var newBalance = !!state.session.balance_elo;
        if (opt === 'prefer_new') newPrefer = !newPrefer;
        else if (opt === 'balance_elo') newBalance = !newBalance;
        else return;
        await act(target, async function () {
          await rpc('api_set_matchmaking_options', {
            p_session_id: state.lobbyId,
            p_prefer_new: newPrefer,
            p_balance_elo: newBalance
          });
          await refreshLobby({ silent: true });
          toast(opt === 'prefer_new'
            ? ('New opponents first ' + (newPrefer ? 'on.' : 'off.'))
            : ('Hidden Elo balance ' + (newBalance ? 'on.' : 'off.')));
        });
        return;
      }
      case 'pair-selected': {
        var chosen = Array.from(state.selected);
        if (chosen.length !== 2) { toast('Select two Ready players first.', 'error'); return; }
        await act(target, async function () {
          await rpc('api_draw_match', { p_session_id: state.lobbyId, p_player_a: chosen[0], p_player_b: chosen[1] });
          state.selected.clear();
          await refreshLobby({ silent: true });
          if (!state.myMatch) toast('Players paired.');
        });
        return;
      }
      case 'toggle-select': {
        var seatId = target.dataset.playerId;
        if (!seatId) return;
        if (state.selected.has(seatId)) state.selected.delete(seatId);
        else if (state.selected.size >= 2) toast('Only two Ready players can be paired at once.', 'error');
        else state.selected.add(seatId);
        renderLobby();
        return;
      }
      case 'break-player': {
        var bpid = target.dataset.playerId;
        await act(target, async function () {
          await rpc('api_move_to_break', { p_session_id: state.lobbyId, p_player_id: bpid });
          state.selected.delete(bpid);
          await refreshLobby({ silent: true });
        });
        return;
      }
      case 'return-player': {
        var rpid = target.dataset.playerId;
        await act(target, async function () {
          await rpc('api_return_to_pool', { p_session_id: state.lobbyId, p_player_id: rpid });
          await refreshLobby({ silent: true });
        });
        return;
      }
      case 'make-host': {
        var mhPid = target.dataset.playerId;
        var mhSeat = state.players.find(function (p) { return p.id === mhPid; });
        if (!mhSeat || !mhSeat.user_id) { toast('That player cannot be made host.', 'error'); return; }
        var mhName = mhSeat.display_name;
        var mhOk = await askConfirm({
          title: 'Transfer host?',
          body: 'Make ' + mhName + ' the host? You keep your seat but will lose host controls.',
          confirmLabel: 'Transfer host',
          danger: false
        });
        if (!mhOk) return;
        await act(target, async function () {
          await rpc('api_transfer_host', { p_session_id: state.lobbyId, p_new_host_id: mhSeat.user_id });
          await refreshLobby({ silent: true });
          toast('Host transferred to ' + mhName + '.');
        });
        return;
      }
      case 'remove-player': {
        var rpPid = target.dataset.playerId;
        var rpName = target.dataset.name || 'this player';
        var rpMatched = target.dataset.matched === '1';
        var rpSeat = state.players.find(function (p) { return p.id === rpPid; });
        var rpInvited = rpSeat && rpSeat.state === 'invited';
        var rpOk = await askConfirm({
          title: rpInvited ? 'Delete invite?' : 'Remove player?',
          body: rpInvited
            ? 'Delete the invite seat for ' + rpName + '?'
            : (rpMatched
              ? rpName + ' is in an active match. Removing them will void that match and they will need a new invite to return.'
              : 'Remove ' + rpName + ' from this room? They will need a new invite to return.'),
          confirmLabel: rpInvited ? 'Delete invite' : 'Remove',
          danger: true
        });
        if (!rpOk) return;
        await act(target, async function () {
          await rpc('api_remove_player', { p_session_id: state.lobbyId, p_player_id: rpPid });
          state.selected.delete(rpPid);
          await refreshLobby({ silent: true });
          toast(rpInvited ? 'Invite deleted.' : rpName + ' removed.');
        });
        return;
      }
      case 'host-result':
        openResultDialog(target.dataset.matchId);
        return;
      case 'void-match': {
        var vmId = target.dataset.matchId;
        if (!vmId) return;
        var vmRes = await askConfirm({
          title: 'Void this match?',
          body: 'Voided matches stay in history but do not count toward standings. Active matches return both players to the pool.',
          confirmLabel: 'Void match',
          danger: true,
          withReason: true
        });
        if (!vmRes) return;
        await act(target, async function () {
          await rpc('api_void_match', { p_match_id: vmId, p_reason: (vmRes && vmRes.reason) || null });
          if (dialogIsOpen('matchDialog')) closeDialog('matchDialog');
          if (state.route === 'lobby' && state.lobbyId) await refreshLobby({ silent: true });
          toast('Match voided.');
        });
        return;
      }
      case 'leave-session': {
        var lvMatch = state.myMatch && (state.myMatch.status === 'active' || state.myMatch.status === 'disputed') ? state.myMatch : null;
        var lvOpp = lvMatch ? opponentName(lvMatch) : '';
        var lvOk = await askConfirm({
          title: lvMatch ? 'Forfeit this match and leave?' : 'Leave this room?',
          body: lvMatch
            ? 'Leaving now forfeits your match against ' + lvOpp + ' and awards them the win. Your seat will be released and you will return to the home screen.'
            : 'Your seat will be released and you will return to the home screen.',
          confirmLabel: lvMatch ? 'Forfeit & leave' : 'Leave room',
          danger: true
        });
        if (!lvOk) return;
        await act(target, async function () {
          var lvRes = await rpc('api_leave_session', { p_session_id: state.lobbyId });
          leaveLobbyLocal();
          clearUrl();
          showView('home');
          renderHome();
          await loadHomeData();
          if (lvMatch || (lvRes && lvRes.forfeited)) {
            toast(lvMatch ? 'Match forfeited — ' + lvOpp + ' awarded the win. You left the room.' : 'Match forfeited. You left the room.');
          } else {
            toast('You left the room.');
          }
        });
        return;
      }
      case 'end-session': {
        var endOk = await askConfirm({
          title: 'End this room?',
          body: 'The room closes for everyone. Active matches are voided and the history stays available.',
          confirmLabel: 'End room',
          danger: true
        });
        if (!endOk) return;
        await act(target, async function () {
          await rpc('api_end_session', { p_session_id: state.lobbyId });
          leaveLobbyLocal();
          clearUrl();
          showView('home');
          renderHome();
          await loadHomeData();
          toast('Room ended.');
        });
        return;
      }
      default:
        return;
    }
  }

  function handleDocumentInput(ev) {
    var t = ev.target;
    if (!t) return;
    if (t.id === 'profileName') {
      syncMaskPicker();
      return;
    }
    if (t.id === 'maskSearch') {
      filterMaskGrid(t.value);
      return;
    }
    if (t.id === 'joinCode' || t.id === 'claimCode') {
      var v = t.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      if (v !== t.value) t.value = v;
      return;
    }
    if (t.id === 'scoreFor' || t.id === 'scoreOpp') {
      var form = t.closest('#scoreForm');
      if (!form) return;
      var f = form.querySelector('#scoreFor'), o = form.querySelector('#scoreOpp');
      state.scoreDraft = { matchId: form.dataset.matchId, for: f ? f.value : '', opp: o ? o.value : '' };
    }
  }
  function handleDocumentKeydown(ev) {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    var t = ev.target;
    if (!t || !t.classList || !t.classList.contains('hist-item')) return;
    ev.preventDefault();
    if (t.dataset.matchId) openMatchDialog(t.dataset.matchId);
  }

  function bindEvents() {
    $('#profileBtn').addEventListener('click', function () {
      if (state.user) openProfileDialog({ required: false });
    });
    $('#brandBtn').addEventListener('click', function () {
      if (state.route === 'home') {
        try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (e) { window.scrollTo(0, 0); }
      } else {
        try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (e) { window.scrollTo(0, 0); }
      }
    });
    $('#profileForm').addEventListener('submit', function (ev) {
      ev.preventDefault();
      saveProfileFromForm();
    });
    $('#profileCloseX').addEventListener('click', function () {
      if (!state.profileRequired) closeDialog('profileDialog');
    });
    $('#profileCancelBtn').addEventListener('click', function () {
      if (!state.profileRequired) closeDialog('profileDialog');
    });
    $('#profileDialog').addEventListener('cancel', function (ev) {
      if (state.profileRequired) ev.preventDefault();
    });
    ['createRegion', 'createPlatform', 'createMod'].forEach(function (id) {
      var el = $('#' + id);
      if (!el) return;
      el.addEventListener('change', function () {
        if (id === 'createRegion') state.createRegion = el.value;
        else if (id === 'createPlatform') state.createPlatform = el.value;
        else state.createMod = el.value;
      });
    });
    $('#createForm').addEventListener('submit', handleCreate);
    $('#joinForm').addEventListener('submit', handleJoin);
    $('#claimForm').addEventListener('submit', handleClaim);
    $('#refreshHomeBtn').addEventListener('click', refreshHome);
    $('#bootRetry').addEventListener('click', function () { location.reload(); });
    $('#inviteForm').addEventListener('submit', handleInviteSubmit);
    $('#resultForm').addEventListener('submit', saveResultFromForm);
    $('#chatForm').addEventListener('submit', handleChatSubmit);
    $('#inviteCopyCode').addEventListener('click', function () {
      copyText($('#inviteResultCode').textContent, 'Claim code copied.');
    });
    $('#inviteCopyLink').addEventListener('click', function () {
      copyText($('#inviteResultLink').value, 'Claim link copied.');
    });
    document.addEventListener('submit', function (ev) {
      if (ev.target && ev.target.id === 'scoreForm') {
        ev.preventDefault();
        submitScoreForm(ev.target);
      }
    });
    document.addEventListener('pointerdown', unlockAudio, { passive: true });
    document.addEventListener('keydown', unlockAudio);
    updateSoundToggles();
    document.addEventListener('click', handleDocumentClick);
    document.addEventListener('input', handleDocumentInput);
    document.addEventListener('keydown', handleDocumentKeydown);
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) return;
      if (state.route === 'lobby' && state.lobbyId) refreshLobby({ silent: true });
      else if (state.route === 'home' && state.booted) loadPublicRooms();
    });
    var panel = $('#publicRoomsPanel');
    if (panel) panel.addEventListener('toggle', function () {
      if (panel.open && state.route === 'home' && state.user) loadPublicRooms();
    });
    window.setInterval(function () {
      if (state.booted && state.route === 'home' && state.user && !document.hidden) loadPublicRooms();
    }, 15000);
    window.addEventListener('pagehide', function () {
      if (state.isActivity) activityAutoLeave();
    });
    window.addEventListener('beforeunload', function () {
      if (state.isActivity) activityAutoLeave();
    });
    window.addEventListener('pageshow', function (ev) {
      if (state.isActivity && ev.persisted) {
        state.activityQuitSent = false;
        if (state.route === 'lobby' && state.lobbyId) refreshLobby({ silent: true });
      }
    });
    window.addEventListener('online', function () {
      if (state.route === 'lobby' && state.lobbyId) refreshLobby({ silent: true });
      else if (state.route === 'home' && state.booted) loadHomeData();
    });
  }

  bindEvents();
  boot();

})();
