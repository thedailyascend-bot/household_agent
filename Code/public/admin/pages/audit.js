import { api, el, fmtTime, table } from '../app.js';

let root, action, subject, rows = [];

// Each action gets a kind, so a long log can be scanned by colour AND word (never colour alone).
const KIND = [
  [/fail|reject|suspend|block|denied|error/, 'bad', 'Problem'],
  [/login|logout|password|admin\.created/, 'warn', 'Sign-in'],
  [/viewed|opened|export/, 'info', 'Viewed'],
  [/consent|approve|verified|reinstat|decision|lift|reverse|grant|uphold|dismiss|settings|announce|created|assigned|matched/, 'ok', 'Decision'],
];
const kindOf = (a) => KIND.find(([re]) => re.test(a)) ?? [null, '', 'Event'];
const who = (actor) => {
  const [type, name] = String(actor ?? '').split(':');
  const label = name ? `${name}` : type;
  return el('span', { class: `actor actor-${type === 'admin' ? 'admin' : type === 'system' ? 'system' : 'person'}`, title: actor }, type === 'admin' ? el('i', {}, (name || '?').slice(0, 2).toUpperCase()) : null, label);
};
const pretty = (d) => Object.entries(d).map(([k, v]) => el('span', { class: 'kv-chip' }, el('span', {}, k.replace(/_/g, ' ')), ' ', el('b', {}, Array.isArray(v) ? v.join(', ') : typeof v === 'object' ? JSON.stringify(v) : String(v))));

async function draw(more = false) {
  const before = more && rows.length ? `&before=${rows.at(-1).id}` : '';
  const page = await api(`/admin/api/audit?action=${encodeURIComponent(action.value.trim())}&subject=${encodeURIComponent(subject.value.trim())}${before}`);
  rows = more ? rows.concat(page) : page;
  root.replaceChildren(
    el('p', { class: 'muted small' }, 'The legal record: every consent, decision, report and admin action, with time and reason. It is kept when a person deletes their data, and never holds phone numbers or message text.'),
    el('div', { class: 'scroll' }, table([
      { label: 'When (app time)', m: 'end', render: (r) => fmtTime(r.at) },
      { label: 'Who', m: 'plain', render: (r) => who(r.actor) },
      { label: 'Action', m: 'main', render: (r) => { const [, cls, kind] = kindOf(r.action); return el('div', { class: 'act' }, el('span', { class: `act-dot ${cls}`, title: kind, 'aria-label': kind }), el('b', {}, r.action.replace(/^admin\./, '').replace(/[._]/g, ' ')), el('small', {}, r.action)); } },
      { label: 'About', render: (r) => (r.subject_ref ? el('code', { class: 'ref' }, r.subject_ref) : '') },
      { label: 'Reason', render: (r) => r.reason ?? '' },
      { label: 'Details', m: 'plain', render: (r) => (Object.keys(r.data ?? {}).length ? el('div', { class: 'kv-chips' }, pretty(r.data)) : '') },
    ], rows)),
    page.length === 100 ? el('p', {}, el('button', { onclick: () => draw(true) }, 'Load older')) : '',
  );
}

export async function render(el_, tools) {
  root = el_;
  action = el('input', { type: 'search', placeholder: 'Search actions, e.g. login or member', 'aria-label': 'Filter by action' });
  subject = el('input', { type: 'search', placeholder: 'Person reference, e.g. c_72f3…', 'aria-label': 'Filter by person reference' });
  subject.value = sessionStorage.getItem('auditSubject') ?? '';
  sessionStorage.removeItem('auditSubject');
  for (const i of [action, subject]) i.addEventListener('input', () => { clearTimeout(i.t); i.t = setTimeout(() => draw(), 300); });
  tools.append(action, subject);
  await draw();
}
export const onLive = () => root?.isConnected && !rows.length && draw();
