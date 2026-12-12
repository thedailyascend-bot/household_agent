// Findability and speed: the search palette (Ctrl K), keyboard shortcuts (?), and "go to" keys (G then a letter).
// Principles: findability precedes usability; recognition over recall (recent items, visible shortcuts);
// people forage by "scent", so every result says what it is and where it leads.
import { PAGES, el, api, icon, avatar, fmtPhone, detailPopup } from './app.js';

const RECENT_KEY = 'hh.recent';
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Wraps the matching part of a label in <mark> so people see why it matched. */
function hi(text, q) {
  text = String(text ?? '');
  if (!q) return text;
  const m = new RegExp(esc(q), 'i').exec(text);
  if (!m) return text;
  return [text.slice(0, m.index), el('mark', {}, text.slice(m.index, m.index + m[0].length)), text.slice(m.index + m[0].length)];
}

function recent() { try { return JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch { return []; } }
function remember(item) {
  const list = [item, ...recent().filter((r) => r.key !== item.key)].slice(0, 6);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch { /* private mode */ }
}

async function openMember(id) {
  const { showMember } = await import('./pages/member-detail.js');
  detailPopup({ rows: [{ id }], kind: 'Member', fill: (box) => showMember(box, id) });
}
async function openChat(phone) {
  const { showChat } = await import('./pages/chats.js');
  detailPopup({ rows: [{ phone }], kind: 'Chat', fill: (box) => showChat(box, phone) });
}
function run(item) {
  remember({ key: item.key, type: item.type, label: item.label, sub: item.sub, ref: item.ref });
  if (item.type === 'page') location.hash = item.ref;
  else if (item.type === 'member') openMember(item.ref);
  else if (item.type === 'chat') openChat(item.ref);
  else if (item.type === 'action') ACTIONS.find((a) => a.key === item.key)?.go();
}

const ACTIONS = [
  { key: 'a:sim', label: 'Open the simulator', sub: 'Test the agent as a pretend phone', ico: 'chats', go: () => window.open('/sim', '_blank', 'noopener') },
  { key: 'a:clock', label: 'Skip app time', sub: 'Settings → App clock', ico: 'timers', go: () => { location.hash = 'settings/clock'; } },
  { key: 'a:keys', label: 'Keyboard shortcuts', sub: 'Press ? any time', ico: 'info', go: () => shortcuts() },
  { key: 'a:queue', label: 'Check waiting IDs', sub: 'Verification queue, oldest first', ico: 'verification', go: () => { location.hash = 'verification'; } },
];

// ---------- search palette ----------
let palette;
export function openPalette(prefill = '') {
  if (palette?.open) { palette.querySelector('input').focus(); return; }
  const d = el('dialog', { class: 'dlg palette', 'aria-label': 'Search' });
  const input = el('input', { type: 'search', placeholder: 'Search pages, members and people…', 'aria-label': 'Search', autocomplete: 'off', spellcheck: 'false', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'pal-list' });
  const list = el('div', { class: 'pal-list', id: 'pal-list', role: 'listbox' });
  const foot = el('div', { class: 'pal-foot' },
    el('span', {}, el('kbd', {}, '↑'), el('kbd', {}, '↓'), ' to move'), el('span', {}, el('kbd', {}, 'Enter'), ' to open'), el('span', {}, el('kbd', {}, 'Esc'), ' to close'));
  d.append(el('div', { class: 'pal-head' }, icon('search'), input, el('kbd', { class: 'pal-esc' }, 'Esc')), list, foot);
  document.body.append(d);
  palette = d;
  let items = [], active = 0, seq = 0;

  const close = () => { d.classList.add('closing'); setTimeout(() => { d.close(); d.remove(); }, 140); };
  d.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  d.addEventListener('click', (e) => { if (e.target === d) close(); });

  function paint(groups, q) {
    items = [];
    list.replaceChildren();
    for (const [title, rows] of groups) {
      if (!rows.length) continue;
      list.append(el('div', { class: 'pal-group' }, title));
      for (const r of rows) {
        const i = items.length;
        items.push(r);
        list.append(el('div', { class: 'pal-item', role: 'option', id: `pal-${i}`, 'data-i': i, onmousemove: () => setActive(i), onclick: () => { close(); run(r); } },
          r.av ? avatar(r.label, 28) : el('span', { class: 'pal-ico' }, icon(r.ico || 'chev')),
          el('span', { class: 'pal-t' }, el('b', {}, hi(r.label, q)), r.sub ? el('small', {}, hi(r.sub, q)) : null),
          el('span', { class: 'pal-kind' }, r.kind)));
      }
    }
    if (!items.length) list.append(el('div', { class: 'pal-empty' }, el('b', {}, q ? `Nothing found for "${q}"` : 'Start typing'), q ? 'Try a shorter word, a last name, or the last digits of a phone number.' : 'Search by page, member name, shop or phone number.'));
    setActive(0);
  }
  function setActive(i) {
    active = Math.max(0, Math.min(items.length - 1, i));
    list.querySelectorAll('.pal-item').forEach((n) => n.classList.toggle('on', Number(n.dataset.i) === active));
    const n = list.querySelector(`#pal-${active}`);
    n?.scrollIntoView({ block: 'nearest' });
    input.setAttribute('aria-activedescendant', n ? n.id : '');
  }

  const pageRows = (q) => PAGES.filter((p) => p.id && (!q || `${p.label} ${p.help ?? ''}`.toLowerCase().includes(q.toLowerCase())))
    .map((p) => ({ key: `p:${p.id}`, type: 'page', ref: p.id, label: p.label, sub: p.help?.split('.')[0], ico: p.id, kind: 'Page' }));
  const actionRows = (q) => ACTIONS.filter((a) => !q || `${a.label} ${a.sub}`.toLowerCase().includes(q.toLowerCase())).map((a) => ({ ...a, type: 'action', kind: 'Action' }));

  async function search() {
    const q = input.value.trim();
    const my = ++seq;
    if (!q) {
      const rec = recent().map((r) => ({ ...r, av: r.type !== 'page' && r.type !== 'action', ico: r.type === 'page' ? r.ref : 'info', kind: { page: 'Page', member: 'Member', chat: 'Chat', action: 'Action' }[r.type] }));
      paint([['Recent', rec], ['Go to', pageRows('').slice(0, 6)], ['Actions', actionRows('')]], '');
      return;
    }
    paint([['Pages', pageRows(q).slice(0, 5)], ['Actions', actionRows(q).slice(0, 3)]], q); // instant; people follow
    list.append(el('div', { class: 'pal-loading' }, el('i', { class: 'sk' }), el('i', { class: 'sk' })));
    const [members, people] = await Promise.all([
      api(`/admin/api/members?status=&role=&q=${encodeURIComponent(q)}`).catch(() => []),
      api(`/admin/api/contacts?q=${encodeURIComponent(q)}`).catch(() => []),
    ]);
    if (my !== seq) return; // a newer search is running
    const { ROLE, STATUS } = await import('./pages/member-detail.js');
    const mRows = members.slice(0, 6).map((m) => ({ key: `m:${m.id}`, type: 'member', ref: m.id, label: m.full_name || '–', sub: [ROLE[m.role], m.business_name || m.category, STATUS[m.status]].filter(Boolean).join(' · '), av: true, kind: 'Member' }));
    const cRows = people.slice(0, 6).map((c) => ({ key: `c:${c.phone}`, type: 'chat', ref: c.phone, label: c.display_name || fmtPhone(c.phone), sub: `${fmtPhone(c.phone)} · ${c.messages} messages`, av: true, kind: 'Chat' }));
    paint([['Pages', pageRows(q).slice(0, 5)], ['Members', mRows], ['People & chats', cRows], ['Actions', actionRows(q).slice(0, 3)]], q);
  }

  input.addEventListener('input', () => { clearTimeout(input.t); input.t = setTimeout(search, 160); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(active + 1); }
    if (e.key === 'ArrowUp') { e.preventDefault(); setActive(active - 1); }
    if (e.key === 'Enter' && items[active]) { e.preventDefault(); const r = items[active]; close(); run(r); }
  });
  d.showModal();
  input.value = prefill;
  input.focus();
  search();
}

