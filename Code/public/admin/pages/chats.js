import { api, el, fmtPhone, fmtTime, ago, summarize, tag, empty, avatar, tabs, detailPopup } from '../app.js';
import { ROLE, STATUS } from './member-detail.js';

let root, listBox, search, selected, tab, meta, shown = [];
const TABS = [['', 'All'], ['active', 'Last 24 h', 'ok'], ['busy', 'In a flow', 'attn'], ['real', 'Real phones']];
const FLOW = { register: 'Joining as a member', service: 'Asking for a service', shop: 'Looking for an item', property: 'Property', menu: 'At the menu' };
const doing = (r) => (r.flow ? `${FLOW[r.flow] ?? r.flow}${r.step ? ` · ${r.step.replace(/_/g, ' ')}` : ''}` : 'At the menu');

async function drawList() {
  const all = await api(`/admin/api/contacts?q=${encodeURIComponent(search.value.trim())}`);
  const day = (r) => r.last_message_at && window.appNow - new Date(r.last_message_at) < 86400000;
  const test = { '': () => true, active: day, busy: (r) => !!r.flow, real: (r) => r.channel === 'whatsapp' };
  tab.set(Object.fromEntries(TABS.map(([v]) => [v, all.filter(test[v]).length])));
  const rows = all.filter(test[tab.value]);
  shown = rows;
  meta.replaceChildren(el('span', {}, `${rows.length} ${rows.length === 1 ? 'person' : 'people'} · newest message first`, rows.length ? el('span', { class: 'pc' }, ' · click one to read the chat (opening is logged)') : null));
  if (!rows.length) return listBox.replaceChildren(empty(search.value.trim() ? 'Nobody matches' : 'No chats yet', search.value.trim() ? 'Try a name or the last digits of the number.' : 'Everyone who writes to the agent on WhatsApp (or the simulator) appears here.', 'chats'));
  listBox.replaceChildren(el('ul', { class: 'inbox' }, rows.map((r) => {
    const fresh = r.last_message_at && window.appNow - new Date(r.last_message_at) < 3600000;
    return el('li', { class: [r.phone === selected && 'sel', fresh && 'ib-fresh'].filter(Boolean).join(' '), onclick: () => open(r), tabindex: '0', onkeydown: (e) => e.key === 'Enter' && open(r) },
      avatar(r.display_name || r.phone, 36),
      el('div', { class: 'ib-main' },
        el('div', { class: 'ib-top' }, el('b', {}, r.display_name || fmtPhone(r.phone)), el('span', { class: 'ib-time', title: fmtTime(r.last_message_at) }, ago(r.last_message_at))),
        el('div', { class: 'ib-sub' },
          r.channel === 'whatsapp' ? tag('WhatsApp', 'real') : tag('Simulated'),
          r.lang === 'ta' ? tag('தமிழ்', 'info') : null,
          el('span', { class: 'ib-doing' }, doing(r)))),
      el('span', { class: 'ib-count', title: `${r.messages} messages` }, r.messages));
  })));
}

function open(r) {
  const list = shown.slice();
  detailPopup({
    rows: list, index: list.indexOf(r), kind: 'Chat', fill: (box, row) => showChat(box, row.phone),
    onMove: (row) => { selected = row.phone; drawList(); },
    onClose: () => { selected = undefined; drawList(); },
  });
}

export async function showChat(detailBox, phone) {
  // Opening a person is recorded in the legal log.
  const d = await api(`/admin/api/contacts/${phone}`);
  const c = d.contact;
  const chat = el('div', { class: 'chat' }, d.messages.length ? d.messages.map((m) => el('div', { class: `msg ${m.direction}` },
    summarize(m.body),
    m.body.kind === 'buttons' ? el('div', { class: 'opts' }, m.body.buttons.map((b) => `[${b.title}]`).join(' ')) : null,
    m.body.kind === 'list' ? el('div', { class: 'opts' }, m.body.sections.flatMap((s) => s.rows).map((r) => `• ${r.title}`).join('\n')) : null,
    (m.body.kind === 'image' || m.body.purpose === 'trade_proof') && m.body.private ? el('div', { class: 'muted small' }, `(${{ signboard: 'signboard', trade_proof: 'proof of work' }[m.body.purpose] ?? 'verification'} photo: see the member page)`) : null,
    m.body.kind === 'image' && m.body.file ? el('div', {}, el('a', { href: `/admin/api/messages/${m.id}/photo`, target: '_blank' }, 'open photo (logged)')) : null,
    m.body.kind === 'audio' && m.body.file ? el('div', {}, el('a', { href: `/admin/api/messages/${m.id}/voice`, target: '_blank' }, 'play voice note (logged)')) : null,
    el('div', { class: 'meta' }, fmtTime(m.created_at), m.status !== 'sent' && m.status !== 'received' ? [' · ', tag(m.status, m.status)] : null, m.error ? ` ${m.error}` : ''),
  )) : el('div', { class: 'empty' }, 'No messages'));
  detailBox.replaceChildren(el('div', { class: 'card' },
    el('div', { class: 'chat-head' }, avatar(c.display_name || c.phone, 40), el('div', { class: 'who-t' }, el('h2', {}, c.display_name || 'Unknown'), el('small', {}, fmtPhone(c.phone))), el('span', { class: 'spacer' }),
      c.channel === 'whatsapp' ? tag('Real WhatsApp', 'real') : tag('Simulated phone')),
    el('div', { class: 'kv small' },
      el('div', {}, 'Language'), el('div', {}, c.lang === 'ta' ? 'Tamil' : 'English'),
      el('div', {}, 'Joined'), el('div', {}, fmtTime(c.created_at)),
      el('div', {}, 'Last wrote'), el('div', {}, `${fmtTime(c.last_inbound_app_at)} (${ago(c.last_inbound_app_at)})`),
      el('div', {}, 'Doing now'), el('div', {}, doing(d.state ?? {})),
      el('div', {}, 'Log reference'), el('div', {}, el('a', { href: `#audit`, onclick: () => sessionStorage.setItem('auditSubject', c.ref) }, c.ref)),
    ),
    d.known?.length ? el('div', { class: 'known' }, el('b', {}, 'What we know about this person'), el('ul', {}, d.known.map((x) => el('li', {}, x)))) : null,
    d.members.length
      ? el('p', { class: 'small' }, 'Member: ', d.members.map((x) => el('a', { href: '#members', style: 'margin-right:8px' }, `${ROLE[x.role]} (${STATUS[x.status]})`)))
      : el('p', { class: 'muted small' }, c.consent_version ? 'Customer (not a member).' : 'Has not accepted the privacy notice yet.')),
    chat);
  chat.scrollTop = chat.scrollHeight;
}

export async function render(el_, tools) {
  root = el_;
  search = el('input', { type: 'search', placeholder: 'Search by name or phone number', 'aria-label': 'Search people' });
  search.addEventListener('input', () => { clearTimeout(search.t); search.t = setTimeout(drawList, 250); });
  tools.append(search);
  tab = tabs(TABS, drawList);
  meta = el('div', { class: 'list-meta' });
  listBox = el('div', { class: 'scroll' });
  root.replaceChildren(tab.el, meta, listBox);
  await drawList();
}
// Live: refresh the list only; the open chat reloads on click (each open is logged).
export const onLive = () => root?.isConnected && drawList();
