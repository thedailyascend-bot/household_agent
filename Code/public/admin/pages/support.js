// Worker support: its own window, apart from the customer chats. Left: members, those waiting for an answer
// first. Right: the chat with the team, a box to answer, and what customers see about this member.
// Customer support (customer-support.js) is this same window with customers, and their last requests under the chat.
import { api, el, fmtPhone, fmtTime, ago, tag, empty, avatar, tabs, toast, ask, detailPopup, icon } from '../app.js';
import { ROLE, STATUS } from './member-detail.js';
import { showChat } from './chats.js';

let who = 'members', root, listBox, pane, search, tab, rows = [], phone, drafts = {}, seen = '';
const TABS = [['waiting', 'Needs reply', 'attn'], ['open', 'Open'], ['closed', 'Done'], ['', 'All members']];
const WORDS = {
  members: { all: 'All members', one: 'member', none: 'When a worker or shop sends SUPPORT, they appear here. Open "All members" to write to someone first.' },
  customers: { all: 'All customers', one: 'customer', none: 'When a customer sends SUPPORT or taps Support in the menu, they appear here. Open "All customers" to write to someone first.' },
};
const TEST = { '': () => true, waiting: (r) => r.waiting, open: (r) => r.status === 'open', closed: (r) => r.status === 'closed' };

async function drawList() {
  const mine = who, list_ = await api(`/admin/api/support?who=${who}`);
  if (mine !== who) return; // the other support page was opened meanwhile
  rows = list_;
  const q = search.value.trim().toLowerCase(), digits = q.replace(/\D/g, '');
  const all = rows.filter((r) => !q || (r.name ?? '').toLowerCase().includes(q) || (digits && r.phone.includes(digits)));
  tab.set(Object.fromEntries(TABS.map(([v]) => [v, all.filter(TEST[v]).length])));
  const list = all.filter(TEST[tab.value]);
  if (!list.length) {
    listBox.replaceChildren(empty(q ? 'Nobody matches' : tab.value === 'waiting' ? 'Nobody is waiting' : 'No chats here',
      tab.value === 'waiting' && !q ? WORDS[who].none : ''));
    return;
  }
  listBox.replaceChildren(el('ul', { class: 'inbox' }, list.map((r) => el('li', { class: [r.phone === phone && 'sel', r.waiting && 'ib-fresh'].filter(Boolean).join(' '), tabindex: '0',
    onclick: () => open(r.phone), onkeydown: (e) => e.key === 'Enter' && open(r.phone) },
    avatar(r.name || r.phone, 36),
    el('div', { class: 'ib-main' },
      el('div', { class: 'ib-top' }, el('b', {}, r.name || fmtPhone(r.phone)), r.last_at ? el('span', { class: 'ib-time', title: fmtTime(r.last_at) }, ago(r.last_at)) : null),
      el('div', { class: 'ib-sub' }, el('span', { class: 'ib-doing' }, r.last_body ? `${r.last_sender === 'team' ? 'You: ' : ''}${r.last_body}`
        : [r.category ? (who === 'customers' ? `Last asked for: ${r.category}` : r.category) : ROLE[r.roles[0]] ?? 'No requests yet', r.area].filter(Boolean).join(' · ')))),
    r.new_work ? tag('New work', 'attn') : r.waiting ? tag('Reply', 'attn') : null))));
}

async function open(p) {
  phone = p;
  root.querySelector('.sup').classList.add('has');
  for (const li of listBox.querySelectorAll('li.sel')) li.classList.remove('sel');
  await Promise.all([drawPane(true), drawList()]);
}
function back() { phone = undefined; seen = ''; root.querySelector('.sup').classList.remove('has'); nothing(); drawList(); }
const nothing = () => pane.replaceChildren(empty(`Choose a ${WORDS[who].one}`, 'Their messages to the team open here. Opening one is recorded in the legal log.'));

