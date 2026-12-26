import { api, el, fmtTime, ago, table, tag, empty, detailPopup, toast, ask } from '../app.js';

const TYPE = { house: 'House', flat: 'Flat', plot: 'Plot / land', commercial: 'Shop / office' };
const STATUS = { active: ['live', 'real'], expired: ['expired', 'pending'], closed: ['closed', ''] };
const price = (p, purpose) => {
  const n = Number(p);
  const s = n >= 1e7 ? `₹${+(n / 1e7).toFixed(2)} crore` : n >= 1e5 ? `₹${+(n / 1e5).toFixed(2)} lakh` : `₹${n.toLocaleString('en-IN')}`;
  return purpose === 'rent' ? `${s} / month` : s;
};
const title = (l) => `${l.bhk ? `${l.bhk === 4 ? '4+' : l.bhk} BHK ` : ''}${TYPE[l.ptype]} · for ${l.purpose}`;

let root, listBox, leadsBox, status, selected, shown = [];

async function drawList() {
  const rows = await api(`/admin/api/listings?status=${status.value}`);
  shown = rows;
  listBox.replaceChildren(table([
    { label: 'Property ID', render: (l) => el('div', {}, el('b', {}, l.property_id), el('div', { class: 'muted small' }, title(l))) },
    { label: 'Price', m: 'block', render: (l) => price(l.price, l.purpose) },
    { label: 'Area', m: 'plain', key: 'area' },
    { label: 'Listed by', m: 'plain', render: (l) => el('div', {}, l.lister, el('div', { class: 'muted small' }, l.role === 'broker' ? 'broker (shown first)' : 'owner')) },
    { label: 'Status', m: 'end', render: (l) => el('div', {}, tag(...STATUS[l.status]), l.lister_status !== 'verified' ? el('div', {}, tag('lister not verified: hidden', 'failed')) : null) },
    { label: 'Enquiries', key: 'enquiries' },
    { label: 'Ends', render: (l) => el('span', { title: fmtTime(l.expires_at) }, l.status === 'active' ? ago(l.expires_at) : '–') },
  ], rows, { onClick: (l) => open(l), selected: (l) => l.id === selected }));
}

function open(r) {
  const list = shown.slice();
  detailPopup({
    rows: list, index: list.indexOf(r), kind: 'Listing', fill: (box, row) => showListing(box, row.id),
    onMove: (row) => { selected = row.id; drawList(); },
    onClose: () => { selected = undefined; drawList(); },
  });
}

async function showListing(detailBox, id) {
  const d = await api(`/admin/api/listings/${id}`);
  const l = d.listing;
  const photos = d.files.filter((f) => f.kind === 'photo');
  const sheet = d.files.find((f) => f.kind === 'sheet');
  detailBox.replaceChildren(
    el('div', { class: 'card' },
      el('h2', {}, `${l.property_id} `, tag(...STATUS[l.status])),
      el('div', { class: 'kv small' },
        el('div', {}, 'What'), el('div', {}, title(l)),
        el('div', {}, 'Price'), el('div', {}, price(l.price, l.purpose)),
        el('div', {}, 'Size'), el('div', {}, l.size_sqft ? `${Number(l.size_sqft).toLocaleString('en-IN')} sq ft` : '–'),
        el('div', {}, 'Area'), el('div', {}, el('a', { href: `https://www.openstreetmap.org/?mlat=${l.lat}&mlon=${l.lng}#map=16/${l.lat}/${l.lng}`, target: '_blank' }, l.area)),
        el('div', {}, 'Details'), el('div', {}, l.description || '–'),
        el('div', {}, 'Listed by'), el('div', {}, el('a', { href: '#members' }, `${l.lister} (${l.role})`)),
        el('div', {}, 'Published'), el('div', {}, fmtTime(l.published_at)),
        el('div', {}, 'Ends'), el('div', {}, fmtTime(l.expires_at)),
        el('div', {}, 'Sheet'), el('div', {}, sheet ? el('a', { href: `/sim/files/${sheet.file}`, target: '_blank' }, 'open PDF') : '–'),
        el('div', {}, 'Log reference'), el('div', {}, el('a', { href: '#audit', onclick: () => sessionStorage.setItem('auditSubject', l.ref) }, l.ref)))),
    el('div', { class: 'card' }, el('h2', {}, 'Photos'),
      photos.length ? el('div', { class: 'photos' }, photos.map((f) => el('figure', {}, el('img', { src: `/sim/files/${f.file}`, alt: 'photo' })))) : el('div', { class: 'muted small' }, 'No photos.')),
    el('div', { class: 'card' }, el('h2', {}, `Enquiries (${d.enquiries.length})`),
      table([{ label: 'When', render: (e) => fmtTime(e.created_at) }, { label: 'Who', render: (e) => e.seeker ?? '(deleted their data)' },
        { label: 'Owner told', render: (e) => (e.delivery === 'sent' ? 'yes' : tag(e.delivery, 'failed')) }], d.enquiries)),
  );
}

