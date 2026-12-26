import { api, ask, el, fmtTime, tag, ago, table, empty, who, roleBadge, detailPopup, toast } from '../app.js';
import { ROLE, showMember, statusTag } from './member-detail.js';

let root, listBox, meta, autoBox, selected, rows = [];

/** The switch for automatic approval: workers and shops only. */
async function drawAuto() {
  const a = await api('/admin/api/auto-approval');
  const box = el('input', { type: 'checkbox', role: 'switch', 'aria-label': 'Automatic approval of workers and shops', disabled: !a.aiReady && !a.enabled });
  box.checked = a.enabled;
  box.addEventListener('change', async () => {
    const on = box.checked;
    const sure = await ask(on ? {
      title: 'Switch on automatic approval?', ok: 'Switch on',
      body: el('div', { class: 'stack' },
        el('p', {}, 'New workers and shops who pass every rule become ID Verified without anyone on the team looking, and can be sent to customers at once.'),
        el('p', {}, 'Their ID photo and selfie are read by the AI service (Anthropic). They are told this in the chat before they send, and can ask for a person instead.'),
        el('p', { class: 'muted small' }, 'AI can be wrong about faces, and it cannot tell a cleverly faked photo. Look through the approved list now and then. Anyone in doubt still comes to this queue. It never rejects anybody.')),
    } : { title: 'Switch off automatic approval?', ok: 'Switch off', body: 'From now on every worker and shop waits here for a person. Those already approved stay approved.' });
    if (!sure) { box.checked = !on; return; }
    try { await api('/admin/api/auto-approval', { enabled: on }); toast(on ? 'Automatic approval is on for workers and shops.' : 'Automatic approval is off. A person checks everyone.', 'ok'); } catch (e) { toast(e.message, 'bad'); }
    drawAuto();
  });
  const n = a.last30, parts = [...new Set(a.rules.map((r) => r.part))];
  autoBox.replaceChildren(el('div', { class: 'card auto-approve' },
    el('div', { class: 'aa-head' }, el('div', {}, el('h2', {}, 'Automatic approval ', tag(a.enabled ? (a.aiReady ? 'ON' : 'ON, but the AI is off') : 'OFF', a.enabled && a.aiReady ? 'real' : a.enabled ? 'failed' : '')),
      el('p', { class: 'muted small' }, a.aiReady ? 'For new workers and shops only. Brokers, house owners, job seekers, companies and a second kind of work always wait for a person. The AI starts 5 to 10 minutes after someone applies; you can decide before it.'
        : 'The AI is not available: add the Anthropic key, or switch the AI on in AI usage. Until then a person checks everyone.')),
      el('label', { class: 'switch' }, box, el('span', { class: 'track' }), el('span', {}, a.enabled ? 'On' : 'Off'))),
    n.approved + n.again + n.person ? el('p', { class: 'small' }, `Last 30 days: ${n.approved} approved, ${n.again} asked for a better photo, ${n.person} sent to a person. AI cost $${n.cost.toFixed(4)}.`) : null,
    el('details', {}, el('summary', {}, `The ${a.rules.length} rules, all of which must pass`),
      ...parts.map((p) => el('div', { class: 'aa-part' }, el('h3', {}, p), el('ul', { class: 'small' }, a.rules.filter((r) => r.part === p).map((r) => el('li', {}, r.text)))))),
    a.recent.length ? el('details', {}, el('summary', {}, `Approved by itself lately (${a.recent.length})`),
      table([
        { label: 'Member', render: (r) => who(r.full_name || '–', r.business_name || r.category || '') },
        { label: 'Role', m: 'plain', render: (r) => roleBadge(r.role, ROLE[r.role]) },
        { label: 'Now', m: 'plain', render: (r) => statusTag(r.status) },
        { label: 'Approved', m: 'end', render: (r) => el('span', { title: fmtTime(r.created_at) }, ago(r.created_at)) },
      ], a.recent, { onClick: (r) => detailPopup({ rows: a.recent, index: a.recent.indexOf(r), kind: 'Approved by itself', fill: (b, row) => showMember(b, row.id) }) })) : null));
}

async function drawList() {
  rows = await api('/admin/api/members?status=pending_review');
  meta.replaceChildren(rows.length ? el('span', {}, `${rows.length} waiting`, el('span', { class: 'pc' }, ' · click one to open their ID check; after each decision the next one opens')) : '');
  listBox.replaceChildren(table([
    { label: 'Applicant', render: (r) => who(r.full_name || '–', r.business_name || r.category || '') },
    { label: 'Joining as', m: 'plain', render: (r) => roleBadge(r.role, ROLE[r.role]) },
    { label: 'ID check', m: 'plain', render: (r) => (r.id_method === 'manual' ? 'ID photo' : r.id_method === 'digilocker_mock' ? 'DEMO DigiLocker' : r.id_method) },
    { label: 'Why it needs you', m: 'plain', render: (r) => (r.auto?.text ? el('span', { class: 'small', title: 'The automatic check stopped at this rule' }, r.auto.reason === 'spot_check' ? 'Spot check: everything passed' : `Could not confirm: ${r.auto.text}`)
      : r.auto_at ? el('span', { class: 'small muted', title: 'You can also decide it yourself before that' }, `Nothing yet: the AI checks it at ${fmtTime(r.auto_at)}`) : '–') },
    { label: 'Waiting', m: 'end', render: (r) => { const h = (window.appNow - new Date(r.submitted_at)) / 3600000; return el('span', { class: h > 24 ? 'time-bad' : h > 6 ? 'time-warn' : 'time-ok', title: `Sent ${fmtTime(r.submitted_at)}. Aim to check within a day.` }, ago(r.submitted_at)); } },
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
  autoBox = el('div');
  root.replaceChildren(autoBox, meta, listBox);
  await Promise.all([drawAuto(), drawList()]);
}
export const onLive = () => root?.isConnected && drawList();