async function drawPane(focus) {
  const mine = phone, d = await api(`/admin/api/support/${mine}`);
  if (mine !== phone) return; // another person was opened meanwhile
  seen = stamp(rows.find((r) => r.phone === mine));
  const c = d.contact, first = d.members.find((m) => m.status !== 'draft') ?? d.members[0];
  const name = first?.business_name || first?.full_name || c.display_name || fmtPhone(c.phone);
  const box = el('div', { class: 'chat sup-chat' }, d.messages.length ? d.messages.map((m) => el('div', { class: `msg ${m.sender === 'team' ? 'in' : 'out'}` }, m.body,
    m.photo_message ? el('div', {}, el('a', { href: `/admin/api/messages/${m.photo_message}/photo`, target: '_blank' }, 'Open photo (logged)')) : null,
    el('div', { class: 'meta' }, `${m.sender === 'team' ? by(m.created_by) : name} · ${fmtTime(m.created_at)}`)))
    : el('div', { class: 'empty' }, 'No messages with the team yet. Write the first one below.'));
  const text = el('textarea', { rows: '2', maxlength: '700', placeholder: 'Write your answer. They get it on WhatsApp.', 'aria-label': 'Your answer' });
  text.value = drafts[mine] ?? '';
  text.addEventListener('input', () => { drafts[mine] = text.value; });
  const go = el('button', { class: 'primary', type: 'submit' }, 'Send');
  const form = el('form', { class: 'sup-send', onsubmit: async (e) => {
    e.preventDefault();
    if (!text.value.trim() || go.disabled) return;
    go.disabled = true;
    try { await api(`/admin/api/support/${mine}/reply`, { text: text.value }); drafts[mine] = ''; text.value = ''; await drawList(); if (phone === mine) await drawPane(true); }
    catch { /* the message says why; the words stay in the box */ } finally { go.disabled = false; }
  } }, text, go);
  text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); } });
  pane.replaceChildren(
    el('div', { class: 'chat-head' }, el('button', { type: 'button', class: 'sup-back', onclick: back }, 'Back'), avatar(name, 40),
      el('div', { class: 'who-t' }, el('h2', {}, name), el('small', {}, `${d.members.map((m) => ROLE[m.role]).join(', ') || 'Customer'} · ${fmtPhone(c.phone)}${c.lang === 'ta' ? ' · Tamil' : ''}`)),
      el('span', { class: 'spacer' }),
      el('button', { type: 'button', class: 'small', onclick: () => detailPopup({ rows: [{ phone: mine }], kind: 'Full chat', fill: (b) => showChat(b, mine) }) }, 'Full chat'),
      d.open ? el('button', { type: 'button', class: 'small', onclick: async () => { try { const r = await api(`/admin/api/support/${mine}/close`, {}); toast(`Marked as done. ${told(r)}`, 'ok'); } catch { /* said */ } await drawList(); drawPane(); } }, icon('check'), 'Mark done') : null),
    ...d.members.flatMap((m) => m.trades.filter((x) => x.status === 'pending').map((x) => newWork(m, x, mine))),
    box, form,
    ...d.members.filter((m) => m.status !== 'draft' && m.status !== 'rejected').map((m) => profile(m, d, mine)),
    d.members.length ? '' : asked(d.requests));
  box.scrollTop = box.scrollHeight;
  if (focus && matchMedia('(min-width: 900px)').matches) text.focus({ preventScroll: true });
}

const STATE = { searching: 'looking for someone', offered: 'choosing', assigned: 'matched', unanswered: 'nobody was free', cancelled: 'cancelled' };
const OUTCOME = { completed: 'went well', no_show: 'did not come', problem: 'had a problem' };
/** What this customer asked for lately, so the answer fits. */
const asked = (list) => el('div', { class: 'card sup-asked' }, el('h3', {}, 'Last requests'), list.length
  ? el('ul', {}, list.map((r) => el('li', {}, el('b', {}, r.category), ` · ${[r.area, r.worker ? `${OUTCOME[r.outcome] ? `${r.worker}, ${OUTCOME[r.outcome]}` : `${STATE[r.status]} with ${r.worker}`}` : STATE[r.status], ago(r.created_at)].filter(Boolean).join(' · ')}`)))
  : el('p', { class: 'muted small' }, 'They have not asked for anything yet.'));

