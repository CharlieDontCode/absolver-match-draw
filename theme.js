(function () {
  'use strict';

  var STORAGE_KEY = 'match-draw-theme';
  var DARK_BG = '#13100d';
  var ICONS = {
    dark: 'M480-120q-150 0-255-105T120-480q0-150 105-255t255-105q14 0 27.5 1t26.5 3q-41 29-65.5 75.5T444-660q0 90 63 153t153 63q55 0 101-24.5t75-65.5q2 13 3 26.5t1 27.5q0 150-105 255T480-120Zm0-80q88 0 158-48.5T740-375q-20 5-40 8t-40 3q-123 0-209.5-86.5T364-660q0-20 3-40t8-40q-78 32-126.5 102T200-480q0 116 82 198t198 82Zm-10-270Z',
    light: 'M565-395q35-35 35-85t-35-85q-35-35-85-35t-85 35q-35 35-35 85t35 85q35 35 85 35t85-35Zm-226.5 56.5Q280-397 280-480t58.5-141.5Q397-680 480-680t141.5 58.5Q680-563 680-480t-58.5 141.5Q563-280 480-280t-141.5-58.5ZM200-440H40v-80h160v80Zm720 0H760v-80h160v80ZM440-760v-160h80v160h-80Zm0 720v-160h80v160h-80ZM256-650l-101-97 57-59 96 100-52 56Zm492 496-97-101 53-55 101 97-57 59Zm-98-550 97-101 59 57-100 96-56-52ZM154-212l101-97 55 53-97 101-59-57Zm326-268Z'
  };
  var metaOriginal = null;
  var metaEl = null;

  function readTheme() {
    try {
      var v = window.localStorage.getItem(STORAGE_KEY);
      return v === 'dark' ? 'dark' : 'light';
    } catch (e) {
      return 'light';
    }
  }

  function saveTheme(theme) {
    try { window.localStorage.setItem(STORAGE_KEY, theme); } catch (e) { /* ignore */ }
  }

  function updateControls(theme) {
    var dark = theme === 'dark';
    var toggles = document.querySelectorAll('#themeToggle, [data-theme-toggle], .theme-toggle');
    for (var i = 0; i < toggles.length; i++) {
      var btn = toggles[i];
      var path = btn.querySelector('.theme-icon-path');
      if (path) path.setAttribute('d', dark ? ICONS.light : ICONS.dark);
      var label = dark ? 'Switch to light mode' : 'Switch to dark mode';
      btn.setAttribute('aria-label', label);
      btn.setAttribute('title', label);
      btn.setAttribute('aria-pressed', dark ? 'true' : 'false');
    }
    if (!metaEl) metaEl = document.querySelector('meta[name="theme-color"]');
    if (metaEl) {
      if (metaOriginal === null) metaOriginal = metaEl.getAttribute('content') || '#171310';
      metaEl.setAttribute('content', dark ? DARK_BG : metaOriginal);
    }
  }

  function applyTheme(theme, persist) {
    theme = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', theme);
    if (persist) saveTheme(theme);
    updateControls(theme);
    try {
      document.dispatchEvent(new CustomEvent('themechange', { detail: { theme: theme } }));
    } catch (e) { /* ignore */ }
  }

  function toggleTheme() {
    applyTheme(readTheme() === 'dark' ? 'light' : 'dark', true);
  }

  function bind() {
    metaEl = document.querySelector('meta[name="theme-color"]');
    if (metaEl) metaOriginal = metaEl.getAttribute('content') || '#171310';
    var toggles = document.querySelectorAll('#themeToggle, [data-theme-toggle], .theme-toggle');
    for (var i = 0; i < toggles.length; i++) {
      if (toggles[i].getAttribute('data-theme-bound') === '1') continue;
      toggles[i].setAttribute('data-theme-bound', '1');
      toggles[i].addEventListener('click', toggleTheme);
    }
    updateControls(readTheme());
  }

  // Apply as early as possible (theme.js is loaded synchronously in <head>).
  document.documentElement.setAttribute('data-theme', readTheme());

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bind);
  } else {
    bind();
  }

  window.addEventListener('storage', function (ev) {
    if (ev.key === STORAGE_KEY) applyTheme(readTheme(), false);
  });

  window.MatchDrawTheme = {
    get: readTheme,
    set: function (theme) { applyTheme(theme, true); },
    toggle: toggleTheme
  };
})();
