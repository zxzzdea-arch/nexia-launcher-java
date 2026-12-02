// ใช้ธีม/ภาษาที่บันทึกไว้ทันทีตอนเปิด (ก่อนหน้าจอวาด) กันกระพริบ
(function () {
  let a = '#ffffff', t = 'dark', l = 'th';
  try { a = localStorage.getItem('nx_accent') || a; t = localStorage.getItem('nx_tone') || t; l = localStorage.getItem('nx_lang') || l; } catch {}
  window.NX_LANG = l === 'en' ? 'en' : 'th';
  window.applyTheme = function (accent, tone) {
    const r = document.documentElement;
    if (/^#[0-9a-f]{6}$/i.test(accent || '')) {
      const n = parseInt(accent.slice(1), 16), R = n >> 16, G = (n >> 8) & 255, B = n & 255;
      const lum = (0.2126 * R + 0.7152 * G + 0.0722 * B) / 255;
      r.style.setProperty('--white', accent);
      r.style.setProperty('--ink', lum > 0.55 ? '#000' : '#fff');
      r.style.setProperty('--accent-rgb', `${R},${G},${B}`);
    }
    if (tone && tone !== 'dark') r.dataset.tone = tone; else delete r.dataset.tone;
  };
  window.applyTheme(a, t);
  document.documentElement.lang = window.NX_LANG;
})();