async function drawLeads() {
  const rows = await api('/admin/api/leads');
  leadsBox.replaceChildren(el('h2', {}, 'Broker leads (seekers who asked brokers to contact them)'),
    table([
      { label: 'When', m: 'end', render: (r) => ago(r.created_at) },
      { label: 'Looking for', m: 'main', render: (r) => `${r.ptype ? TYPE[r.ptype] : 'any'}${r.bhk ? ` · ${r.bhk === 4 ? '4+' : r.bhk} BHK` : ''} · ${r.purpose}` },
      { label: 'Area', m: 'plain', key: 'area' },
      { label: 'Budget', render: (r) => (r.budget ? price(r.budget, r.purpose) : 'any') },
      { label: 'Brokers', render: (r) => `${r.delivered} of ${r.brokers} reached` },
      { label: 'Check-in', m: 'block', render: checkIn },
    ], rows));
}

const OUTCOME = { found: ['Found a place', 'real'], looking: ['Still looking', 'pending'], problem: ['Had a problem', 'failed'] };

/** The 24-hour "How is it going?" to the customer: waiting (with a send-now button), sent, or answered. */
function checkIn(r) {
  if (r.seeker_deleted) return el('span', { class: 'muted small' }, 'customer deleted their data');
  const notes = [r.helped_by && `helped by ${r.helped_by}`, r.no_contact && `${r.no_contact} broker(s) never called`, r.reports && `${r.reports} report(s)`].filter(Boolean).join(' · ');
  if (r.outcome) return el('div', {}, tag(...OUTCOME[r.outcome]), notes ? el('div', { class: 'muted small' }, notes) : null);
  if (r.followup_sent_at) return el('div', {}, el('span', { class: 'small' }, `asked ${fmtTime(r.followup_sent_at)}`), notes ? el('div', { class: 'muted small' }, notes) : el('div', { class: 'muted small' }, 'no answer yet'));
  if (!r.followup_pending) return '–';
  return el('div', {}, el('button', { onclick: async (e) => {
    const b = e.currentTarget;
    const real = r.seeker_channel === 'whatsapp';
    if (real && !(await ask({ title: 'Send the check-in to a real customer now?', body: `${r.seeker_name || 'This customer'} is on real WhatsApp. They get "How is it going?" now instead of 24 hours after the brokers got their number.`, ok: 'Send now' }))) return;
    b.disabled = true;
    try { await api(`/admin/api/leads/${r.id}/followup-now`, {}); toast(real ? 'Check-in sent to the customer on WhatsApp.' : "Check-in sent. Open the customer's chat in the simulator to answer."); drawLeads(); }
    catch { b.disabled = false; }
  } }, 'Send follow-up now'), el('div', { class: 'muted small' }, `due ${ago(new Date(new Date(r.created_at).getTime() + 86400000))}`));
}

export async function render(el_, tools) {
  root = el_;
  status = el('select', { 'aria-label': 'Show listings' }, [['', 'All listings'], ['active', 'Live'], ['expired', 'Expired'], ['closed', 'Closed']].map(([v, l]) => el('option', { value: v }, l)));
  status.addEventListener('change', drawList);
  tools.append(status);
  listBox = el('div', { class: 'scroll' });
  leadsBox = el('div', { class: 'card', style: 'margin-top:16px' });
  root.replaceChildren(listBox, leadsBox);
  await Promise.all([drawList(), drawLeads()]);
}
export const onLive = () => root?.isConnected && (drawList(), drawLeads());