// ---------- keyboard shortcuts ----------
const GO = { h: 'overview', c: 'chats', r: 'requests', m: 'members', v: 'verification', p: 'property', s: 'safety', d: 'demand', b: 'billing', t: 'timers', l: 'audit', ',': 'settings' };
const typing = (e) => e.target.closest?.('input, textarea, select, [contenteditable=true]');

export function shortcuts() {
  if (document.querySelector('dialog.keys[open]')) return;
  const d = el('dialog', { class: 'dlg confirm keys', 'aria-label': 'Keyboard shortcuts' });
  const row = (keys, what) => el('div', { class: 'key-row' }, el('span', {}, what), el('span', { class: 'key-k' }, keys.map((k) => el('kbd', {}, k))));
  const label = (id) => PAGES.find((p) => p.id === id)?.label;
  d.append(el('header', { class: 'dlg-head' }, el('div', { class: 'dlg-t' }, el('b', {}, 'Keyboard shortcuts')),
    el('button', { class: 'icon', type: 'button', 'aria-label': 'Close', onclick: () => d.close() }, icon('x'))),
  el('div', { class: 'dlg-body keys-body' },
    el('div', {}, el('h4', {}, 'Anywhere'),
      row(['Ctrl', 'K'], 'Search pages, members and people'), row(['?'], 'Show these shortcuts'), row(['/'], 'Jump to the filter box on this page'), row(['Ctrl', 'B'], 'Collapse or expand the menu')),
    el('div', {}, el('h4', {}, 'In a popup'),
      row(['J'], 'Next person'), row(['K'], 'Previous person'), row(['Esc'], 'Close')),
    el('div', { class: 'wide' }, el('h4', {}, 'Go to a page: press G, then'),
      el('div', { class: 'keys-grid' }, Object.entries(GO).map(([k, id]) => row(['G', k === ',' ? ',' : k.toUpperCase()], label(id)))))));
  d.addEventListener('close', () => d.remove());
  d.addEventListener('click', (e) => { if (e.target === d) d.close(); });
  document.body.append(d);
  d.showModal();
}

