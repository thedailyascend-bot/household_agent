// Reports & demand log (PDF p3): what each member received, won and (estimated) earned this month,
// whether their monthly report went out, and every search nobody answered.
import { api, el, ago, table, tag } from '../app.js';

const ROLE = { worker: 'Worker', shop: 'Shop', broker: 'Broker', owner: 'Owner' };
const REASON = { no_supply: 'no verified member nearby', no_response: 'nobody replied in 3 rounds', no_listing: 'no listing matched' };
const rupees = (n) => `₹${Math.round(n ?? 0).toLocaleString('en-IN')}`;
let root, month, days;

async function draw() {
  const [m, d] = await Promise.all([api(`/admin/api/reports/members?month=${month.value}`), api(`/admin/api/reports/demand?days=${days.value}`)]);
  root.replaceChildren(
    el('div', { class: 'card' },
      el('h2', {}, `Members, ${m.month}`),
      el('p', { class: 'muted small' }, 'Earnings are ESTIMATED from the rates on Settings (the owner should set real figures). Reports go out on the 1st for the month before.'),
      el('div', { class: 'scroll' }, table([
        { label: 'Member', render: (r) => el('div', {}, el('b', {}, r.name), el('div', { class: 'muted small' }, `${ROLE[r.role]}${r.status === 'suspended' ? ' · paused' : ''}`)) },
        { label: 'Alerts / leads', render: (r) => (r.stats ? r.stats.alerts + r.stats.leads : 0) },
        { label: 'Won', render: (r) => r.stats?.won ?? 0 },
        { label: 'Est. earnings', m: 'end', render: (r) => rupees(r.stats?.estimated) },
        { label: 'Median reply', render: (r) => (r.stats?.medianResponseSec != null ? `${r.stats.medianResponseSec} s` : '–') },
        { label: 'Finished', render: (r) => { const s = r.stats; const n = s ? s.completed + s.problems + s.noShows : 0; return n ? `${Math.round((s.completed / n) * 100)}%` : '–'; } },
        { label: 'Rating', render: (r) => (r.stats?.stars != null ? `${r.stats.stars} ★` : '–') },
        { label: 'Enquiries', render: (r) => r.stats?.enquiries ?? 0 },
        { label: 'Report', render: (r) => (r.report ? tag(r.report === 'sent' ? 'sent' : r.report, r.report === 'sent' ? 'real' : r.report.startsWith('skipped') ? '' : 'failed') : el('span', { class: 'muted' }, 'not yet')) },
      ], m.rows))),
    el('div', { class: 'card' },
      el('h2', {}, `Unanswered demand, last ${d.days} days`),
      el('p', { class: 'muted small' }, 'Every search nobody answered: which category to recruit next, and where. No personal data.'),
      table([
        { label: 'What', key: 'what' }, { label: 'Area', m: 'plain', key: 'area' },
        { label: 'Why', m: 'plain', render: (r) => REASON[r.reason] ?? r.reason }, { label: 'Times', m: 'end', render: (r) => el('span', {}, String(r.times), el('span', { class: 'ph' }, '×')) }, { label: 'Last', m: 'plain', render: (r) => ago(r.last_at) },
      ], d.rows)),
  );
}

export async function render(el_, tools) {
  root = el_;
  const now = new Date(window.appNow || Date.now());
  const months = Array.from({ length: 6 }, (_, i) => { const x = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 15)); return x.toISOString().slice(0, 7); });
  month = el('select', { 'aria-label': 'Month' }, months.map((x) => el('option', { value: x }, x)));
  days = el('select', { 'aria-label': 'Unanswered demand from the last' }, [30, 90, 365].map((x) => el('option', { value: x, selected: x === 90 ? 'selected' : null }, `${x} days`)));
  month.addEventListener('change', draw);
  days.addEventListener('change', draw);
  tools.append(month, days);
  await draw();
}
export const onLive = () => root?.isConnected && draw();
