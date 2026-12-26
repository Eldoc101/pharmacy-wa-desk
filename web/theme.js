'use strict';

const deskTheme = (() => {
  const root = document.documentElement;
  const system = matchMedia('(prefers-color-scheme: dark)');
  const key = 'pharmacy-theme';
  const modes = ['light', 'dark', 'system'];
  const names = { light: 'فاتح', dark: 'داكن', system: 'حسب الجهاز' };
  let preference;
  try { preference = localStorage.getItem(key); } catch {}
  if (preference === 'light' || preference === 'dark') root.dataset.theme = preference;

  function sync() {
    const mode = current();
    const dark = mode === 'dark' || (mode === 'system' && system.matches);
    const name = 'المظهر ' + names[mode];
    for (const toggle of document.querySelectorAll('[data-theme-toggle]')) {
      toggle.setAttribute('aria-pressed', String(dark));
    }
    for (const option of document.querySelectorAll('[data-theme-option]')) {
      option.setAttribute('aria-pressed', String(option.dataset.themeOption === mode));
    }
    for (const cycle of document.querySelectorAll('[data-theme-cycle]')) {
      cycle.setAttribute('aria-label', name);
      if (cycle.hasAttribute('data-label')) cycle.dataset.label = name;
      const caption = cycle.querySelector('[data-theme-caption]');
      if (caption) caption.textContent = name;
      cycle.querySelector('use')?.setAttribute('href', '/assets/icons.svg#' + (dark ? 'moon' : 'day'));
    }
    const meta = document.querySelector('[name="theme-color"]');
    if (meta) meta.content = getComputedStyle(root).getPropertyValue('--background').trim();
  }

  function current() {
    return root.dataset.theme || 'system';
  }

  function set(mode) {
    if (mode === 'light' || mode === 'dark') root.dataset.theme = mode;
    else delete root.dataset.theme;
    try {
      if (mode === 'system') localStorage.removeItem(key);
      else localStorage.setItem(key, root.dataset.theme);
    } catch {}
    sync();
  }

  function init() {
    sync();
    system.addEventListener('change', sync);
    for (const toggle of document.querySelectorAll('[data-theme-toggle]')) {
      toggle.addEventListener('click', () => {
        set(toggle.getAttribute('aria-pressed') === 'true' ? 'light' : 'dark');
      });
    }
    for (const cycle of document.querySelectorAll('[data-theme-cycle]')) {
      cycle.addEventListener('click', () => set(modes[(modes.indexOf(current()) + 1) % modes.length]));
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
  return { current, set };
})();