const told = (r) => (r.told ? 'They were told.' : 'WhatsApp could not deliver the note to them now.');
const by = (a) => String(a ?? 'our team').replace(/^admin:/, '');
const FIELD = { experience: 'experience', about: 'good at', area: 'area', experience_years: 'experience', full_name: 'name', business_name: 'shop name', category_id: 'kind of work' };
const said = (x) => (x.action === 'member.profile_photo_set' ? 'new photo' : x.action === 'member.profile_photo_removed' ? 'photo removed'
  : x.action.startsWith('member.trade_') ? `${x.data?.trade ?? 'other work'} ${{ verified: 'approved', rejected: 'rejected', removed: 'removed' }[x.action.slice(13)]}`
  : String(x.data?.field ?? '').split(', ').map((f) => FIELD[f] ?? f).join(', '));

const decide = async (mine, body, done) => {
  const r = await api(`/admin/api/support/${mine}/trade`, body);
  toast(`${done} ${told(r)}`, 'ok');
  await drawList();
  if (phone === mine) await drawPane();
};
const REFUSE = [['unclear', 'Proof is not clear'], ['other_work', 'Proof shows other work'], ['experience', 'Not enough experience']];
/** A worker asks to add another kind of work: what they said, the proof, and the decision. */
function newWork(m, x, mine) {
  const checked = el('input', { type: 'checkbox' }), yes = el('button', { type: 'button', class: 'primary small' }, 'Approve'), no = el('button', { type: 'button', class: 'small' }, 'Reject');
  const why = el('select', { 'aria-label': 'Why it is rejected' }, el('option', { value: '' }, 'Reason to reject'), REFUSE.map(([v, l]) => el('option', { value: v }, l)));
  const go = (body, done) => async () => {
    yes.disabled = no.disabled = true;
    try { await decide(mine, { tradeId: x.id, ...body() }, done); } catch { /* said */ } finally { yes.disabled = no.disabled = false; }
  };
  yes.addEventListener('click', go(() => ({ decision: 'approve', checked: checked.checked }), `${x.name_en} approved.`));
  no.addEventListener('click', go(() => ({ decision: 'reject', reason: why.value }), `${x.name_en} rejected.`));
  return el('div', { class: 'card sup-work' }, el('h3', {}, `Wants to add: ${x.name_en}`),
    el('p', {}, `${x.experience_years ?? 0} years. Can do: ${x.about || 'not said'}. The ID was checked when they joined.`),
    el('div', { class: 'sup-proof' }, x.files.map((f, i) => el('a', { href: `/admin/api/members/${m.id}/files/${f.id}`, target: '_blank' }, `Open proof ${i + 1}${f.pdf ? ' (PDF)' : ''}`))),
    el('div', { class: 'sup-decide' }, el('label', {}, checked, ' I checked the proof'), yes, el('span', { class: 'spacer' }), why, no));
}

