// Apply the saved preference before the first paint.
try {
  const settings = JSON.parse(localStorage.getItem('momo.settings.v2') || '{}');
  if (settings.theme === 'paper' || settings.theme === 'obsidian') {
    document.documentElement.dataset.theme = settings.theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content',
      settings.theme === 'paper' ? '#F5F3EE' : '#0E0E0D');
  }
} catch {
  // Storage may be unavailable. Keep the dark default.
}
