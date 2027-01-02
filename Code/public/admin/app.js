// Dashboard shell: navigation, shared helpers, live updates. Each page lives in pages/<id>.js
// and exports { title, render(el, tools) }. Later phases add a page file and switch its nav entry on.
/** Menu: top-level pages, sub-pages (parent) shown under their parent, groups, and footer pages (foot). */
export const PAGES = [
  { id: 'overview', label: 'Home' },
  { id: 'chats', label: 'Chats', help: 'Everyone who has written to the agent. Opening a person is recorded in the legal log.' },
  { id: 'support', label: 'Worker support', help: 'Workers, shops and other members who wrote to the team. Answer them here and change the details they ask for. Opening a person is recorded in the legal log.' },
  { id: 'customer-support', label: 'Customer support', help: 'Customers who wrote to the team. Answer them here; their last requests are under the chat. Opening a person is recorded in the legal log.' },
  { id: 'requests', label: 'Requests', help: 'Every customer request: who was asked, who said yes, who got the job. Unanswered ones show where to recruit.' },
  { id: 'shops', label: 'Shop referrals', parent: 'requests', help: 'Item requests sent to shops and which shop had it.' },
  { id: 'members', label: 'Members', help: 'Everyone who registered, with their status. Open one to see score, safety and photos.' },
  { id: 'verification', label: 'Verification queue', parent: 'members', help: 'New workers, shops, brokers and owners waiting for an ID check. Oldest first; only verified members are ever sent customers.' },
  { id: 'property', label: 'Property', help: 'Homes listed by owners and brokers, and the enquiries they received.' },
  { id: 'stats', label: 'Stats', help: 'Leaderboards for workers, shops and brokers by category, and how the ranking is weighted. Changing the weights changes who gets customers first.' },
  { id: 'safety', label: 'Safety & appeals', help: 'Reports and appeals only a person may decide. Critical reports pause the member until you review them.' },
  { group: 'Business' },
  { id: 'demand', label: 'Reports & demand', help: 'What members received and earned this month, and what customers asked for that nobody could serve.' },
  { id: 'billing', label: 'Billing', help: 'Member charges: built and switched off. Customers never pay. Nothing is charged without 30 days\' notice.' },
  { id: 'switchon', label: 'Switch-on numbers', help: 'When each paid category is ready to switch on. Advice only: it never switches anything by itself.' },
  { group: 'System' },
  { id: 'timers', label: 'Timers', help: 'Scheduled work: request rounds, follow-ups, reports, clean-ups. Failed ones can be retried.' },
  { id: 'audit', label: 'Legal log', help: 'Permanent record of every action on personal data (DPDP Act). Codes and references only, no personal details.' },
  { id: 'settings', label: 'Settings', foot: true, help: 'Business details, keys and connections (saved to Code\\.env and applied at once), the demo clock, and the rules set in code.' },
];

