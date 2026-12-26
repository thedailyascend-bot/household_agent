import { api, el, fmtTime, ago, dur, table, tag, empty, tabs, detailPopup, toast, ask } from '../app.js';

const STATUS = { searching: ['Searching', 'pending st'], offered: ['Someone available', 'info st'], assigned: ['Matched', 'real st'], unanswered: ['Unanswered', 'failed st'], cancelled: ['Cancelled', 'st'] };
const TABS = [['', 'All'], ['searching', 'Searching', 'attn'], ['offered', 'Someone available', 'attn'], ['assigned', 'Matched', 'ok'], ['unanswered', 'Unanswered', 'alert'], ['cancelled', 'Cancelled']];
const MAX_ROUNDS = 3;
/** Round progress as dots: ●●○ 2 of 3. */
const rounds = (n) => el('span', { class: 'rounds', title: `Round ${n} of ${MAX_ROUNDS}` }, Array.from({ length: MAX_ROUNDS }, (_, i) => el('i', { class: i < n ? 'on' : null })), el('span', {}, `${n}/${MAX_ROUNDS}`));
/** First reply, coloured against the 5-minute goal. */
const reply = (a, b) => { if (!a || !b) return el('span', { class: 'muted' }, '–'); const s = (new Date(b) - new Date(a)) / 1000; return el('span', { class: s <= 300 ? 'time-ok' : s <= 900 ? 'time-warn' : 'time-bad', title: 'Goal: within 5 minutes' }, dur(s)); };
const REASON = { no_supply: 'no verified member nearby', no_response: 'nobody replied in 3 rounds', no_listing: 'no listing matched', seeker_cancelled: 'customer cancelled', seeker_deleted: 'customer deleted their data' };
const WHEN = { now: 'right now', today: 'today', flexible: 'any day' };
const RESP = { available: ['Available', 'real'], declined: ['Not now', ''], late: ['too late', ''] };
const sTag = (s) => tag(...(STATUS[s] ?? [s, '']));
const secs = (a, b) => (a && b ? dur((new Date(b) - new Date(a)) / 1000) : '');

let root, listBox, demandBox, tab, meta, selected, module = '', shown = [];
const FEEDBACK = { had_it: ['customer: had it', 'real'], not_in_stock: ['customer: NOT in stock', 'failed'], did_not_go: ['customer did not go', ''] };

async function drawList() {
  const all = await api(`/admin/api/requests?status=&module=${module}`);
  const counts = { '': all.length };
  for (const r of all) counts[r.status] = (counts[r.status] ?? 0) + 1;
  tab.set(counts);
  const rows = tab.value ? all.filter((r) => r.status === tab.value) : all;
  shown = rows;
  const fast = all.filter((r) => r.first_response_at && new Date(r.first_response_at) - new Date(r.created_at) <= 300000).length;
  meta.replaceChildren(`${rows.length} ${rows.length === 1 ? 'request' : 'requests'}`, all.length ? ` · ${Math.round((fast / all.length) * 100)}% answered within 5 min (goal 60%)` : '');
  listBox.replaceChildren(rows.length ? table([
    { label: 'Request', render: (r) => el('div', { class: 'who-t' }, el('b', {}, r.category), el('small', {}, `${r.location_name ?? 'pin'} · ${WHEN[r.urgency]}`)) },
    { label: 'Status', m: 'end', render: (r) => el('div', {}, sTag(r.status), r.closed_reason ? el('div', { class: 'muted small' }, REASON[r.closed_reason] ?? r.closed_reason) : null) },
    { label: 'Rounds', m: 'plain', render: (r) => el('div', {}, rounds(r.round), el('div', { class: 'muted small' }, `${r.alerts} asked · ${r.available} available`)) },
    { label: 'First reply', render: (r) => reply(r.created_at, r.first_response_at) },
    { label: 'Matched with', render: (r) => el('div', {}, r.assigned_to ? `${r.assigned_to}${r.auto_assigned ? ' (auto)' : ''}` : el('span', { class: 'muted' }, '–'),
      r.stock_feedback ? el('div', {}, tag(...FEEDBACK[r.stock_feedback])) : null) },
    { label: 'Created', m: 'plain', render: (r) => el('span', { title: fmtTime(r.created_at) }, ago(r.created_at)) },
  ], rows, { onClick: (r) => open(r), selected: (r) => r.id === selected })
    : empty(tab.value ? 'Nothing in this tab' : 'No requests yet', tab.value ? 'Try the All tab.' : 'Customer requests from WhatsApp appear here as they come in.', 'requests'));
}

function open(r) {
  const list = shown.slice();
  detailPopup({
    rows: list, index: list.indexOf(r), kind: 'Request', fill: (box, row) => showRequest(box, row.id),
    onMove: (row) => { selected = row.id; drawList(); },
    onClose: () => { selected = undefined; drawList(); },
  });
}