export function setup() {
  let gTimer, gHint;
  const endG = () => { clearTimeout(gTimer); gHint?.remove(); gHint = null; };
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey || typing(e) || document.querySelector('dialog[open]')) return;
    if (gHint) {
      const id = GO[e.key.toLowerCase()];
      endG();
      if (id) { e.preventDefault(); location.hash = id; }
      return;
    }
    if (e.key === '?') { e.preventDefault(); shortcuts(); }
    else if (e.key === '/') { const f = document.querySelector('#filters:not([hidden]) input, #filters:not([hidden]) select'); if (f) { e.preventDefault(); f.focus(); } }
    else if (e.key.toLowerCase() === 'g') {
      gHint = el('div', { class: 'g-hint' }, el('kbd', {}, 'G'), ' then ', el('b', {}, 'H'), ' Home · ', el('b', {}, 'M'), ' Members · ', el('b', {}, 'C'), ' Chats · ', el('b', {}, 'R'), ' Requests · ', el('b', {}, '?'), ' all');
      document.body.append(gHint);
      gTimer = setTimeout(endG, 1500);
    }
  }, true);
  // the sidebar search box opens the same palette
  const box = document.getElementById('navSearch');
  box.readOnly = true;
  box.placeholder = 'Search everything';
  const open = (e) => { e.preventDefault(); box.blur(); document.body.classList.remove('nav-open'); openPalette(); };
  box.addEventListener('focus', open);
  box.addEventListener('mousedown', open);
  box.closest('label')?.addEventListener('click', (e) => { if (e.target !== box) open(e); }); // the icon (and the whole box on phones)
}
