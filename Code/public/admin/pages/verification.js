import { api, el, fmtTime, ago, table, empty, who, roleBadge, detailPopup, toast } from '../app.js';
import { ROLE, showMember } from './member-detail.js';

let root, listBox, meta, selected, rows = [];

async function drawList() {
  rows = await api('/admin/api/members?status=pending_review');
  meta.textContent = rows.length ? `${rows.length} waiting · click one to open their ID check; after each decision the next one opens` : '';
  listBox.replaceChildren(table([
    { label: 'Applicant', render: (r) => who(r.full_name || '–', r.business_name || r.category || '') },
    { label: 'Joining as', render: (r) => roleBadge(r.role, ROLE[r.role]) },
    { label: 'ID check', render: (r) => (r.id_method === 'manual' ? 'ID photo' : r.id_method === 'digilocker_mock' ? 'DEMO DigiLocker' : r.id_method) },
    { label: 'Waiting', render: (r) => { const h = (window.appNow - new Date(r.submitted_at)) / 3600000; return el('span', { class: h > 24 ? 'time-bad' : h > 6 ? 'time-warn' : 'time-ok', title: `Sent ${fmtTime(r.submitted_at)}. Aim to check within a day.` }, ago(r.submitted_at)); } },
  ], rows, { onClick: (r) => open(r), selected: (r) => r.id === selected }));
  if (!rows.length) listBox.replaceChildren(el('div', { class: 'all-clear-big' }, empty('All caught up', 'Nobody is waiting for an ID check. New applicants appear here the moment they finish joining on WhatsApp.', 'check')));
}

// The application opens in a popup; after approving or rejecting, the next applicant opens.
function open(r) {
  const list = rows.slice();
  detailPopup({
    rows: list, index: list.indexOf(r), kind: 'ID check',
    fill: (box, row, ctx) => showMember(box, row.id, async () => {
      await drawList();
      if (!rows.length) { ctx.close(); toast('All caught up. Nobody is waiting for an ID check.', 'ok'); } // the payoff after a run of decisions
      else ctx.next();
      return true;
    }),
    onMove: (row) => { selected = row.id; drawList(); },
    onClose: () => { selected = undefined; drawList(); },
  });
}

export async function render(el_, tools) {
  root = el_;
  listBox = el('div', { class: 'scroll' });
  meta = el('div', { class: 'list-meta' });
  root.replaceChildren(meta, listBox);
  await drawList();
}
export const onLive = () => root?.isConnected && drawList();
