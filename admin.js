(function () {
  'use strict';

  var cfg = window.MATCH_DRAW_CONFIG || {};
  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };
  // Discord Activity navigation must keep frame_id / instance_id / launch_id query params.
  (function preserveActivityQuery() {
    var qs = location.search || '';
    if (!qs) return;
    document.querySelectorAll('a[href="./"]').forEach(function (a) { a.href = './' + qs; });
  })();

  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function formatError(err) {
    if (!err) return 'Something went wrong.';
    var msg = err.message || err.error_description || err.details || err.hint || String(err);
    if (err.code) msg += ' (' + err.code + ')';
    return msg;
  }
  function isMissingFunction(err) {
    var code = err && err.code;
    var msg = String((err && err.message) || '');
    return code === 'PGRST202' || code === '42883' || /could not find the function|schema cache|does not exist/i.test(msg);
  }

  var state = {
    client: null,
    session: null,
    user: null,
    me: null,
    results: [],
    selected: null,
    masks: Array.isArray(window.ABSOLVER_MASKS) ? window.ABSOLVER_MASKS : [],
    searching: false,
    saving: false,
    rooms: [],
    roomsLoading: false,
    endingRoomId: null,
    confirmEndRoomId: null,
    achievementBusy: false,
    frameBusy: false
  };
  var TITLE_STYLES = ['founder', 'gold', 'ember', 'frost', 'neon', 'lion', 'emperor', 'sweater', 'overlord', 'fold', 'sixtyseven', 'disciple', 'lag', 'prospect', 'friendly', 'noob', 'smile'];
  var ACHIEVEMENTS = [
    { key: 'lion', title: 'The Lion', style: 'lion' },
    { key: 'emperor', title: 'The Emperor', style: 'emperor' },
    { key: 'sweater', title: 'Ugly Sweater Gang', style: 'sweater' },
    { key: 'overlord', title: 'OVERLORD', style: 'overlord' },
    { key: 'fold', title: 'Legend of the Fold', style: 'fold' },
    { key: 'sixtyseven', title: '67', style: 'sixtyseven' },
    { key: 'disciple', title: 'Grand Disciple', style: 'disciple' },
    { key: 'lag', title: 'LAG', style: 'lag' },
    { key: 'prospect', title: 'Lost Prospect', style: 'prospect' },
    { key: 'friendly', title: 'Friendly', style: 'friendly' },
    { key: 'noob', title: 'NOOB', style: 'noob' },
    { key: 'smile', title: ':)', style: 'smile' }
  ];

  var FRAMES = [
    { key: 'christmas_hat', title: 'Christmas Hat', file: 'assets/frames/santa-hat.png' },
    { key: 'cat_ears', title: 'Cat Ears', file: 'assets/frames/cat-ears.png' }
  ];

  var MASK_BY_ID = {};
  state.masks.forEach(function (m) { if (m && m.id) MASK_BY_ID[m.id] = m; });

  function maskById(id) {
    if (!id) return null;
    return MASK_BY_ID[id] || null;
  }
  function initials(name) {
    var parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }
  function safeSkinUrl(url) {
    var u = String(url || '').trim();
    if (!u) return '';
    return /^(https?:\/\/|\/|assets\/)/i.test(u) ? u : '';
  }
  function previewAvatarHtml(name, avatarId, skinUrl) {
    var skin = safeSkinUrl(skinUrl);
    if (skin) return '<span class="avatar avatar--skin" aria-hidden="true"><img src="' + esc(skin) + '" alt=""></span>';
    var m = maskById(avatarId);
    if (m) return '<span class="avatar avatar--mask" aria-hidden="true"><img src="' + esc(m.file) + '" alt=""></span>';
    return '<span class="avatar" style="background:#6b5a49;color:#f8f1e5" aria-hidden="true">' + esc(initials(name)) + '</span>';
  }
  function titleHtml(title, style) {
    var t = String(title || '').trim();
    if (!t) return '';
    var s = style || 'founder';
    if (TITLE_STYLES.indexOf(s) < 0) s = 'founder';
    return '<span class="player-title title-style-' + esc(s) + '">' + esc(t) + '</span>';
  }
  function regionLabel(v) {
    var map = { NA: 'NA', EU: 'EU', ASIA: 'ASIA', OCE: 'OCE', LATAM: 'LATAM', RU: 'RU', CN: 'CN' };
    return map[v] || '';
  }
  function tagsHtml(u) {
    if (!u) return '';
    var parts = [];
    if (u.region) parts.push('<span class="tag tag-region tag-region--' + esc(String(u.region).toLowerCase()) + '">' + esc(regionLabel(u.region)) + '</span>');
    if (u.platform) parts.push('<span class="tag tag-platform tag-platform--' + esc(String(u.platform).toLowerCase()) + '">' + esc(String(u.platform).toUpperCase()) + '</span>');
    if (u.game_mod) parts.push('<span class="tag tag-mod tag-mod--' + esc(String(u.game_mod).toLowerCase()) + '">' + esc(String(u.game_mod).toUpperCase()) + '</span>');
    if (u.avatar_skin_url) parts.push('<span class="tag tag-flag tag-flag--skin">Skin</span>');
    if (u.avatar_frame_url) parts.push('<span class="tag tag-flag tag-flag--cross">Frame</span>');
    return parts.length ? '<span class="tag-list">' + parts.join('') + '</span>' : '';
  }
  function titleBadgeFor(u) {
    if (!u) return '';
    var list = Array.isArray(u.titles) ? u.titles.filter(function (t) {
      return t && String(t.key || '').trim() && String(t.text || '').trim();
    }).slice(0, 2) : [];
    if (!list.length) {
      return u.title ? ' ' + titleHtml(u.title, u.title_style) : '';
    }
    return ' <span class="player-titles">' + list.map(function (t) {
      return titleHtml(t.text, t.style || 'founder');
    }).join('') + '</span>';
  }

  async function rpc(fn, args) {
    var res = await state.client.rpc(fn, args || {});
    if (res.error) throw res.error;
    return res.data;
  }

  function hideLoading() {
    var loading = $('#adminLoading');
    if (loading) loading.hidden = true;
  }
  function showGate(message) {
    hideLoading();
    $('#adminGate').hidden = false;
    $('#adminApp').hidden = true;
    $('#adminGateText').textContent = message;
  }
  function showAdminApp() {
    hideLoading();
    $('#adminGate').hidden = true;
    $('#adminApp').hidden = false;
  }
  function setSearchMeta(text, isError) {
    var el = $('#adminSearchMeta');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('is-error', !!isError);
  }
  function showEditError(message) {
    var el = $('#adminEditError');
    if (!el) return;
    el.hidden = !message;
    el.textContent = message || '';
  }
  function showNote(message, isError) {
    var el = $('#adminEditNote');
    if (!el) return;
    el.hidden = !message;
    el.textContent = message || '';
    el.classList.toggle('is-error', !!isError);
  }
  function showRoomsError(message) {
    var el = $('#adminRoomsError');
    if (!el) return;
    el.hidden = !message;
    el.textContent = message || '';
    if (message && el.scrollIntoView) {
      try { el.scrollIntoView({ block: 'nearest' }); } catch (e) { /* ignore */ }
    }
  }

  function ownedAchievementKeys(u) {
    var map = {};
    if (!u) return map;
    (Array.isArray(u.owned_titles) ? u.owned_titles : []).forEach(function (t) {
      if (t && t.key && t.key !== 'custom') map[t.key] = true;
    });
    return map;
  }
  function renderAdminAchievements(u) {
    var host = $('#adminAchievementList');
    if (!host) return;
    if (!u) { host.innerHTML = ''; return; }
    var owned = ownedAchievementKeys(u);
    var busy = state.achievementBusy;
    host.innerHTML = ACHIEVEMENTS.map(function (a) {
      var has = !!owned[a.key];
      return '<div class="admin-achievement-row' + (has ? ' is-owned' : '') + '">' +
        '<span class="admin-achievement-title">' + titleHtml(a.title, a.style) + '</span>' +
        (has
          ? '<span class="admin-ach-state">✓ Granted</span><button type="button" class="btn btn-ghost btn-sm" data-admin-ach="' + esc(a.key) + '" data-grant="0"' + (busy ? ' disabled' : '') + '>Revoke</button>'
          : '<button type="button" class="btn btn-outline btn-sm" data-admin-ach="' + esc(a.key) + '" data-grant="1"' + (busy ? ' disabled' : '') + '>Grant</button>') +
      '</div>';
    }).join('');
  }
  function ownedFrameKeys(u) {
    var map = {};
    if (!u) return map;
    (Array.isArray(u.owned_frames) ? u.owned_frames : []).forEach(function (f) {
      if (f && f.key) map[f.key] = true;
    });
    return map;
  }
  function renderAdminFrames(u) {
    var host = $('#adminFrameList');
    if (!host) return;
    if (!u) { host.innerHTML = ''; return; }
    var owned = ownedFrameKeys(u);
    var busy = state.frameBusy;
    host.innerHTML = FRAMES.map(function (f) {
      var has = !!owned[f.key];
      return '<div class="admin-achievement-row admin-frame-row' + (has ? ' is-owned' : '') + '">' +
        '<span class="admin-frame-thumb"><img src="' + esc(f.file) + '" alt=""></span>' +
        '<span class="admin-achievement-title"><span class="admin-frame-name">' + esc(f.title) + '</span></span>' +
        (has
          ? '<span class="admin-ach-state">✓ Granted</span><button type="button" class="btn btn-ghost btn-sm" data-admin-frame="' + esc(f.key) + '" data-grant="0"' + (busy ? ' disabled' : '') + '>Revoke</button>'
          : '<button type="button" class="btn btn-outline btn-sm" data-admin-frame="' + esc(f.key) + '" data-grant="1"' + (busy ? ' disabled' : '') + '>Grant</button>') +
      '</div>';
    }).join('');
  }
  async function grantFrameAchievement(key, granted) {
    if (!state.client || !state.selected || state.frameBusy) return;
    var meta = FRAMES.filter(function (f) { return f.key === key; })[0];
    if (!meta) return;
    state.frameBusy = true;
    showEditError('');
    renderAdminFrames(state.selected);
    try {
      var res = await rpc('api_admin_set_frame_achievement', {
        p_user_id: state.selected.user_id,
        p_key: key,
        p_granted: !!granted
      });
      if (!res || !res.ok) throw new Error('The server did not confirm the change.');
      if (Array.isArray(res.owned_frames)) state.selected.owned_frames = res.owned_frames;
      if (typeof res.equipped_frame !== 'undefined') state.selected.equipped_frame = res.equipped_frame;
      state.results = state.results.map(function (r) {
        return r.user_id === state.selected.user_id ? Object.assign({}, r, state.selected) : r;
      });
      renderResults();
      renderAdminFrames(state.selected);
      if (granted) {
        showNote(res.already_had ? meta.title + ' was already granted.' : 'Granted ' + meta.title + ' frame to ' + (state.selected.display_name || 'player') + '.');
      } else {
        showNote('Revoked ' + meta.title + ' frame from ' + (state.selected.display_name || 'player') + '.');
      }
    } catch (e) {
      console.error('Admin grant frame failed', e);
      showEditError(formatError(e) + (isMissingFunction(e) ? ' — Run migration 0018_avatar_frames.sql first.' : ''));
    } finally {
      state.frameBusy = false;
      renderAdminFrames(state.selected);
    }
  }
  async function grantAchievement(key, granted) {
    if (!state.client || !state.selected || state.achievementBusy) return;
    var meta = ACHIEVEMENTS.filter(function (a) { return a.key === key; })[0];
    if (!meta) return;
    state.achievementBusy = true;
    showEditError('');
    renderAdminAchievements(state.selected);
    try {
      var res = await rpc('api_admin_grant_achievement', {
        p_user_id: state.selected.user_id,
        p_key: key,
        p_granted: !!granted
      });
      if (!res || !res.ok) throw new Error('The server did not confirm the change.');
      state.selected.owned_titles = Array.isArray(res.owned_titles) ? res.owned_titles : state.selected.owned_titles;
      state.selected.titles = Array.isArray(res.titles) ? res.titles : state.selected.titles;
      if (Array.isArray(res.display_titles) || res.display_titles === null) state.selected.display_titles = res.display_titles;
      state.results = state.results.map(function (r) {
        return r.user_id === state.selected.user_id ? Object.assign({}, r, state.selected) : r;
      });
      renderResults();
      $('#adminEditName').innerHTML = esc(state.selected.display_name || 'Unnamed') + titleBadgeFor(state.selected);
      renderAdminAchievements(state.selected);
      if (granted) {
        showNote(res.already_had ? meta.title + ' was already granted.' : 'Granted ' + meta.title + ' to ' + (state.selected.display_name || 'player') + '.');
      } else {
        showNote('Revoked ' + meta.title + ' from ' + (state.selected.display_name || 'player') + '.');
      }
    } catch (e) {
      console.error('Admin grant achievement failed', e);
      showEditError(formatError(e) + (isMissingFunction(e) ? ' — Run migration 0016_admin_grant_achievements.sql first.' : ''));
    } finally {
      state.achievementBusy = false;
      renderAdminAchievements(state.selected);
    }
  }

  function populateMaskSelect() {
    var sel = $('#editAvatarMask');
    if (!sel) return;
    var html = '<option value="">Initial / no mask</option>';
    state.masks.forEach(function (m) {
      if (!m || !m.id) return;
      html += '<option value="' + esc(m.id) + '">' + esc(m.name || m.id) + '</option>';
    });
    sel.innerHTML = html;
  }

  function renderResults() {
    var host = $('#adminResults');
    if (!host) return;
    if (!state.results.length) {
      host.innerHTML = '<p class="admin-hint">No players matched that search.</p>';
      return;
    }
    host.innerHTML = state.results.map(function (u) {
      var active = state.selected && state.selected.user_id === u.user_id;
      var handle = u.discord_username ? '@' + u.discord_username : (u.discord_global_name || 'No Discord link');
      var meta = handle;
      if (u.discord_user_id) meta += ' · Discord ID ' + u.discord_user_id;
      meta += ' · ' + u.user_id;
      return '<button type="button" class="admin-result' + (active ? ' is-selected' : '') + '" data-user-id="' + esc(u.user_id) + '">' +
        '<span class="admin-result-name"><strong>' + esc(u.display_name || 'Unnamed') + '</strong>' + titleBadgeFor(u) + '</span>' +
        '<span class="admin-result-meta">' + esc(meta) + '</span>' +
        (tagsHtml(u) ? '<span class="admin-result-tags">' + tagsHtml(u) + '</span>' : '') +
      '</button>';
    }).join('');
  }

  function renderPreview() {
    var host = $('#adminPreview');
    if (!host) return;
    var name = $('#editDisplayName').value.trim() || 'Player';
    var title = $('#editTitle').value.trim();
    var style = $('#editTitleStyle').value || 'founder';
    var mask = $('#editAvatarMask').value || null;
    var skin = $('#editSkinUrl').value.trim();
    var p = {
      region: $('#editRegion').value || '',
      platform: $('#editPlatform').value || '',
      game_mod: $('#editGameMod').value || ''
    };
    host.innerHTML = previewAvatarHtml(name, mask, skin) +
      '<strong>' + esc(name) + '</strong>' + (title ? ' ' + titleHtml(title, style) : '') +
      (tagsHtml(p) || '');
  }

  function fillForm(u) {
    if (!u) return;
    $('#adminEditCard').hidden = false;
    $('#adminEditName').innerHTML = esc(u.display_name || 'Unnamed') + titleBadgeFor(u);
    var meta = [];
    if (u.discord_username) meta.push('@' + u.discord_username);
    else if (u.discord_global_name) meta.push(u.discord_global_name);
    if (u.discord_user_id) meta.push('Discord ID ' + u.discord_user_id);
    meta.push(u.user_id);
    $('#adminEditId').textContent = meta.join(' · ');
    $('#editDisplayName').value = u.display_name || '';
    $('#editFriendCode').value = u.friend_code || '';
    $('#editAvatarMask').value = u.avatar || '';
    $('#editRegion').value = u.region || '';
    $('#editPlatform').value = u.platform || '';
    $('#editGameMod').value = u.game_mod || '';
    $('#editTitle').value = u.title || '';
    $('#editTitleStyle').value = u.title_style || 'founder';
    $('#editSkinUrl').value = u.avatar_skin_url || '';
    renderAdminAchievements(u);
    renderAdminFrames(u);
    showEditError('');
    showNote('');
    renderPreview();
  }

  function selectUser(userId) {
    var u = state.results.filter(function (r) { return r.user_id === userId; })[0];
    if (!u) return;
    state.selected = Object.assign({}, u);
    renderResults();
    fillForm(state.selected);
  }

  async function runSearch() {
    if (!state.client || state.searching) return;
    var q = $('#adminSearchInput').value.trim();
    state.searching = true;
    var btn = $('#adminSearchBtn');
    if (btn) { btn.disabled = true; btn.textContent = 'Searching…'; }
    setSearchMeta('Searching…');
    try {
      var rows = await rpc('api_admin_search_users', { p_query: q });
      state.results = Array.isArray(rows) ? rows : [];
      state.selected = null;
      $('#adminEditCard').hidden = true;
      renderResults();
      setSearchMeta(q
        ? state.results.length + ' result' + (state.results.length === 1 ? '' : 's') + ' for “' + q + '”'
        : 'Recent players · ' + state.results.length + ' shown');
    } catch (e) {
      console.error('Admin search failed', e);
      setSearchMeta('Search failed: ' + formatError(e), true);
    } finally {
      state.searching = false;
      if (btn) { btn.disabled = false; btn.textContent = 'Search'; }
    }
  }

  async function saveUser(ev) {
    if (ev) ev.preventDefault();
    if (!state.client || !state.selected || state.saving) return;
    showEditError('');
    showNote('');
    var name = $('#editDisplayName').value.trim();
    if (!name) { showEditError('Enter a display name.'); return; }
    var skin = $('#editSkinUrl').value.trim();
    if (skin && !safeSkinUrl(skin)) {
      showEditError('Skin image URL must start with http://, https://, / or assets/.');
      return;
    }
    var payload = {
      p_user_id: state.selected.user_id,
      p_display_name: name,
      p_friend_code: $('#editFriendCode').value.trim() || null,
      p_avatar: $('#editAvatarMask').value || null,
      p_region: $('#editRegion').value || null,
      p_platform: $('#editPlatform').value || null,
      p_game_mod: $('#editGameMod').value || null,
      p_title: $('#editTitle').value.trim() || null,
      p_title_style: $('#editTitleStyle').value || 'founder',
      p_avatar_skin_url: skin || null,
      p_avatar_frame_url: (state.selected && state.selected.avatar_frame_url) || null
    };
    state.saving = true;
    var btn = $('#adminSaveBtn');
    var oldText = btn ? btn.textContent : 'Save changes';
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    try {
      var res = await rpc('api_admin_update_user', payload);
      var user = res && res.user ? res.user : null;
      if (user) {
        state.selected = Object.assign({}, state.selected, user);
        state.results = state.results.map(function (r) { return r.user_id === user.user_id ? Object.assign({}, r, user) : r; });
        renderResults();
        fillForm(state.selected);
      }
      showNote('Saved.');
    } catch (e) {
      console.error('Admin save failed', e);
      showEditError(formatError(e));
    } finally {
      state.saving = false;
      if (btn) { btn.disabled = false; btn.textContent = oldText; }
    }
  }

  function formatWhen(value) {
    if (!value) return '';
    var d = new Date(value);
    if (isNaN(d.getTime())) return String(value);
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function setRoomsMeta(text, isError) {
    var el = $('#adminRoomsMeta');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('is-error', !!isError);
  }

  function roomJoinUrl(code) {
    var raw = String(window.MATCH_DRAW_ACTIVITY_PARAMS || location.search || '').replace(/^\?/, '');
    var params = new URLSearchParams(raw);
    params.set('join', code);
    return './?' + params.toString();
  }

  function renderRooms() {
    var host = $('#adminRooms');
    if (!host) return;
    if (!state.rooms.length) {
      host.innerHTML = '<p class="admin-rooms-empty">No rooms matched this filter.</p>';
      return;
    }
    host.innerHTML = state.rooms.map(function (r) {
      var live = r.status === 'live';
      var ending = state.endingRoomId === r.id;
      var hostName = r.host_name || (r.is_host ? 'You' : (r.host_id ? 'Unknown host' : 'No host'));
      var players = Number(r.player_count || 0);
      var matches = Number(r.match_count || 0);
      var extraTags = [
        r.is_public ? 'Public' : 'Private',
        r.matchmaking_mode === 'auto' ? 'Auto pair' : 'Manual pair',
        'First to ' + (r.race_to || 3)
      ];
      var meta = [];
      meta.push('<span>Host <strong>' + esc(hostName) + '</strong>' + (r.is_host ? ' (you)' : '') + '</span>');
      meta.push('<span>Started ' + esc(formatWhen(r.created_at)) + '</span>');
      if (!live && r.ended_at) meta.push('<span>Ended ' + esc(formatWhen(r.ended_at)) + '</span>');
      if (!live) meta.push('<span class="admin-room-reason">' + esc(r.end_reason || 'Ended') + '</span>');
      meta.push('<span>' + esc(players + (players === 1 ? ' player' : ' players') + ' · ' + matches + (matches === 1 ? ' active match' : ' active matches')) + '</span>');
      var actions = '';
      if (live) {
        if (state.confirmEndRoomId === r.id && !ending) {
          actions = '<div class="admin-room-confirm">' +
            '<span class="admin-room-confirm-text">End this room now? Active matches will be voided and players sent home.</span>' +
            '<div class="admin-room-actions">' +
              '<button type="button" class="btn btn-danger btn-sm" data-room-end-confirm="' + esc(r.id) + '">Yes, end room</button>' +
              '<button type="button" class="btn btn-ghost btn-sm" data-room-end-cancel="' + esc(r.id) + '">Cancel</button>' +
            '</div>' +
          '</div>';
        } else {
          actions = '<div class="admin-room-actions">' +
            '<button type="button" class="btn btn-primary btn-sm admin-room-join" data-room-join="' + esc(r.code || '') + '">Join room</button>' +
            '<button type="button" class="btn btn-danger-soft btn-sm admin-room-end" data-room-end="' + esc(r.id) + '"' + (ending ? ' disabled' : '') + '>' + (ending ? 'Ending…' : 'End room') + '</button>' +
          '</div>';
        }
      }
      var tags = (tagsHtml(r) || '') + extraTags.map(function (t) {
        return '<span class="tag tag-flag">' + esc(t) + '</span>';
      }).join('');
      return '<article class="admin-room ' + (live ? 'is-live' : 'is-ended') + '" data-room-id="' + esc(r.id) + '">' +
        '<div class="admin-room-top">' +
          '<span class="admin-room-name">' + esc(r.name || 'Untitled room') + '</span>' +
          '<span class="admin-room-code">#' + esc(r.code || '------') + '</span>' +
          '<span class="admin-room-chip ' + (live ? 'is-live' : 'is-ended') + '">' + (live ? 'Live' : 'Ended') + '</span>' +
        '</div>' +
        '<div class="admin-room-meta">' + meta.join('') + '</div>' +
        (tags ? '<div class="admin-room-tags">' + tags + '</div>' : '') +
        actions +
      '</article>';
    }).join('');
  }

  async function loadRooms() {
    if (!state.client || state.roomsLoading) return;
    state.roomsLoading = true;
    var q = ($('#adminRoomSearch') || {}).value ? $('#adminRoomSearch').value.trim() : '';
    var status = ($('#adminRoomStatus') || {}).value || 'all';
    var searchBtn = $('#adminRoomsSearchBtn');
    var refreshBtn = $('#adminRoomsRefreshBtn');
    if (searchBtn) { searchBtn.disabled = true; searchBtn.textContent = 'Searching…'; }
    if (refreshBtn) refreshBtn.disabled = true;
    showRoomsError('');
    setRoomsMeta('Loading rooms…');
    try {
      var rows = await rpc('api_admin_list_rooms', { p_query: q, p_status: status, p_limit: 100 });
      state.rooms = Array.isArray(rows) ? rows : [];
      renderRooms();
      var liveCount = state.rooms.filter(function (r) { return r.status === 'live'; }).length;
      var endedCount = state.rooms.length - liveCount;
      var scope = (q || status !== 'all') ? state.rooms.length + ' room' + (state.rooms.length === 1 ? '' : 's') + ' shown' : liveCount + ' live · ' + endedCount + ' ended';
      setRoomsMeta(scope + ' · empty rooms a week old end automatically, all rooms after 20 days');
    } catch (e) {
      console.error('Admin rooms load failed', e);
      state.rooms = [];
      renderRooms();
      showRoomsError('Rooms failed to load: ' + formatError(e) + (isMissingFunction(e) ? ' — Run migration 0014_titles_achievements.sql first.' : ''));
      setRoomsMeta('Rooms failed to load.', true);
    } finally {
      state.roomsLoading = false;
      if (searchBtn) { searchBtn.disabled = false; searchBtn.textContent = 'Search'; }
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  function askEndRoom(sessionId) {
    if (!sessionId || state.endingRoomId) return;
    showRoomsError('');
    state.confirmEndRoomId = sessionId;
    renderRooms();
  }
  function cancelEndRoom() {
    state.confirmEndRoomId = null;
    renderRooms();
  }
  async function endRoom(sessionId) {
    if (!state.client || !sessionId || state.endingRoomId) return;
    state.confirmEndRoomId = null;
    showRoomsError('');
    state.endingRoomId = sessionId;
    renderRooms();
    try {
      var res = await rpc('api_admin_end_session', { p_session_id: sessionId, p_reason: 'Closed by admin' });
      if (!res || !res.ok) throw new Error('The server did not confirm the room was ended.');
      await loadRooms();
    } catch (e) {
      console.error('Admin end room failed', e);
      showRoomsError('Could not end room: ' + formatError(e) + (isMissingFunction(e) ? ' — Run migration 0014_titles_achievements.sql first.' : ''));
      setRoomsMeta('Could not end room.', true);
    } finally {
      state.endingRoomId = null;
      renderRooms();
    }
  }

  function joinRoom(code) {
    if (!code) return;
    location.href = roomJoinUrl(code);
  }

  function bindEvents() {
    var searchForm = $('#adminSearchForm');
    if (searchForm) searchForm.addEventListener('submit', function (ev) { ev.preventDefault(); runSearch(); });

    var results = $('#adminResults');
    if (results) results.addEventListener('click', function (ev) {
      var btn = ev.target.closest ? ev.target.closest('[data-user-id]') : null;
      if (!btn || !results.contains(btn)) return;
      selectUser(btn.getAttribute('data-user-id'));
    });

    var editForm = $('#adminEditForm');
    if (editForm) {
      editForm.addEventListener('submit', saveUser);
      editForm.addEventListener('input', renderPreview);
      editForm.addEventListener('change', renderPreview);
    }
    var reset = $('#adminResetBtn');
    if (reset) reset.addEventListener('click', function () { if (state.selected) fillForm(state.selected); });

    var roomForm = $('#adminRoomForm');
    if (roomForm) roomForm.addEventListener('submit', function (ev) { ev.preventDefault(); loadRooms(); });
    var roomStatus = $('#adminRoomStatus');
    if (roomStatus) roomStatus.addEventListener('change', function () { loadRooms(); });
    var roomsRefresh = $('#adminRoomsRefreshBtn');
    if (roomsRefresh) roomsRefresh.addEventListener('click', function () { loadRooms(); });
    var roomsHost = $('#adminRooms');
    if (roomsHost) roomsHost.addEventListener('click', function (ev) {
      var joinBtn = ev.target.closest ? ev.target.closest('[data-room-join]') : null;
      if (joinBtn && roomsHost.contains(joinBtn)) { joinRoom(joinBtn.getAttribute('data-room-join')); return; }
      var confirmBtn = ev.target.closest ? ev.target.closest('[data-room-end-confirm]') : null;
      if (confirmBtn && roomsHost.contains(confirmBtn)) { endRoom(confirmBtn.getAttribute('data-room-end-confirm')); return; }
      var cancelBtn = ev.target.closest ? ev.target.closest('[data-room-end-cancel]') : null;
      if (cancelBtn && roomsHost.contains(cancelBtn)) { cancelEndRoom(); return; }
      var endBtn = ev.target.closest ? ev.target.closest('[data-room-end]') : null;
      if (endBtn && roomsHost.contains(endBtn)) askEndRoom(endBtn.getAttribute('data-room-end'));
    });
    var achHost = $('#adminAchievementList');
    if (achHost) achHost.addEventListener('click', function (ev) {
      var btn = ev.target.closest ? ev.target.closest('[data-admin-ach]') : null;
      if (!btn || !achHost.contains(btn) || btn.disabled) return;
      grantAchievement(btn.getAttribute('data-admin-ach'), btn.getAttribute('data-grant') === '1');
    });
    var frameHost = $('#adminFrameList');
    if (frameHost) frameHost.addEventListener('click', function (ev) {
      var btn = ev.target.closest ? ev.target.closest('[data-admin-frame]') : null;
      if (!btn || !frameHost.contains(btn) || btn.disabled) return;
      grantFrameAchievement(btn.getAttribute('data-admin-frame'), btn.getAttribute('data-grant') === '1');
    });
  }

  async function boot() {
    populateMaskSelect();
    bindEvents();
    if (!window.supabase || !cfg.SUPABASE_KEY) {
      showGate('Match Draw configuration is missing, so the admin page cannot start.');
      return;
    }
    if (!window.MATCH_DRAW_ACTIVITY_READY) {
      showGate('Admin access is only available inside the Draw A Match! Discord Activity.');
      return;
    }
    var activity;
    var timeoutId = null;
    try {
      activity = await Promise.race([
        Promise.resolve(window.MATCH_DRAW_ACTIVITY_READY),
        new Promise(function (_, reject) {
          timeoutId = setTimeout(function () {
            reject(new Error('Sign-in timed out. Close and reopen the Activity, then try again.'));
          }, 15000);
        })
      ]);
    } catch (e) {
      console.error('Activity auth failed', e);
      showGate('Discord Activity sign-in failed: ' + formatError(e));
      return;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
    if (!activity || !activity.active || !activity.tokenHash) {
      showGate('Admin access is only available inside the Draw A Match! Discord Activity. Open the Activity from Discord and use the Admin link there.');
      return;
    }
    try {
      state.client = window.supabase.createClient(activity.supabaseUrl || cfg.SUPABASE_URL, cfg.SUPABASE_KEY, {
        auth: { persistSession: false, autoRefreshToken: true, detectSessionInUrl: false }
      });
      var authRes = await state.client.auth.verifyOtp({ token_hash: activity.tokenHash, type: 'magiclink' });
      if (authRes.error) throw authRes.error;
      state.session = authRes.data && authRes.data.session;
      state.user = state.session && state.session.user;
      if (!state.user) {
        showGate('Discord Activity sign-in did not return a user session. Try reopening the Activity.');
        return;
      }
      var me = await rpc('api_admin_me', {});
      if (!me || !me.is_admin) {
        showGate('This Discord account is not on the admin list. Ask the project owner to add your handle.');
        return;
      }
      state.me = me;
      $('#adminWho').textContent = 'Admin · ' + (me.display_name || me.user_id);
      showAdminApp();
      await Promise.all([runSearch(), loadRooms()]);
    } catch (e) {
      console.error('Admin boot failed', e);
      showGate('Admin check failed: ' + formatError(e) + (isMissingFunction(e) ? ' — Run migration 0014_titles_achievements.sql first.' : ''));
    }
  }

  function startBoot() {
    boot().catch(function (e) {
      console.error('Admin boot failed', e);
      showGate('Admin page failed to start: ' + formatError(e));
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startBoot);
  else startBoot();
})();
