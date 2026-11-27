(() => {
  const key = 'codex-link.appearance';
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const themeColor = document.querySelector('meta[name="theme-color"]');
  let preference = readPreference();
  let picker;

  function readPreference() {
    try {
      const value = localStorage.getItem(key);
      if (value === 'light' || value === 'dark') return value;
    } catch {}
    return 'system';
  }

  function apply() {
    const dark = preference === 'dark' || (preference === 'system' && system.matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    if (themeColor) themeColor.content = dark ? '#151d28' : '#f5f7fb';
    if (picker) picker.value = preference;
  }

  apply();
  system.addEventListener('change', apply);
  window.addEventListener('storage', event => {
    if (event.key !== key && event.key !== null) return;
    preference = readPreference();
    apply();
  });
  document.addEventListener('DOMContentLoaded', () => {
    picker = document.getElementById('appearance');
    if (!picker) return;
    picker.value = preference;
    picker.addEventListener('change', () => {
      preference = picker.value;
      apply();
      try { localStorage.setItem(key, preference); } catch {}
    });
  });
})();
