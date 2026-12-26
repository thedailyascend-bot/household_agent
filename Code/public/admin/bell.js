// The bell in the top bar: new members waiting for approval and customer reports, one short line each.
// Clicking a line opens it. What this person has already opened is remembered in this browser.
import { el, icon, ago, toast, detailPopup, openPage } from './app.js';
import { ROLE, showMember } from './pages/member-detail.js';
import { REASON, LEVEL } from './pages/safety.js';

const MEMO = 'hh.bell.read';
let read = new Set();
let known;            // ids seen since the page opened: anything new after that also shows a corner message
let items = { approvals: [], reports: [], support: [], customers: [] };
let waiting = { approvals: 0, reports: 0, support: 0, customers: 0 };
let btn, panel;

const saveRead = () => { try { localStorage.setItem(MEMO, JSON.stringify([...read])); } catch { /* private mode */ } };
const all = () => [...items.customers, ...items.support, ...items.approvals, ...items.reports];
const unread = () => all().filter((n) => !read.has(n.key));

// the time is part of an approval's key: someone rejected who applies again is new again
const approval = (m) => ({ key: `m${m.id}:${new Date(m.at).getTime()}`, ico: m.role === 'shop' ? 'shops' : 'verification', at: m.at,
  title: `${m.name || 'Someone'} wants to join`, sub: [ROLE[m.role] ?? m.role, m.category].filter(Boolean).join(' · '), open: () => openMember(m.id) });
const report = (r) => ({ key: `r${r.id}`, ico: 'alert', tone: r.level, at: r.at,
  title: `${REASON[r.reason] ?? r.reason}: ${r.name || 'a member'}`,
  sub: `${LEVEL[r.level][0]} · ${r.status === 'open' ? 'needs your decision' : 'counted, nothing to do'}`, open: () => openPage(`safety/report-${r.id}`) });

// their next message after an answer is new again: the time is part of the key
const support = (s) => ({ key: `s${s.id}:${new Date(s.at).getTime()}`, ico: 'support', at: s.at, title: s.new_work ? `${s.name || 'A worker'} wants to add another work` : `${s.name || 'A member'} wrote to the team`, sub: s.new_work ? 'check the proof' : 'waiting for your answer', open: () => openPage(`support/${s.phone}`) });
const customer = (s) => ({ key: `s${s.id}:${new Date(s.at).getTime()}`, ico: 'customer-support', at: s.at, title: `${s.name || 'A customer'} wrote to the team`, sub: 'waiting for your answer', open: () => openPage(`customer-support/${s.phone}`) });

function openMember(id) {
  detailPopup({ rows: [{ id }], kind: 'ID check', fill: (box, _row, ctx) => showMember(box, id, () => { ctx.close(); return true; }) });
}
function go(n) { read.add(n.key); saveRead(); close(); paint(); n.open(); }

function line(n) {
  return el('li', {}, el('button', { type: 'button', class: `bell-item${read.has(n.key) ? '' : ' new'}`, onclick: () => go(n) },
    el('span', { class: `bell-ico ${n.tone ?? ''}` }, icon(n.ico)),
    el('span', { class: 'bell-t' }, el('b', {}, n.title), el('small', {}, `${n.sub} · ${ago(n.at)}`)),
    read.has(n.key) ? null : el('i', { class: 'bell-dot', title: 'New' })));
}
function group(title, count, list, none, page, more) {
  return el('section', {},
    el('div', { class: 'bell-h' }, el('b', {}, title), count ? el('span', { class: 'pill warn' }, `${count} waiting`) : null,
      el('button', { type: 'button', class: 'link', onclick: () => { close(); openPage(page); } }, more)),
    list.length ? el('ul', {}, list.map(line)) : el('p', { class: 'muted small' }, none));
}

function paint() {
  const n = unread().length;
  btn.replaceChildren(icon('bell'), n ? el('span', { class: 'bell-n' }, n > 9 ? '9+' : n) : '');
  btn.setAttribute('aria-label', n ? `Notifications, ${n} new` : 'Notifications');
  if (panel.hidden) return;
  const top = panel.scrollTop;
  panel.replaceChildren(
    el('header', {}, el('b', {}, 'Notifications'),
      n ? el('button', { type: 'button', class: 'link', onclick: () => { for (const x of all()) read.add(x.key); saveRead(); paint(); btn.focus(); } }, 'Mark all as read') : null),
    group('Customer support', waiting.customers, items.customers, 'Nobody is waiting for an answer.', 'customer-support', 'See all'),
    group('Worker support', waiting.support, items.support, 'Nobody is waiting for an answer.', 'support', 'See all'),
    group('Approval requests', waiting.approvals, items.approvals, 'Nobody is waiting for approval.', 'verification', 'See all'),
    group('Reports', waiting.reports, items.reports, 'No reports in the last 7 days.', 'safety', 'See all'));
  panel.scrollTop = top;
}
function close() { panel.hidden = true; btn.setAttribute('aria-expanded', 'false'); }

export async function refreshBell() {
  let d;
  // checked in the background, so a failure stays quiet: the "Live" dot already shows a lost connection
  try { const r = await fetch('/admin/api/notifications'); if (!r.ok) return; d = await r.json(); } catch { return; }
  items = { approvals: d.approvals.map(approval), reports: d.reports.map(report), support: d.support.map(support), customers: (d.customers ?? []).map(customer) };
  waiting = d.waiting;
  const keys = new Set(all().map((n) => n.key));
  const fresh = known ? all().filter((n) => !known.has(n.key) && !read.has(n.key)) : [];
  known = new Set([...(known ?? []), ...keys]);
  if (fresh.length === 1) toast(fresh[0].title, '', 8000, { label: 'Open', run: () => go(fresh[0]) });
  else if (fresh.length) toast(`${fresh.length} new notifications`, '', 8000, { label: 'See', run: () => { if (panel.hidden) btn.click(); } });
  paint();
}

export async function setup() {
  try { read = new Set(JSON.parse(localStorage.getItem(MEMO) || '[]').slice(-300)); } catch { /* start fresh */ }
  btn = document.getElementById('bellBtn'); panel = document.getElementById('bellPanel');
  btn.addEventListener('click', () => { panel.hidden = !panel.hidden; btn.setAttribute('aria-expanded', String(!panel.hidden)); paint(); });
  // by path, not closest(): a click inside the panel may already have redrawn it
  document.addEventListener('click', (e) => { const p = e.composedPath(); if (!panel.hidden && !p.includes(panel) && !p.includes(btn) && !e.target.closest?.('.toast')) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.hidden) { close(); btn.focus(); } });
  await refreshBell();
}