async function showRequest(detailBox, id) {
  const d = await api(`/admin/api/requests/${id}`);
  const q = d.request;
  const rounds = [...new Set(d.alerts.map((a) => a.round))];
  detailBox.replaceChildren(
    el('div', { class: 'card' },
      el('h2', {}, `${q.category} `, sTag(q.status)),
      d.followupPending ? el('div', { class: 'row', style: 'margin:4px 0 12px' },
        el('button', { class: 'primary', onclick: async (e) => {
          const b = e.currentTarget;
          const real = q.seeker_channel === 'whatsapp';
          if (real && !(await ask({ title: 'Send the follow-up to a real customer now?', body: `${q.seeker_name || 'This customer'} is on real WhatsApp. They get "How did it go?" now instead of 24 hours after the match, maybe before the work is done.`, ok: 'Send now' }))) return;
          b.disabled = true;
          try { await api(`/admin/api/requests/${q.id}/followup-now`, {}); toast(real ? 'Follow-up sent to the customer on WhatsApp.' : "Follow-up sent. Open the customer's chat in the simulator to rate."); showRequest(detailBox, id); }
          catch { b.disabled = false; }
        } }, 'Send follow-up now'),
        el('span', { class: 'muted small' }, 'Asks the customer "How did it go?" now instead of 24 hours after the match.')) : null,
      el('div', { class: 'kv small' },
        el('div', {}, 'Customer'), el('div', {}, q.seeker_name || 'Unknown'),
        el('div', {}, 'Problem'), el('div', {}, q.description || '–'),
        el('div', {}, 'When'), el('div', {}, WHEN[q.urgency]),
        el('div', {}, 'Where'), el('div', {}, el('a', { href: `https://www.openstreetmap.org/?mlat=${q.lat}&mlon=${q.lng}#map=15/${q.lat}/${q.lng}`, target: '_blank' }, q.location_name || 'pin')),
        el('div', {}, 'Created'), el('div', {}, fmtTime(q.created_at)),
        el('div', {}, 'First "Available"'), el('div', {}, q.first_response_at ? `${fmtTime(q.first_response_at)} (after ${secs(q.created_at, q.first_response_at)})` : '–'),
        el('div', {}, 'Matched'), el('div', {}, q.assigned_at ? `${fmtTime(q.assigned_at)}${q.auto_assigned ? ' · picked automatically (no choice in 3 min)' : ' · chosen by the customer'}` : '–'),
        el('div', {}, 'Follow-up'), el('div', {}, q.followup_sent_at ? `sent ${fmtTime(q.followup_sent_at)}${q.rating ? ` · rated ${'★'.repeat(q.rating)}` : q.outcome ? ` · answered: ${q.outcome.replace('_', ' ')}` : ''}` : q.assigned_at ? 'goes out 24 hours after the match' : '–'),
        el('div', {}, 'Closed because'), el('div', {}, q.closed_reason ? (REASON[q.closed_reason] ?? q.closed_reason) : '–'),
        el('div', {}, 'Log reference'), el('div', {}, el('a', { href: '#audit', onclick: () => sessionStorage.setItem('auditSubject', q.ref) }, q.ref)))),
    ...rounds.map((n) => el('div', { class: 'card' },
      el('h2', {}, `Round ${n}`),
      table([
        { label: 'Member', render: (a) => el('span', {}, a.member, a.chosen ? ' ✅' : '') },
        { label: 'Slot', render: (a) => (a.slot === 'new' ? tag('new member') : 'ranked') },
        { label: 'Distance', render: (a) => (a.distance_m < 1000 ? `${a.distance_m} m` : `${(a.distance_m / 1000).toFixed(1)} km`) },
        { label: 'Score', render: (a) => Number(a.rank_score).toFixed(0) },
        { label: 'Alert', render: (a) => (a.delivery === 'sent' ? 'delivered' : tag(a.delivery, 'failed')) },
        { label: 'Reply', m: 'end', render: (a) => (a.response ? el('span', {}, tag(...RESP[a.response]), ` after ${secs(a.sent_at, a.responded_at)}`) : el('span', { class: 'muted' }, 'no reply')) },
      ], d.alerts.filter((a) => a.round === n)))),
    el('p', { class: 'muted small' }, 'Score = customer rating 35 + reliability 30 + recency 20 + response 15, minus confirmed reports. New members start at the average for their trade. Ties go to the nearest.'),
  );
}

async function drawDemand() {
  const rows = await api('/admin/api/demand');
  demandBox.replaceChildren(el('h2', {}, 'Unanswered demand, last 90 days'),
    el('p', { class: 'muted small' }, 'Every request nobody answered. Shows which category to recruit next, and where. No personal data is kept here.'),
    table([
      { label: 'Category', key: 'category' }, { label: 'Area', m: 'plain', key: 'area' },
      { label: 'Why', m: 'plain', render: (r) => REASON[r.reason] ?? r.reason }, { label: 'Times', m: 'end', render: (r) => el('span', {}, String(r.times), el('span', { class: 'ph' }, '×')) },
      { label: 'Last', m: 'plain', render: (r) => ago(r.last_at) },
    ], rows));
}

export const render = (el_, tools) => renderFor(el_, tools, '');

/** module: '' = all, 'service' or 'shop' (the Shop referrals page). */
export async function renderFor(el_, tools, mod) {
  root = el_;
  module = mod;
  tab = tabs(TABS, drawList);
  meta = el('div', { class: 'list-meta' });
  listBox = el('div', { class: 'scroll' });
  demandBox = el('div', { class: 'card', style: 'margin-top:16px' });
  root.replaceChildren(tab.el, meta, listBox, demandBox);
  await Promise.all([drawList(), drawDemand()]);
}
export const onLive = () => root?.isConnected && (drawList(), drawDemand());