/** 16px line icons (stroke = currentColor), one per page plus a few shared ones. */
const P = {
  // status symbols (Home chips)
  sim: '<rect x="4" y="1.5" width="8" height="13" rx="2"/><path d="M7.1 5.6v3.6L10 7.4z"/><path d="M7 12.2h2"/>',
  walive: '<path d="M8 2.2a5.8 5.4 0 0 0-5 8.2L2.3 13.6l3.3-.9A5.8 5.4 0 1 0 8 2.2z"/><path d="m5.6 7.8 1.6 1.6 3.2-3.2"/>',
  rupee: '<circle cx="8" cy="8" r="6.3"/><path d="M5.7 5.1h4.6M5.7 6.9h4.6M6.5 5.1c2.5 0 2.5 3.6 0 3.6h-.8l3.3 2.9"/>',
  gift: '<rect x="2.2" y="6" width="11.6" height="3" rx="1"/><path d="M3.2 9v4.8h9.6V9M8 6v7.8M8 6c-.9-2.6-3.8-3-3.8-1.4C4.2 5.6 6 6 8 6zm0 0c.9-2.6 3.8-3 3.8-1.4 0 1-1.8 1.4-3.8 1.4z"/>',
  ask: '<path d="M2.5 3.5h11v7.5H8l-3 2.5V11H2.5z"/><path d="M8 5.2l.7 1.4 1.5.6-1.5.7L8 9.3l-.7-1.4-1.5-.7 1.5-.6z"/>',
  send: '<path d="M8 13V3.2M3.8 7.2 8 3l4.2 4.2"/>',
  overview: '<path d="M2.5 7 8 2.5 13.5 7v6.5h-4v-4h-3v4h-4z"/>',
  chats: '<path d="M2.5 3.5h11v7.5h-6l-3 2.5V11h-2z"/><path d="M5.5 6.5h5M5.5 8.5h3"/>',
  support: '<path d="M2.5 9V8a5.5 5.5 0 0 1 11 0v1"/><rect x="1.8" y="8.5" width="2.8" height="4" rx="1.2"/><rect x="11.4" y="8.5" width="2.8" height="4" rx="1.2"/><path d="M12.8 12.5c0 1.2-1.4 1.8-3.3 1.8"/>',
  'customer-support': '<path d="M2.5 3h11v8H7.3l-3 2.5V11H2.5z"/><path d="M6.4 5.9a1.6 1.6 0 1 1 2.3 1.5c-.5.2-.7.5-.7.9M8 9.6v.1"/>',
  verification: '<path d="M8 1.8 13 4v3.6c0 3-2.1 5.4-5 6.6-2.9-1.2-5-3.6-5-6.6V4z"/><path d="m5.8 8 1.6 1.6L10.4 6.5"/>',
  members: '<circle cx="6" cy="5.5" r="2.5"/><path d="M1.8 13.5c.4-2.4 2.1-3.8 4.2-3.8s3.8 1.4 4.2 3.8"/><path d="M10.5 3.2a2.5 2.5 0 0 1 0 4.8M12 9.9c1.2.5 2 1.7 2.2 3.6"/>',
  requests: '<rect x="2.5" y="2" width="11" height="12" rx="2"/><path d="M5.5 5.5h5M5.5 8h5M5.5 10.5h3"/>',
  shops: '<path d="M2.5 6 3.5 2.5h9L13.5 6"/><path d="M2.5 6c0 1.1.9 2 2 2s2-.9 2-2c0 1.1.9 2 1.5 2s1.5-.9 1.5-2c0 1.1.9 2 2 2s2-.9 2-2"/><path d="M3.5 8v5.5h9V8"/>',
  property: '<path d="M2 13.5h12"/><path d="M3.5 13.5V6L8 2.5 12.5 6v7.5"/><rect x="6.5" y="8.5" width="3" height="5"/>',
  safety: '<path d="M8 1.8 13 4v3.6c0 3-2.1 5.4-5 6.6-2.9-1.2-5-3.6-5-6.6V4z"/><path d="M8 5v3.2M8 10.4v.1"/>',
  stats: '<path d="M5 2.5h6v3a3 3 0 0 1-6 0z"/><path d="M5 3.5H2.8v1A2.2 2.2 0 0 0 5 6.7M11 3.5h2.2v1A2.2 2.2 0 0 1 11 6.7"/><path d="M8 8.5v3M5.5 13.5h5M6.5 11.5h3v2h-3z"/>',
  demand: '<path d="M2.5 13.5h11"/><path d="M4.5 11V7.5M8 11V4M11.5 11V6"/>',
  billing: '<rect x="1.5" y="3.5" width="13" height="9" rx="2"/><path d="M1.5 6.5h13M4.5 10h2"/>',
  switchon: '<rect x="1.5" y="4.5" width="13" height="7" rx="3.5"/><circle cx="11" cy="8" r="2"/>',
  timers: '<circle cx="8" cy="8.5" r="5.5"/><path d="M8 5.5v3l2 1.2M6.5 1.5h3"/>',
  audit: '<path d="M4 1.5h5.5L12.5 4.5v10H4z"/><path d="M9.5 1.5v3h3M6.5 8h4M6.5 10.5h4"/>',
  settings: '<circle cx="8" cy="8" r="2"/><path d="M8 1.5v1.8M8 12.7v1.8M14.5 8h-1.8M3.3 8H1.5M12.6 3.4l-1.3 1.3M4.7 11.3l-1.3 1.3M12.6 12.6l-1.3-1.3M4.7 4.7 3.4 3.4"/>',
  info: '<circle cx="8" cy="8" r="6"/><path d="M8 7.2v3.6M8 5.2v.1"/>',
  chev: '<path d="m6 3.5 4.5 4.5L6 12.5"/>',
  check: '<path d="m3.5 8.5 3 3 6-7"/>',
  inbox: '<path d="M2 9.5 3.8 3.5h8.4L14 9.5v3.5H2z"/><path d="M2 9.5h3.5l1 1.5h3l1-1.5H14"/>',
  search: '<circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3"/>',
  calendar: '<rect x="2" y="3" width="12" height="11" rx="2"/><path d="M2 6.5h12M5.5 1.5v3M10.5 1.5v3"/>',
  refresh: '<path d="M13.5 3v3.5H10"/><path d="M13 6.5A5.5 5.5 0 1 0 13.5 9"/>',
  wrench: '<path d="M10.2 2.2a3.3 3.3 0 0 0-3.9 4.3L2.4 10.4a1.4 1.4 0 0 0 2 2l3.9-3.9a3.3 3.3 0 0 0 4.3-3.9l-1.9 1.9-1.6-.4-.4-1.6z"/>',
  x: '<path d="m4 4 8 8M12 4l-8 8"/>',
  bell: '<path d="M4 11V7a4 4 0 0 1 8 0v4l1.2 1.5H2.8z"/><path d="M6.6 14.2h2.8"/>',
  alert: '<path d="M8 2 14.5 13.5h-13z"/><path d="M8 6.5v3M8 11.5v.1"/>',
};
/** An icon element by name (see P). */
export function icon(name, cls = 'i') {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('class', cls); s.setAttribute('viewBox', '0 0 16 16'); s.setAttribute('aria-hidden', 'true');
  s.innerHTML = P[name] ?? P.info;
  return s;
}

export function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k instanceof Node ? k : String(k));
  return e;
}

export async function api(url, body) {
  busy(1);
  let r;
  try { r = await fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}); } finally { busy(-1); }
  if (r.status === 401) { try { sessionStorage.setItem('hh.back', location.hash); } catch { /* ignore */ } location.href = '/login'; throw new Error('Signed out'); } // session ended: back to sign-in, then back here
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { toast(j.error || `Something went wrong (error ${r.status})`, 'bad'); throw Object.assign(new Error(j.error), { status: r.status }); }
  return j;
}

/** Short message in the corner instead of a blocking alert. kind: '' | 'ok' | 'bad'. */
export function toast(text, kind = '', ms = 5000, action) {
  const life = kind === 'bad' ? ms * 1.6 : ms;
  const ico = kind === 'ok' ? '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="7"/><path class="tick" pathLength="1" d="m5 8.2 2 2 4-4.4"/></svg>'
    : kind === 'bad' ? '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="7"/><path d="M8 4.6v4M8 11.2h.01"/></svg>' : '';
  const t = el('div', { class: `toast ${kind}`, style: `--life:${life}ms` }, ico ? el('span', { class: 'toast-ico' }) : null, el('span', {}, text), el('i', { class: 'toast-life' }));
  if (ico) t.firstChild.innerHTML = ico;
  const bye = () => { t.classList.add('out'); setTimeout(() => t.remove(), 220); };
  if (action) t.insertBefore(el('button', { class: 'toast-act', type: 'button', onclick: async () => { bye(); await action.run(); } }, action.label), t.lastChild);
  document.getElementById('toasts').append(t);
  setTimeout(bye, action ? Math.max(life, 8000) : life);
}

// ---------- motion helpers (feedback for every wait, click and change) ----------
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Thin bar along the top while anything is loading or saving. */
let pending = 0, barTimer;
function busy(n) {
  const bar = document.getElementById('progress');
  if (!bar) return;
  pending = Math.max(0, pending + n);
  clearTimeout(barTimer);
  if (pending) { bar.className = 'on'; }
  else if (bar.className === 'on') { bar.className = 'done'; barTimer = setTimeout(() => { bar.className = ''; }, 400); }
}

