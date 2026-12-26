import { api, el, fmtTime, ago, table, empty, tabs, who, roleBadge, detailPopup } from '../app.js';
import { ROLE, statusTag, showMember } from './member-detail.js';

let root, listBox, role, search, selected, tab, meta, shown = [];

// Status tabs: the server sends every status (up to 300 newest); the tab filters and counts here.
const TABS = [['', 'All'], ['verified', 'ID Verified', 'ok'], ['pending_review', 'Waiting', 'attn'], ['suspended', 'Paused', 'alert'], ['rejected', 'Rejected']];

async function drawList() {
  const q = new URLSearchParams({ status: '', role: role.value, q: search.value.trim() });
  const all = await api(`/admin/api/members?${q}`);
  const counts = { '': all.length };
  for (const r of all) counts[r.status] = (counts[r.status] ?? 0) + 1;
  tab.set(counts);
  const rows = tab.value ? all.filter((r) => r.status === tab.value) : all;
  shown = rows;
  meta.replaceChildren(el('span', {}, `${rows.length} ${rows.length === 1 ? 'member' : 'members'}`, rows.length ? el('span', { class: 'pc' }, ' · click one to open their details (opening is logged)') : '',
    role.value ? ` · ${ROLE[role.value]}s` : '', search.value.trim() ? ` · matching "${search.value.trim()}"` : ''));
  listBox.replaceChildren(rows.length ? table([
    { label: 'Member', render: (r) => who(r.full_name || '–', r.business_name || r.category || '') },
    { label: 'Role', m: 'plain', render: (r) => roleBadge(r.role, ROLE[r.role]) },
    { label: 'Work / type', m: (r) => (r.business_name ? 'plain' : 'hide'), render: (r) => r.category ?? el('span', { class: 'muted' }, '–') },
    { label: 'Status', m: 'end', render: (r) => statusTag(r.status) },
    { label: 'Since', m: 'plain', render: (r) => el('span', { title: fmtTime(r.verified_at ?? r.submitted_at) }, ago(r.verified_at ?? r.submitted_at)) },
  ], rows, { onClick: (r) => open(r), selected: (r) => r.id === selected })
    : empty(tab.value || role.value || search.value.trim() ? 'No members match' : 'No members yet', tab.value || search.value.trim() ? 'Try another tab or clear the search.' : 'People who join on WhatsApp as a worker, shop, broker, owner, job seeker or company appear here.', 'members'));
}

function open(r) {
  const list = shown.slice();
  detailPopup({
    rows: list, index: list.indexOf(r), kind: 'Member',
    fill: (box, row) => showMember(box, row.id, () => { drawList(); }),
    onMove: (row) => { selected = row.id; drawList(); },
    onClose: () => { selected = undefined; drawList(); },
  });
}

export async function render(el_, tools) {
  root = el_;
  role = el('select', { 'aria-label': 'Role' }, [['', 'All roles'], ...Object.entries(ROLE)].map(([v, l]) => el('option', { value: v }, l)));
  search = el('input', { type: 'search', placeholder: 'Search by name, shop or phone number', 'aria-label': 'Search members' });
  role.addEventListener('change', drawList);
  search.addEventListener('input', () => { clearTimeout(search.t); search.t = setTimeout(drawList, 250); });
  tools.append(search, role);
  tab = tabs(TABS, drawList);
  meta = el('div', { class: 'list-meta' });
  listBox = el('div', { class: 'scroll' });
  root.replaceChildren(tab.el, meta, listBox);
  await drawList();
}
export const onLive = () => root?.isConnected && drawList();