/** Name, work, experience and "good at": what the member can ask the team to change. */
function profile(m, d, mine) {
  const pro = m.role === 'worker' || m.role === 'shop';
  const input = (key, attrs = {}) => { const i = el('input', { type: 'text', ...attrs }); i.value = m[key] ?? ''; i.dataset.key = key; return i; };
  const field = (label, node) => el('label', {}, el('span', {}, label), node);
  const cat = pro ? el('select', { 'data-key': 'category_id' }, d.categories.filter((k) => k.module === (m.role === 'shop' ? 'shop' : 'service'))
    .map((k) => el('option', { value: k.id, selected: Number(k.id) === Number(m.category_id) ? '' : null }, k.name_en))) : null;
  const save = el('button', { class: 'small', type: 'submit' }, 'Save changes');
  const form = el('form', { class: 'sup-form', onsubmit: async (e) => {
    e.preventDefault();
    const body = { memberId: m.id };
    for (const i of form.querySelectorAll('[data-key]')) body[i.dataset.key] = i.value;
    save.disabled = true;
    try { const r = await api(`/admin/api/support/${mine}/profile`, body); toast(r.changed.length ? `Saved. ${told(r)}` : 'Nothing was changed.', 'ok'); await drawList(); if (phone === mine) await drawPane(); }
    catch { /* said */ } finally { save.disabled = false; }
  } },
  field('Name', input('full_name', { maxlength: '60' })),
  m.role === 'shop' || m.role === 'broker' ? field(m.role === 'shop' ? 'Shop name' : 'Agency name', input('business_name', { maxlength: '80' })) : null,
  cat ? field(m.role === 'shop' ? 'Shop type' : 'Kind of work', cat) : null,
  pro ? field('Years of experience', input('experience_years', { type: 'number', min: '0', max: '50' })) : null,
  pro ? field('Good at (customers see this)', input('about', { maxlength: '120' })) : null, save);
  return el('details', { class: 'card sup-prof' }, el('summary', {}, `${ROLE[m.role]} profile`, ' ', tag(STATUS[m.status], m.status),
    el('small', {}, [m.location_name, m.photo ? 'photo added' : 'no photo'].filter(Boolean).join(' · '))), form,
  ...m.trades.filter((x) => x.status === 'verified').map((x) => el('p', { class: 'sup-also' }, `Also approved: ${x.name_en}, ${x.experience_years ?? 0} years${x.about ? `, ${x.about}` : ''} `,
    el('button', { type: 'button', class: 'small', onclick: async () => {
      if (!(await ask({ title: `Stop ${x.name_en} jobs for this worker?`, body: 'They keep their first work. They are told, and can ask again with a new proof.', ok: 'Remove' }))) return;
      try { await decide(mine, { tradeId: x.id, decision: 'remove' }, `${x.name_en} removed.`); } catch { /* said */ }
    } }, 'Remove'))),
  m === d.members[0] && d.changes.length ? el('p', { class: 'muted small' }, 'Last changes: ', d.changes.map((x) => `${said(x)} (${ago(x.created_at)}, ${/^m_/.test(x.actor) ? 'by the member' : `by ${by(x.actor)}`})`).join('; ')) : null);
}

const stamp = (r) => (r ? `${r.last_at}|${r.status}|${r.waiting}` : '');

export async function render(el_, tools, whose = 'members') {
  root = el_; who = whose; rows = [];
  phone = undefined; seen = '';
  search = el('input', { type: 'search', placeholder: 'Search by name or phone number', 'aria-label': `Search ${who}` });
  search.addEventListener('input', () => { clearTimeout(search.t); search.t = setTimeout(drawList, 250); });
  tools.append(search);
  tab = tabs(TABS.map(([v, label, ...x]) => [v, v ? label : WORDS[who].all, ...x]), drawList);
  listBox = el('div', { class: 'sup-list' });
  pane = el('div', { class: 'sup-pane' });
  nothing();
  root.replaceChildren(tab.el, el('div', { class: 'sup' }, listBox, pane));
  await drawList();
  if (window.pageSub) await goTo(window.pageSub);
}
/** '#support/<phone>' (from the bell): that person's chat. */
export async function goTo(sub) { if (/^\d{8,15}$/.test(sub ?? '')) await open(sub); }
// Live: the open chat is drawn again only when that person has something new (each opening is logged).
export const onLive = async () => {
  if (!root?.isConnected) return;
  await drawList();
  if (!phone || stamp(rows.find((r) => r.phone === phone)) === seen || pane.querySelector('.sup-prof[open]')) return;
  const typing = pane.contains(document.activeElement) && document.activeElement.tagName === 'TEXTAREA';
  await drawPane(typing);
};
