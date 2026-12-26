// Drawn avatars for profiles (dashboard and simulator). No photos of real people: every member shows
// "ID Verified", so a stranger's face would look like a verified worker. Each name always gets the same
// little portrait (skin, hair, shirt and background picked from the name); a business gets a building.
// Only numbers and fixed colours go into the SVG, never the name itself.
(function () {
  const BG = ['#dbe7ff', '#d9f2e6', '#ffe4d6', '#ece2ff', '#d6f1f5', '#ffdcec', '#fbefc9', '#e3f1d2'];
  const SKIN = ['#f1c27d', '#e0ac69', '#c68642', '#a0673f', '#8d5524', '#d4a373'];
  const HAIR = ['#1f1a17', '#2d221c', '#3b2a20', '#4a3426', '#5a5a5a'];
  const SHIRT = ['#3b6cf6', '#0f8a5f', '#c2410c', '#7c3aed', '#0e7490', '#be185d', '#a16207', '#4d7c0f'];
  const BUSINESS = /\b(realty|homes?|propert(y|ies)|estates?|agency|builders|developers|stores?|shop|traders|mart|enterprises|hardware|electricals?|pharmacy|medicals?|supermarket|agencies|services|centre|center)\b/i;

  function hash(s) { let h = 2166136261; for (const c of s) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; } return h; }

  function svg(name) {
    const n = String(name || '?').trim() || '?';
    const h = hash(n.toLowerCase());
    const pick = (a, shift) => a[(h >>> shift) % a.length];
    const bg = pick(BG, 0);
    const open = '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">';
    if (BUSINESS.test(n)) {
      const c = pick(SHIRT, 3);
      return `${open}<rect width="64" height="64" fill="${bg}"/>
<path d="M14 52V27l18-12 18 12v25z" fill="${c}"/><path d="M11 28 32 13l21 15" fill="none" stroke="${c}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
<rect x="20" y="31" width="7" height="6" rx="1" fill="#fff" opacity=".9"/><rect x="37" y="31" width="7" height="6" rx="1" fill="#fff" opacity=".9"/>
<rect x="28" y="40" width="8" height="12" rx="1" fill="#fff" opacity=".9"/><rect x="8" y="52" width="48" height="3" rx="1.5" fill="${c}" opacity=".5"/></svg>`;
    }
    const skin = pick(SKIN, 5), hair = pick(HAIR, 9), shirt = pick(SHIRT, 13), style = (h >>> 17) % 4;
    const top = `<path d="M20.5 27c0-9 5-14.5 11.5-14.5S43.5 18 43.5 27c-3-4.5-7-6.5-11.5-6.5S23.5 22.5 20.5 27z" fill="${hair}"/>`;
    // a name does not say whether it is a man or a woman, so no bun, long hair or beard: short hair or a work cap
    const cap = pick(SHIRT, 21);
    const extra = style === 1 ? `<path d="M20.5 25c0-8 5-12.5 11.5-12.5S43.5 17 43.5 25z" fill="${cap}"/><path d="M19 24.5h26a1.6 1.6 0 0 1 0 3.2H19a1.6 1.6 0 0 1 0-3.2z" fill="${cap}"/><path d="M19 27.7h26" stroke="#000" stroke-opacity=".18" stroke-width=".8"/>`
      : style === 3 ? `<g fill="${hair}"><circle cx="24" cy="18" r="4"/><circle cx="29" cy="14.500" r="4.200"/><circle cx="35" cy="14.500" r="4.200"/><circle cx="40" cy="18" r="4"/></g>` : '';
    return `${open}<rect width="64" height="64" fill="${bg}"/>
<path d="M11 66c0-13 9.5-20 21-20s21 7 21 20z" fill="${shirt}"/>
<rect x="28" y="36" width="8" height="11" rx="3.5" fill="${skin}"/>
<circle cx="32" cy="28" r="11.5" fill="${skin}"/>${top}${extra}
<circle cx="27.8" cy="29" r="1.4" fill="#2b2b2b"/><circle cx="36.2" cy="29" r="1.4" fill="#2b2b2b"/>
<path d="M28.5 34c2 1.6 5 1.6 7 0" fill="none" stroke="#7a3b2e" stroke-width="1.4" stroke-linecap="round"/></svg>`;
  }

  window.hhAvatarSvg = svg;
  /** A round drawn avatar element, `size` pixels wide. */
  window.hhAvatar = function (name, size) {
    const s = document.createElement('span');
    s.className = 'av av-drawn';
    if (size) { s.style.width = `${size}px`; s.style.height = `${size}px`; }
    s.setAttribute('aria-hidden', 'true');
    s.innerHTML = svg(name);
    return s;
  };
})();