/** Grey shimmering shapes in the place of what is loading, so the page never looks frozen. */
export function skeleton(kind = 'page') {
  const line = (w, h = 12) => el('i', { class: 'sk', style: `width:${w};height:${h}px` });
  const rows = (n) => Array.from({ length: n }, (_, i) => el('div', { class: 'sk-row' }, el('i', { class: 'sk sk-av' }), el('div', { class: 'sk-col' }, line(`${46 + ((i * 17) % 30)}%`), line(`${24 + ((i * 11) % 20)}%`, 10)), line('64px', 20)));
  if (kind === 'detail') return el('div', { class: 'skel' }, el('div', { class: 'card' }, line('40%', 18), ...Array.from({ length: 6 }, (_, i) => el('div', { class: 'sk-kv' }, line('22%'), line(`${30 + ((i * 13) % 40)}%`)))), el('div', { class: 'card' }, line('20%', 16), el('div', { class: 'sk-media' }, el('i', { class: 'sk' }), el('i', { class: 'sk' }))));
  return el('div', { class: 'skel' },
    el('div', { class: 'sk-tiles' }, Array.from({ length: 4 }, () => el('div', {}, line('50%'), line('35%', 22), line('60%', 10)))),
    el('div', { class: 'card' }, rows(6)));
}

/** Numbers in tiles count up from zero when a page opens. */
function countUp(root) {
  if (calm()) return;
  root.querySelectorAll('.tile .value, .widget .value, .count-up').forEach((v) => {
    const node = [...v.childNodes].find((n) => n.nodeType === 3 && /\d/.test(n.textContent));
    if (!node) return;
    const m = /^(\D*)([\d,]+(?:\.\d+)?)(.*)$/s.exec(node.textContent);
    if (!m) return;
    const to = Number(m[2].replace(/,/g, '')), dec = (m[2].split('.')[1] || '').length, comma = m[2].includes(',');
    if (!(to > 0)) return;
    const t0 = performance.now(), D = Math.min(900, 400 + to * 8);
    const fmt = (x) => { const s = x.toFixed(dec); return comma ? Number(s).toLocaleString('en-IN', { minimumFractionDigits: dec }) : s; };
    const step = (t) => { const k = Math.min(1, (t - t0) / D), e = 1 - Math.pow(1 - k, 3); node.textContent = m[1] + fmt(to * e) + m[3]; if (k < 1) requestAnimationFrame(step); };
    requestAnimationFrame(step);
  });
}

/** Cards and sections slide in one after another. */
function enter(root) {
  // Skeleton → real content: a soft fade even when CSS animations are off (Windows "Animation effects").
  if (calm()) { softly(root, [{ opacity: .35 }, { opacity: 1 }], { duration: 200, easing: 'ease-out' }); return; }
  [...root.children].forEach((c, i) => { c.style.setProperty('--i', Math.min(i, 8)); });
  root.classList.remove('enter'); void root.offsetWidth; root.classList.add('enter');
}

/** A soft ripple where a button is pressed. */
document.addEventListener('pointerdown', (e) => {
  const b = e.target.closest('button, .btn, #side a[data-id], .me-menu a');
  if (!b || b.disabled || calm()) return;
  const r = b.getBoundingClientRect(), size = Math.max(r.width, r.height) * 2;
  const dot = el('span', { class: 'ripple', style: `width:${size}px;height:${size}px;left:${e.clientX - r.left - size / 2}px;top:${e.clientY - r.top - size / 2}px` });
  b.append(dot);
  setTimeout(() => dot.remove(), 600);
});

/** Friendly empty state: a bold line and a hint. */
export const empty = (title, hint = '', ico = 'inbox') => el('div', { class: 'empty box' }, el('div', { class: 'em-ico' }, icon(ico)), el('b', {}, title), hint);

// --- popups ---
const svg = (d) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 16 16'); s.setAttribute('class', 'i'); s.innerHTML = d; return s; };
const X_ICO = '<path d="m4 4 8 8M12 4l-8 8"/>';
const UP_ICO = '<path d="m4 10 4-4 4 4"/>';
const DOWN_ICO = '<path d="m4 6 4 4 4-4"/>';

/** Close a popup with a short fade instead of vanishing. */
function shut(d, value) {
  if (!d.open || d.classList.contains('closing')) return;
  if (calm()) return d.close(value);
  d.classList.add('closing');
  setTimeout(() => d.close(value), 150);
}
function dialog(cls) {
  const d = el('dialog', { class: `dlg ${cls}` });
  d.addEventListener('cancel', (e) => { e.preventDefault(); shut(d, 'cancel'); }); // Esc
  d.addEventListener('close', () => setTimeout(() => d.remove(), 0));
  d.addEventListener('click', (e) => { if (e.target === d) shut(d, 'cancel'); }); // click on the dimmed backdrop
  document.body.append(d);
  return d;
}

/**
 * Record details in a large popup instead of beside the list.
 *   rows/index: the list it was opened from, so ↑/↓ (or J/K) move to the previous/next one
 *   kind: what one row is ("Application", "Member"…), shown in the header with "2 of 7"
 *   fill(body, row, ctx): draws the details; ctx.next() moves on (after a decision), ctx.close() closes
 *   onMove(row): tells the page which row is now open (to highlight it); onClose() when it closes
 */
export function detailPopup({ rows, index = 0, kind = 'Details', fill, onMove, onClose }) {
  document.querySelector('dialog.sheet')?.close();
  const d = dialog('sheet');
  const body = el('div', { class: 'dlg-body' });
  const pos = el('small');
  const btn = (ico, label, fn) => el('button', { class: 'icon', type: 'button', 'aria-label': label, title: label, onclick: fn }, svg(ico));
  const prev = btn(UP_ICO, 'Previous (K)', () => go(i - 1));
  const next = btn(DOWN_ICO, 'Next (J)', () => go(i + 1));
  d.append(el('header', { class: 'dlg-head' }, el('div', { class: 'dlg-t' }, el('b', {}, kind), pos),
    rows.length > 1 ? el('div', { class: 'dlg-nav' }, prev, next) : null, btn(X_ICO, 'Close (Esc)', () => shut(d))), body);
  let i = index;
  const ctx = {
    next: () => (i + 1 < rows.length ? go(i + 1) : shut(d)),
    close: () => shut(d),
    body,
  };
  async function go(n) {
    if (n < 0 || n >= rows.length) return;
    i = n;
    pos.textContent = rows.length > 1 ? `${i + 1} of ${rows.length}` : '';
    prev.disabled = i === 0; next.disabled = i === rows.length - 1;
    body.scrollTop = 0;
    body.replaceChildren(skeleton('detail'));
    onMove?.(rows[i]);
    try { await fill(body, rows[i], ctx); enter(body); } catch (e) { if (e.message !== 'Signed out') body.replaceChildren(empty('Could not open this.', e.message || 'Try again.')); }
  }
  d.addEventListener('keydown', (e) => {
    if (e.target.closest('input, textarea, select') || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'j' || e.key === 'ArrowDown' && e.target === d) { e.preventDefault(); go(i + 1); }
    if (e.key === 'k' || e.key === 'ArrowUp' && e.target === d) { e.preventDefault(); go(i - 1); }
  });
  d.addEventListener('close', () => onClose?.());
  d.showModal();
  d.focus();
  go(i);
  return ctx;
}

