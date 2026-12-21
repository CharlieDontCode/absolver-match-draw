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
    saving: false
  };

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
    if (['founder', 'gold', 'ember', 'frost', 'neon'].indexOf(s) < 0) s = 'founder';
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
    if (!u || !u.title) return '';
    return ' ' + titleHtml(u.title, u.title_style);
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
    $('#editFrameUrl').value = u.avatar_frame_url || '';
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
        state.selected = Object.assign({}, user);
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
      await runSearch();
    } catch (e) {
      console.error('Admin boot failed', e);
      showGate('Admin check failed: ' + formatError(e) + (isMissingFunction(e) ? ' — Run migration 0013_admin_cosmetics.sql first.' : ''));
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