/**
 * Confirmation popup for anything that changes data or messages people. Resolves true (or the typed text) / false.
 *   body: string or nodes explaining what will happen   ok: the action's own words ("Pause member")
 *   danger: red button   typed: the exact word the person must type to enable the button
 *   password: asks for the person's own password (the server checks it)   error: shown in red above the box
 */
export function ask({ title, body = '', ok = 'Confirm', cancel = 'Cancel', danger = false, typed, password = false, error = '' } = {}) {
  return new Promise((resolve) => {
    const d = dialog('confirm');
    const okBtn = el('button', { class: danger ? 'primary danger-solid' : 'primary', type: 'submit', value: 'ok' }, ok);
    let input;
    if (typed) {
      input = el('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: typed, 'aria-label': `Type ${typed} to confirm` });
      okBtn.disabled = true;
      input.addEventListener('input', () => { okBtn.disabled = input.value.trim() !== typed; });
    } else if (password) {
      input = el('input', { type: 'password', autocomplete: 'current-password', placeholder: 'Your password', 'aria-label': 'Your password' });
      okBtn.disabled = true;
      input.addEventListener('input', () => { okBtn.disabled = !input.value; });
    }
    const form = el('form', { method: 'dialog' },
      el('header', { class: 'dlg-head' }, el('div', { class: 'dlg-t' }, el('b', {}, title)),
        el('button', { class: 'icon', type: 'button', 'aria-label': 'Close', onclick: () => shut(d, 'cancel') }, svg(X_ICO))),
      el('div', { class: 'dlg-body' }, typeof body === 'string' ? el('p', {}, body) : body,
        typed ? el('label', { class: 'typed' }, el('span', {}, 'Type ', el('code', {}, typed), ' to confirm'), input) : null,
        password ? el('label', { class: 'typed' }, el('span', {}, 'Your sign-in password'), input) : null,
        error ? el('p', { class: 'ask-error', role: 'alert' }, error) : null),
      el('footer', { class: 'dlg-foot' }, el('button', { type: 'button', onclick: () => shut(d, 'cancel') }, cancel), okBtn));
    d.append(form);
    d.addEventListener('close', () => resolve(d.returnValue === 'ok' ? (typed ? input.value.trim() : password ? input.value : true) : false));
    d.showModal();
    (input ?? okBtn).focus();
  });
}

const IST = { timeZone: 'Asia/Kolkata' };
export const fmtTime = (d) => (d ? new Date(d).toLocaleString('en-IN', { ...IST, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '–');
export const fmtPhone = (p) => '+' + String(p).replace(/^(\d{2})(\d{5})(\d+)$/, '$1 $2 $3');
export const tag = (text, cls = '') => el('span', { class: `tag ${cls}` }, text);
export const ago = (d) => {
  if (!d) return '–';
  const s = (window.appNow - new Date(d).getTime()) / 1000;
  if (s < 0) return 'in ' + dur(-s);
  return dur(s) + ' ago';
};
export const dur = (s) => (s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : s < 172800 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} days`);

/** One-line summary of any stored message body. */
export function summarize(b) {
  switch (b.kind) {
    case 'text': return b.text;
    case 'choice': return `▸ ${b.title}`;
    case 'location': return `📍 ${b.name || ''} ${b.lat?.toFixed(4)}, ${b.lng?.toFixed(4)}`;
    case 'contact': return `👤 Contact: ${b.name} · ${b.number}`;
    case 'image': return b.private ? '📷 photo (moved to private storage)' : `📷 photo${b.caption ? ': ' + b.caption : ''}`;
    case 'audio': return b.heard ? `🎤 "${b.heard}"${b.answer ? ` (they said ${b.answer === 'yes' ? 'correct' : 'not correct'})` : ''}` : '🎤 voice note';
    case 'buttons': return b.text;
    case 'list': return b.text;
    case 'location_request': return `${b.text}\n[asks for location]`;
    case 'document': return `📄 ${b.filename}`;
    case 'template': return `[template ${b.name}] ${b.fallbackText}`;
    default: return `[${b.kind}]`;
  }
}

/**
 * Status tabs above a list, with counts ("All 24 · Waiting 3 · …"). options: [[value, label, cls?], …].
 * cls 'attn' / 'alert' colours the count when it needs a person. Returns { el, value, set(counts) }.
 */
export function tabs(options, onChange, start = '') {
  // remembered per page, so coming back shows the same tab (memorability)
  const memo = `hh.tab.${location.hash.split('/')[0] || '#overview'}`;
  let value = start;
  try { const v = localStorage.getItem(memo); if (!start && v != null && options.some(([o]) => o === v)) value = v; } catch { /* ignore */ }
  const btns = options.map(([v, label, cls]) => {
    const n = el('span', { class: `n${cls ? ' ' + cls : ''}` });
    const b = el('button', { type: 'button', role: 'tab', class: 'tab', 'aria-selected': String(v === value), onclick: () => {
      value = v; btns.forEach((x) => x.setAttribute('aria-selected', String(x === b))); slide(); center(true); try { localStorage.setItem(memo, v); } catch { /* ignore */ } onChange(v);
    } }, label, n);
    b.dataset.v = v;
    return b;
  });
  // the white highlight slides to the chosen tab
  const ind = el('span', { class: 'tab-ind', 'aria-hidden': 'true' });
  const box = el('div', { class: 'tabs', role: 'tablist' }, ind, btns);
  function slide() {
    const b = btns.find((x) => x.dataset.v === value);
    if (!b || !b.offsetWidth) return requestAnimationFrame(slide);
    ind.style.width = `${b.offsetWidth}px`; ind.style.transform = `translate(${b.offsetLeft - 3}px, ${b.offsetTop - 3}px)`;
    box.classList.add('ready');
  }
  // phones: the tabs are one line you swipe; the chosen one stays in view
  let centered = false;
  function center(smooth) {
    const b = btns.find((x) => x.dataset.v === value);
    if (b?.offsetWidth && box.scrollWidth > box.clientWidth) box.scrollTo({ left: b.offsetLeft - (box.clientWidth - b.offsetWidth) / 2, behavior: smooth && !calm() ? 'smooth' : 'auto' });
  }
  requestAnimationFrame(slide);
  addEventListener('resize', slide);
  return {
    el: box,
    get value() { return value; },
    set(counts) {
      for (const b of btns) {
        const n = b.querySelector('.n'); const c = counts[b.dataset.v];
        if (n.textContent !== String(c ?? '') && n.textContent !== '') { n.classList.remove('bump'); void n.offsetWidth; n.classList.add('bump'); }
        n.textContent = c ?? ''; n.hidden = c == null || (c === 0 && b.dataset.v !== '');
      }
      requestAnimationFrame(() => { slide(); if (!centered && box.isConnected) { centered = true; center(); } });
    },
  };
}

/** Round initials badge with a stable colour per name. */
const AV = ['#3b6cf6', '#0f8a5f', '#c2410c', '#7c3aed', '#0e7490', '#be185d', '#a16207', '#4d7c0f'];
export function avatar(name, size = 32) {
  if (window.hhAvatar) return window.hhAvatar(name, size); // drawn portrait (avatar.js); initials as a fallback
  const n = String(name || '?').trim();
  const parts = n.split(/\s+/).filter(Boolean);
  const ini = (parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : n.slice(0, 2)).toUpperCase();
  let h = 0; for (const ch of n) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return el('span', { class: 'av', style: `--av:${AV[h % AV.length]};width:${size}px;height:${size}px;font-size:${Math.round(size * 0.38)}px`, 'aria-hidden': 'true' }, ini);
}

/** Name cell: avatar + bold name + grey second line. */
export const who = (name, sub, extra) => el('div', { class: 'who' }, avatar(name), el('div', { class: 'who-t' }, el('b', {}, name || 'Unknown'), sub ? el('small', {}, sub) : null, extra ?? null));

/** Role badge with an icon: Worker, Shop, Property broker, House owner. */
const ROLE_ICON = { worker: 'wrench', shop: 'shops', broker: 'property', owner: 'overview' };
export const roleBadge = (role, label) => el('span', { class: `role role-${role}` }, icon(ROLE_ICON[role] ?? 'members'), label ?? role);

const seenRows = new Map(); // page + columns -> ids already shown (new ones flash on live updates)
const shownOnPhone = new Map(); // page + columns -> how many rows a phone shows
const moreText = (left) => `Show ${Math.min(40, left)} more${left > 40 ? ` (${left} left)` : ''}`;
const rowKey = (r) => r.id ?? r.phone ?? r.ref ?? r.property_id;
export function table(cols, rows, { onClick, selected } = {}) {
  const tkey = `${location.hash.split('/')[0]}|${cols.map((c) => c.label).join('|')}`;
  const seen = seenRows.get(tkey);
  const now = new Set(rows.map(rowKey));
  seenRows.set(tkey, now);
  const anim = (r, i) => (calm() ? '' : !seen ? 'row-in' : rowKey(r) != null && !seen.has(rowKey(r)) ? 'row-new' : '');
  if (!rows.length) return el('div', { class: 'empty' }, el('div', { class: 'em-ico' }, icon('inbox')), el('b', {}, 'Nothing here yet'), 'New items show up here as they happen.');
  // On phones (admin.css, table.list) each row becomes a compact item: the title, one thing at the right end, and
  // the rest on a small line below. A column's `m` says where it goes there: 'main' (title; the first column if none
  // says so), 'end' (right), 'plain' (below, without its column name), 'badge' (on the picture), 'block' (own line),
  // 'hide'. Without `m` it goes below with its column name. Empty cells ('–') are left out there.
  const hasMain = cols.some((c) => c.m === 'main');
  const cell = (c, r, i) => {
    const m = typeof c.m === 'function' ? c.m(r) : c.m ?? (!hasMain && i === 0 ? 'main' : null);
    const v = c.render ? c.render(r) : r[c.key] ?? '–';
    const txt = v instanceof Node ? v.textContent.trim() : String(v ?? '').trim();
    return el('td', { class: [c.num && 'num', m && `m-${m}`, (txt === '–' || (txt === '' && !(v instanceof Element && v.querySelector('img,svg,button,input')))) && 'nil'].filter(Boolean).join(' ') || null, 'data-label': c.label || null }, v);
  };
  // Long lists: phones show the first 20 and a "Show more" button (computers show everything).
  const base = shownOnPhone.get(tkey) ?? 20;
  const limit = rows.length <= base + 5 ? rows.length : base; // no button for only a few more
  const more = rows.length <= limit ? null : el('tr', { class: 'more-row' }, el('td', { colspan: cols.length }, el('button', { type: 'button', onclick: (e) => {
    const tr = e.currentTarget.closest('tr');
    const over = [...tr.parentElement.querySelectorAll('tr.over')];
    over.slice(0, 40).forEach((x) => x.classList.remove('over'));
    shownOnPhone.set(tkey, rows.length - Math.max(0, over.length - 40));
    if (over.length <= 40) tr.remove(); else e.currentTarget.textContent = moreText(over.length - 40);
  } }, moreText(rows.length - limit))));
  return el('table', { class: 'list' },
    el('thead', {}, el('tr', {}, cols.map((c) => el('th', { class: c.num ? 'num' : null }, c.label)))),
    el('tbody', {}, rows.map((r, i) => el('tr', { class: [onClick && 'click', selected?.(r) && 'sel', i >= limit && 'over', anim(r, i)].filter(Boolean).join(' '), style: `--i:${Math.min(i, 12)}`, onclick: onClick && (() => onClick(r)) },
      cols.map((c, n) => cell(c, r, n)))), more));
}

/**
 * Smoothly scrolls the work panel (not the whole page) so el sits under the top bar. scrollIntoView
 * also scrolled the page body, which pushed the menu and panel up and left a black gap below.
 */
export function scrollPanelTo(target, smooth = true) {
  if (!target) return;
  const main = document.getElementById('main');
  const phone = getComputedStyle(main).overflowY === 'visible'; // phones scroll the page instead
  const box = phone ? document.scrollingElement : main;
  const top = target.getBoundingClientRect().top - (phone ? 0 : main.getBoundingClientRect().top) + box.scrollTop - 72;
  box.scrollTo({ top: Math.max(0, top), behavior: smooth ? 'smooth' : 'auto' });
}

// --- shell ---
const loaded = {};
let current;
let navSeq = 0;
// Page switch: the old page fades out quickly, the new one fades and rises in. Uses the Web Animations
// API so it runs even when Windows "Animation effects" is off (that turns off CSS animations here).
const PAGE_OUT = [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(4px)' }];
const PAGE_IN = [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }];
let pageOutAnim = null;
/** Plays a short fade, but never leaves content faded if the browser does not play it (e.g. a hidden tab). */
const softly = (node, frames, opts) => { if (document.hidden) return; const a = node.animate(frames, opts); setTimeout(() => { if (a.playState !== 'finished') a.cancel(); }, opts.duration + 450); };
let refreshTimer;
let bell; // bell.js, once it has loaded
let unreachable = false; // the open page failed because the server did not answer
/** Reload once the server answers (a page file that failed to load is only fetched again after a reload). */
async function tryAgain(quiet = false) {
  if (!quiet) busy(1);
  try { await fetch('/login', { cache: 'no-store' }); if (unreachable) location.reload(); } catch { if (!quiet) toast('Still no answer from the app.', 'bad'); } finally { if (!quiet) busy(-1); }
}
setInterval(() => { if (unreachable) tryAgain(true); }, 5000);

/** Opens a page from code, e.g. 'safety/report-12', also when that address is already open. */
export function openPage(hash) {
  if (location.hash === `#${hash}`) show(hash); else location.hash = hash;
}

async function show(hash) {
  // '#settings/whatsapp' opens Settings at its WhatsApp section (pages read window.pageSub)
  const [id, sub] = String(hash).split('/');
  window.pageSub = sub ?? '';
  if (current === id && loaded[id]?.goTo) { loaded[id].goTo(window.pageSub); return; }
  const page = PAGES.find((p) => p.id === id) ?? PAGES.find((p) => p.id);
  current = page.id;
  document.body.classList.remove('nav-open');
  document.querySelectorAll('dialog[open]').forEach((d) => d.close());
  document.querySelectorAll('#side a[data-id]').forEach((a) => a.classList.toggle('on', a.dataset.id === page.id));
  syncSubs(page);
  const seq = ++navSeq;
  const wrap = document.querySelector('.page-wrap');
  if (document.getElementById('page').childElementCount && !document.hidden) {
    pageOutAnim?.cancel();
    pageOutAnim = wrap.animate(PAGE_OUT, { duration: 110, easing: 'cubic-bezier(.4, 0, 1, 1)', fill: 'forwards' });
    // never wait on the animation itself (a hidden tab does not play it): at most ~its length
    await Promise.race([pageOutAnim.finished.catch(() => {}), new Promise((r) => setTimeout(r, 120))]);
    if (seq !== navSeq) return; // another page was chosen meanwhile
  }
  const parent = page.parent && PAGES.find((p) => p.id === page.parent);
  document.getElementById('title').replaceChildren(...(parent ? [el('a', { class: 'crumb', href: `#${parent.id}` }, parent.label), el('span', { class: 'crumb-sep', 'aria-hidden': 'true' }, '/')] : []), page.label);
  document.getElementById('pageIco').replaceChildren(icon(page.id));
  const help = document.getElementById('help');
  help.replaceChildren(...(page.help ? [icon('info'), el('span', {}, page.help)] : []));
  document.title = `${page.label} · Household Agent`;
  const tools = document.getElementById('tools');
  const filters = document.getElementById('filters');
  const root = document.getElementById('page');
  tools.replaceChildren();
  filters.replaceChildren();
  filters.hidden = true;
  document.getElementById('main').scrollTop = 0;
  window.scrollTo(0, 0); // phones scroll the page, not the panel
  root.replaceChildren(skeleton());
  unreachable = false;
  pageOutAnim?.cancel(); pageOutAnim = null;
  softly(wrap, PAGE_IN, { duration: 260, easing: 'cubic-bezier(.2, .8, .2, 1)' });
  try {
    loaded[page.id] ??= await import(`./pages/${page.id}.js`);
    await loaded[page.id].render(root, tools);
    moveFilters(tools, filters);
    enter(root);
    countUp(root);
  } catch (e) {
    if (e.message === 'Signed out' || seq !== navSeq) return;
    unreachable = e instanceof TypeError && /fetch|import|load/i.test(e.message); // the browser's own words for "no answer"
    if (unreachable) tools.replaceChildren(); // its search boxes and buttons cannot work now
    root.replaceChildren(unreachable
      ? empty('Cannot reach the app.', el('span', {}, 'It may be stopped, or the internet may be off. This page opens by itself when it is back.', el('br'), el('button', { type: 'button', class: 'try-again', onclick: () => tryAgain() }, icon('refresh'), 'Try again')), 'alert')
      : empty('This page could not load.', e.message || 'Try Refresh, or check the server window for errors.'));
  }
}

/**
 * Pages put their search boxes and dropdowns in the page tools. Like a store admin, those live in a
 * filter bar above the list; buttons and links stay top-right. The nodes move, so their handlers keep working.
 */
function moveFilters(tools, filters) {
  const kids = [...tools.children];
  const isFilter = (n) => n.matches('input, select') || (n.matches('span.muted') && n.nextElementSibling?.matches('select'));
  const f = kids.filter(isFilter);
  if (!f.length) return;
  const hasSearch = f.some((n) => n.matches('input[type=search], input[type=text]'));
  filters.append(icon(hasSearch ? 'search' : 'chev'));
  // search boxes first (they stretch), then the dropdowns
  f.sort((a, b) => Number(b.matches('input')) - Number(a.matches('input')));
  f.forEach((n, i) => { if (i && n.matches('select') && !f[i - 1].matches('select, span')) filters.append(el('span', { class: 'sep' })); filters.append(n); });
  if (!hasSearch) { if (f.some((n) => n.matches('span'))) filters.firstChild.remove(); else filters.firstChild.replaceWith(el('span', { class: 'muted small' }, 'Filter')); }
  filters.hidden = false;
}

/**
 * Phones: a drop-down in the filter bar opens as a list from the bottom of the screen, with big rows.
 * admin.css lets the tap fall through the <select> to the bar; here we find which one was under the finger.
 */
document.getElementById('filters')?.addEventListener('click', (e) => {
  if (!matchMedia('(max-width: 560px)').matches || e.target.closest('input')) return;
  const sel = [...e.currentTarget.querySelectorAll('select')].find((s) => { const b = s.getBoundingClientRect(); return b.width && e.clientX >= b.left && e.clientX <= b.right && e.clientY >= b.top && e.clientY <= b.bottom; });
  if (!sel) return;
  const title = sel.getAttribute('aria-label') || sel.previousElementSibling?.textContent.trim() || 'Choose';
  const dlg = el('dialog', { class: 'picker', 'aria-label': title },
    el('div', { class: 'picker-t' }, title),
    el('div', { class: 'picker-l' }, [...sel.options].map((o) => el('button', { type: 'button', 'aria-pressed': String(o.selected), onclick: () => {
      dlg.close(); dlg.remove();
      if (sel.value !== o.value) { sel.value = o.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    } }, el('span', {}, o.textContent), o.selected ? icon('check') : null))));
  dlg.addEventListener('click', (x) => { if (x.target === dlg) { dlg.close(); dlg.remove(); } });
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  dlg.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' });
});

/** "Live" pill in the top bar: green when updates stream in, orange while reconnecting. */
let syncAt = Date.now(), syncState = 'live';
function sync(state) {
  syncState = state;
  if (state === 'live') syncAt = Date.now();
  paintSync();
}
function paintSync() {
  const b = document.getElementById('sync');
  if (!b) return;
  const s = Math.round((Date.now() - syncAt) / 1000);
  b.className = `sync ${syncState}`;
  b.lastChild.textContent = syncState === 'lost' ? 'Reconnecting…' : s < 10 ? 'Live · just updated' : s < 60 ? 'Live' : `Live · ${Math.round(s / 60)} min ago`;
  b.title = syncState === 'lost' ? 'Live updates stopped. Retrying by itself; what you see may be out of date.' : 'New messages, requests and decisions appear by themselves.';
}
setInterval(paintSync, 10000);

export function refresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => loaded[current]?.onLive?.(), 400); // debounce bursts of events
}

function showClock(c) {
  window.appNow = new Date(c.now).getTime();
  const ck = document.getElementById('clock'); if (ck) ck.textContent = fmtTime(c.now);

}
export const updateClock = showClock;

/** Small counts beside the menu items, so waiting work is visible from every page. */
async function updateCounts() {
  bell?.refreshBell();
  let o;
  try { o = await api('/admin/api/overview'); } catch { return; }
  const overdue = o.reviews.overdue_reports + o.reviews.overdue_appeals;
  const set = (id, n, cls = '') => {
    const a = document.querySelector(`#side a[data-id="${id}"]`);
    if (!a) return;
    const was = a.dataset.count;
    a.querySelector('.count')?.remove();
    a.dataset.count = n > 0 ? String(n) : '';
    if (n > 0) a.append(el('span', { class: `count ${cls}${was !== undefined && was !== String(n) ? ' bump' : ''}`, title: cls === 'alert' ? `${n} overdue or failed` : `${n} waiting` }, n));
  };
  set('verification', o.members.pending, 'attn');
  set('safety', o.reviews.open_reports + o.reviews.open_appeals, overdue ? 'alert' : 'attn');
  set('requests', o.requests.open);
  set('support', o.support, 'attn');
  set('customer-support', o.customerSupport, 'attn');
  set('timers', o.jobs.failed, 'alert');
  syncSubs();
}
/**
 * Sub-pages (Shop referrals, Verification queue) sit under their parent, like a store admin's menu:
 * shown while the parent or the sub-page is open, and always shown when they have work waiting.
 */
let subsPlaced = false;
function syncSubs(page = PAGES.find((p) => p.id === current)) {
  const openParent = page?.parent ?? page?.id;
  // The first placement (page load) is instant; after that sub-pages fold open and closed.
  if (!subsPlaced) { subsPlaced = true; document.body.classList.add('no-anim'); setTimeout(() => document.body.classList.remove('no-anim'), 80); }
  for (const a of document.querySelectorAll('nav a.sub')) {
    a.classList.toggle('collapsed', a.dataset.parent !== openParent && !a.dataset.count);
  }
  for (const a of document.querySelectorAll('nav a.has-sub')) a.classList.toggle('expanded', a.dataset.id === openParent);
}
export const refreshCounts = updateCounts;

/** Ctrl K / the sidebar box: filter the menu as you type, Enter opens the first match. */
function setupNavSearch() {
  const box = document.getElementById('navSearch');
  const links = () => [...document.querySelectorAll('#side a[data-id]')];
  const apply = () => {
    const q = box.value.trim().toLowerCase();
    document.getElementById('nav').classList.toggle('searching', !!q);
    for (const a of links()) a.classList.toggle('hide', !!q && !`${a.textContent} ${a.dataset.help ?? ''}`.toLowerCase().includes(q));
    // hide a group label when everything under it is hidden
    for (const g of document.querySelectorAll('nav .group')) {
      let n = g.nextElementSibling, any = false;
      while (n && !n.classList.contains('group')) { if (!n.classList.contains('hide')) any = true; n = n.nextElementSibling; }
      g.classList.toggle('hide', !any);
    }
  };
  box.addEventListener('input', apply);
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { const a = links().find((x) => !x.classList.contains('hide')); if (a) { location.hash = a.dataset.id; box.value = ''; apply(); box.blur(); } }
    if (e.key === 'Escape') { box.value = ''; apply(); box.blur(); }
  });
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') { e.preventDefault(); setRail(!document.body.classList.contains('rail')); }
  });
}

/** Collapsed menu: icons only, remembered on this computer. */
function setRail(on) {
  document.body.classList.toggle('rail', on);
  const b = document.getElementById('railBtn');
  b.setAttribute('aria-label', on ? 'Expand menu' : 'Collapse menu');
  b.title = `${on ? 'Expand' : 'Collapse'} menu (Ctrl B)`;
  const brand = document.querySelector('#side .brand');
  if (on) { brand.setAttribute('role', 'button'); brand.tabIndex = 0; brand.title = 'Expand menu (Ctrl B)'; brand.setAttribute('aria-label', 'Expand menu'); }
  else { brand.removeAttribute('role'); brand.removeAttribute('tabindex'); brand.title = 'Household Agent'; brand.removeAttribute('aria-label'); }
  try { localStorage.setItem('hh.rail', on ? '1' : ''); } catch { /* private mode */ }
}

function setupProfileMenu(who) {
  const btn = document.getElementById('meBtn'), menu = document.getElementById('meMenu');
  btn.append(el('span', { class: 'avatar', 'aria-hidden': 'true' }, who.slice(0, 2)), el('span', { class: 'who' }, el('b', {}, who), el('small', { title: 'App time. Settings can move it forward for demos.' }, icon('timers'), el('span', { id: 'clock' }, '–'))),
    el('span', { class: 'chev' }, icon('chev')));
  btn.title = `Signed in as ${who}`;
  const close = () => { menu.hidden = true; btn.setAttribute('aria-expanded', 'false'); };
  btn.addEventListener('click', (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; btn.setAttribute('aria-expanded', String(!menu.hidden)); });
  document.addEventListener('click', (e) => { if (!menu.contains(e.target)) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  menu.addEventListener('click', (e) => { if (e.target.closest('a')) close(); });
}

async function init() {
  const nav = document.getElementById('nav'), foot = document.getElementById('footNav');
  const parents = new Set(PAGES.filter((p) => p.parent).map((p) => p.parent));
  for (const p of PAGES) {
    if (p.group) { nav.append(el('div', { class: 'group' }, el('span', {}, p.group))); continue; }
    const a = el('a', { href: `#${p.id}`, 'data-id': p.id, 'data-help': p.help, 'data-parent': p.parent, title: p.label,
      class: [p.parent && 'sub collapsed', parents.has(p.id) && 'has-sub'].filter(Boolean).join(' ') || null },
    p.parent ? el('span', { class: 'branch', 'aria-hidden': 'true' }) : icon(p.id), el('span', { class: 'lbl' }, p.label));
    (p.foot ? foot : nav).append(a);
  }
  const phone = () => window.matchMedia('(max-width: 860px)').matches;
  document.body.classList.add('no-anim'); // opening the page already collapsed: no slide
  try { if (localStorage.getItem('hh.rail') && !phone()) setRail(true); } catch { /* ignore */ }
  setTimeout(() => document.body.classList.remove('no-anim'), 80);
  document.getElementById('railBtn').addEventListener('click', () => setRail(!document.body.classList.contains('rail')));
  // Collapsed menu: the logo is the expand button (no separate expand icon).
  const brand = document.querySelector('#side .brand');
  const expand = (e) => { if (!document.body.classList.contains('rail')) return; e.preventDefault(); setRail(false); };
  brand.addEventListener('click', expand);
  brand.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') expand(e); });
  setupNavSearch();
  // Desktop: the window itself never scrolls (only the work panel). Undo any stray page scroll at once.
  const desktop = matchMedia('(min-width: 861px)');
  addEventListener('scroll', () => { if (desktop.matches && (scrollX || scrollY)) scrollTo(0, 0); }, { passive: true });
  const main = document.getElementById('main');
  main.addEventListener('scroll', () => document.getElementById('topbar').classList.toggle('scrolled', main.scrollTop > 4), { passive: true });
  addEventListener('scroll', () => { if (!desktop.matches) document.getElementById('topbar').classList.toggle('scrolled', scrollY > 4); }, { passive: true }); // phones scroll the page
  // Phones and portrait tablets: the menu is a drawer. Esc, the dark backdrop, choosing a page or
  // widening the window past 860px closes it; the button says whether it is open.
  const menuBtn = document.getElementById('menuBtn');
  const setDrawer = (open) => { document.body.classList.toggle('nav-open', open); menuBtn.setAttribute('aria-expanded', String(open)); menuBtn.setAttribute('aria-label', open ? 'Close menu' : 'Open menu'); };
  menuBtn.setAttribute('aria-controls', 'side'); menuBtn.setAttribute('aria-expanded', 'false');
  menuBtn.addEventListener('click', () => { document.body.classList.remove('rail'); setDrawer(!document.body.classList.contains('nav-open')); });
  document.getElementById('scrim').addEventListener('click', () => setDrawer(false));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && document.body.classList.contains('nav-open')) { setDrawer(false); menuBtn.focus(); } });
  desktop.addEventListener('change', () => { if (desktop.matches) setDrawer(false); });
  new MutationObserver(() => { if (!document.body.classList.contains('nav-open')) menuBtn.setAttribute('aria-expanded', 'false'); }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  const s = await api('/admin/api/settings');
  setupProfileMenu(String(s.me).replace(/^admin:/, ''));
  showClock(s.clock);
  updateCounts();
  setInterval(async () => { showClock((await api('/admin/api/settings')).clock); updateCounts(); }, 30000);
  const es = new EventSource('/sim/api/events');
  let countTimer;
  const live = () => { refresh(); clearTimeout(countTimer); countTimer = setTimeout(updateCounts, 1500); sync('live'); };
  es.addEventListener('message', live);
  // visibility of system status: say when live updates stop, and when they are back
  let lost = false;
  es.addEventListener('open', () => { if (lost) { lost = false; toast('Back online. Everything is up to date.', 'ok'); live(); } sync('live'); });
  es.addEventListener('error', () => { lost = true; sync('lost'); });
  import('./ux.js').then((m) => m.setup());
  import('./ask.js').then((m) => m.setup());
  import('./bell.js').then(async (m) => { await m.setup(); bell = m; });
  try { const back = sessionStorage.getItem('hh.back'); sessionStorage.removeItem('hh.back'); if (back && !location.hash) history.replaceState(null, '', back); } catch { /* ignore */ }
  es.addEventListener('clock', (e) => { showClock(JSON.parse(e.data)); live(); });
  window.addEventListener('hashchange', () => show(location.hash.slice(1)));
  show(location.hash.slice(1) || 'overview');
}
init();
