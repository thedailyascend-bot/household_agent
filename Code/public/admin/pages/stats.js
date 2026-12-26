// Stats: who ranks best among workers, shops and brokers, filtered by category, and how the
// ranking is weighted. Weights are previewed before saving; every saved change is in the legal log.
import { api, el, ago, table, tag, empty, tabs, who, detailPopup, toast, ask } from '../app.js';
import { showMember } from './member-detail.js';

const KINDS = [['worker', 'Workers'], ['shop', 'Shops'], ['broker', 'Brokers']];
const PARTS = ['rating', 'reliability', 'recency', 'response'];
let root, tab, category, search, tilesBox, listBox, weightsBox, data, shown = [], draft, preview = null;

const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '–');
const secs = (s) => (s == null ? '' : s < 90 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`);
const stars = (r) => (r.stars == null ? '–' : el('span', { class: 'nowrap', title: `${r.ratings} rating(s)` }, `★ ${r.stars}`, el('span', { class: 'muted small' }, ` · ${r.ratings}`)));
const scoreCell = (r) => el('div', { class: 'lb-score' },
  el('b', {}, String(r.score)), el('div', { class: 'track' }, el('span', { style: `width:${Math.max(0, Math.min(100, r.score))}%` })));
const rankCell = (r) => el('span', { class: `lb-rank${r.rank <= 3 ? ` top${r.rank}` : ''}` }, String(r.rank));
const memberCell = (r) => who(r.name, [data.role === 'broker' ? null : r.category, r.area].filter(Boolean).join(' · ') || '–',
  r.isNew || r.strikes ? el('div', { style: 'display:flex;gap:4px;margin-top:2px' }, r.isNew ? tag('NEW', 'info') : null, r.strikes ? tag(`${r.strikes} strike(s)`, 'failed') : null) : null);

function columns() {
  const base = [
    { label: '#', m: 'badge', render: rankCell },
    { label: data.role === 'broker' ? 'Broker' : data.role === 'shop' ? 'Shop' : 'Worker', m: 'main', render: memberCell },
    { label: 'Score', m: 'end', render: scoreCell },
    { label: 'Stars', m: 'plain', render: stars },
  ];
  if (data.role === 'broker') return [...base,
    { label: 'Leads', render: (r) => String(r.leads), num: true },
    { label: 'Called the customer', render: (r) => (r.answered ? `${pct(r.answered - r.noContact, r.answered)} of ${r.answered}` : '–') },
    { label: 'Helped', render: (r) => (r.helped ? String(r.helped) : '–'), num: true },
    { label: 'Listings', render: (r) => (r.listings ? String(r.listings) : '–'), num: true },
    { label: 'Reports', render: (r) => (r.reports ? String(r.reports) : '–'), num: true },
  ];
  const done = (r) => r.completed + r.noShow + r.problem;
  return [...base,
    { label: 'Jobs', render: (r) => String(r.jobs), num: true },
    { label: data.role === 'shop' ? 'Had the item' : 'Finished', render: (r) => (done(r) ? `${pct(r.completed, done(r))}${r.noShow ? ` · ${r.noShow} no-show` : ''}` : '–') },
    { label: 'Replies', render: (r) => (r.alerts ? `${pct(r.accepted, r.alerts)} yes${r.medianResponseSec != null ? ` · ${secs(r.medianResponseSec)}` : ''}` : '–') },
    { label: 'Reports', render: (r) => (r.reports ? String(r.reports) : '–'), num: true },
  ];
}

function tiles(rows) {
  const n = rows.length;
  const avg = n ? (rows.reduce((a, r) => a + r.score, 0) / n).toFixed(1) : '–';
  const rated = rows.filter((r) => r.stars != null);
  const allStars = rated.reduce((a, r) => a + r.stars * r.ratings, 0), count = rated.reduce((a, r) => a + r.ratings, 0);
  const top = rows[0];
  const t = (label, value, sub) => el('div', { class: 'tile' }, el('span', { class: 'label' }, label), el('div', { class: 'value' }, value), el('div', { class: 'sub' }, sub));
  return el('div', { class: 'tiles lb-tiles' },
    t('Ranked', String(n), `${rows.filter((r) => r.isNew).length} new`),
    t('Average score', String(avg), 'out of 100'),
    t('Average stars', count ? `★ ${(allStars / count).toFixed(1)}` : '–', `${count} rating(s)`),
    t('Top', top ? top.name : '–', top ? `score ${top.score}` : ''),
    t('Reports', String(rows.reduce((a, r) => a + r.reports, 0)), 'confirmed'));
}

async function draw(full = true) {
  const role = tab.value || 'worker';
  const q = new URLSearchParams({ role, ...(category.value && role !== 'broker' ? { category: category.value } : {}) });
  data = await api(`/admin/api/stats?${q}`);
  // Category filter for workers and shops (brokers have none).
  const keep = category.value;
  category.replaceChildren(el('option', { value: '' }, role === 'shop' ? 'All shop types' : 'All kinds of work'),
    ...data.categories.map((c) => el('option', { value: String(c.id) }, c.name)));
  category.value = data.categories.some((c) => String(c.id) === keep) ? keep : '';
  category.hidden = role === 'broker';
  const term = search.value.trim().toLowerCase();
  shown = term ? data.rows.filter((r) => `${r.name} ${r.person} ${r.area ?? ''}`.toLowerCase().includes(term)) : data.rows;
  tilesBox.replaceChildren(tiles(data.rows));
  listBox.replaceChildren(shown.length ? table(columns(), shown, { onClick: open }) : empty(
    term || category.value ? 'Nobody matches' : `No verified ${KINDS.find(([k]) => k === role)[1].toLowerCase()} yet`,
    term || category.value ? 'Try another category or clear the search.' : 'Members appear here once your team verifies them.', 'members'));
  // Live refreshes leave the weights card alone, so typing is not interrupted.
  if (!draft || draft.role !== role) { draft = { role, w: { ...data.weights } }; preview = null; drawWeights(); } else if (full) drawWeights();
}

function open(r) {
  detailPopup({ rows: shown, index: shown.indexOf(r), kind: 'Member', fill: (box, row) => showMember(box, row.id, draw) });
}

function drawWeights() {
  const role = draft.role, L = data.labels;
  const sum = PARTS.reduce((a, p) => a + (Number(draft.w[p]) || 0), 0);
  const changed = PARTS.some((p) => Number(draft.w[p]) !== data.weights[p]);
  const isDefault = PARTS.every((p) => data.weights[p] === data.defaults[p]);
  const row = (p) => {
    const num = el('input', { type: 'number', min: '0', max: '100', step: '1', value: String(draft.w[p]), 'aria-label': L[p].label, class: 'w-num' });
    const range = el('input', { type: 'range', min: '0', max: '100', step: '1', value: String(draft.w[p]), 'aria-label': L[p].label });
    const set = (v) => { draft.w[p] = Math.max(0, Math.min(100, Math.round(Number(v) || 0))); preview = null; drawWeights(); };
    num.addEventListener('change', () => set(num.value));
    range.addEventListener('input', () => { num.value = range.value; });
    range.addEventListener('change', () => set(range.value));
    return el('div', { class: 'w-row' },
      el('div', {}, el('b', {}, L[p].label), el('div', { class: 'muted small' }, L[p].help)), range, num,
      el('span', { class: 'muted small' }, data.weights[p] !== Number(draft.w[p]) ? `was ${data.weights[p]}` : ''));
  };
  weightsBox.replaceChildren(
    el('h2', {}, `How ${KINDS.find(([k]) => k === role)[1].toLowerCase()} are ranked`),
    el('p', { class: 'muted small' }, 'Each part gives up to its weight; together they make the score out of 100, minus confirmed reports. ',
      role === 'broker' ? 'The 3 best-scored brokers within 5 km get each lead.' : 'Each request goes to the 2 best-scored members nearby plus 1 new member.',
      ' New members start at their category average.'),
    ...PARTS.map(row),
    el('div', { class: `w-sum${sum === 100 ? ' ok' : ' bad'}` }, `Total ${sum} of 100`, sum === 100 ? '' : ' · the weights must add up to 100'),
    el('div', { class: 'row', style: 'margin-top:12px;gap:8px;flex-wrap:wrap' },
      el('button', { disabled: sum !== 100 || !changed, onclick: doPreview }, 'Preview'),
      el('button', { class: 'primary', disabled: sum !== 100 || !changed, onclick: save }, 'Save weights'),
      changed ? el('button', { onclick: () => { draft.w = { ...data.weights }; preview = null; drawWeights(); } }, 'Undo changes') : null,
      isDefault && !changed ? null : el('button', { onclick: () => { draft.w = { ...data.defaults }; preview = null; drawWeights(); } }, 'Reset to defaults')),
    ...(preview ? [previewBox()] : []));
}

async function doPreview() {
  const r = await api('/admin/api/stats/preview', { role: draft.role, weights: draft.w, category: category.value || null });
  preview = r.rows;
  drawWeights();
}

function previewBox() {
  if (!preview.length) return el('p', { class: 'muted small' }, 'Nobody to rank yet, so nothing would move.');
  const moved = preview.filter((r) => r.oldRank !== r.rank).length;
  const move = (r) => (r.oldRank === r.rank ? el('span', { class: 'muted' }, '–')
    : el('span', { class: r.rank < r.oldRank ? 'up' : 'down' }, `${r.rank < r.oldRank ? '▲' : '▼'} ${Math.abs(r.oldRank - r.rank)}`));
  return el('div', { class: 'w-preview' },
    el('h3', {}, `Preview: ${moved} of ${preview.length} would change place`),
    table([
      { label: 'New #', m: 'plain', render: rankCell },
      { label: 'Member', m: 'main', render: (r) => r.name },
      { label: 'Was #', render: (r) => String(r.oldRank) },
      { label: 'Move', m: 'end', render: move },
      { label: 'Score', render: (r) => `${r.oldScore} → ${r.score}` },
    ], preview.slice(0, 15)),
    preview.length > 15 ? el('p', { class: 'muted small' }, `Showing the top 15 of ${preview.length}.`) : null);
}

async function save() {
  const kind = KINDS.find(([k]) => k === draft.role)[1].toLowerCase();
  if (!(await ask({ title: `Save the new weights for ${kind}?`, body: `This changes who gets ${draft.role === 'broker' ? 'leads' : 'customers'} first, from the next ${draft.role === 'broker' ? 'lead' : 'request'}. The change is recorded in the legal log.`, ok: 'Save weights' }))) return;
  await api('/admin/api/stats/weights', { role: draft.role, weights: draft.w });
  toast(`Weights saved for ${kind}.`, 'ok');
  draft = null; preview = null;
  await draw();
}

export async function render(el_, tools) {
  root = el_;
  category = el('select', { 'aria-label': 'Category' });
  search = el('input', { type: 'search', placeholder: 'Search by name or area', 'aria-label': 'Search the leaderboard' });
  category.addEventListener('change', () => { preview = null; draw(); });
  search.addEventListener('input', () => { clearTimeout(search.t); search.t = setTimeout(draw, 250); });
  tools.append(search, category);
  tab = tabs(KINDS, () => { category.value = ''; draw(); }, 'worker');
  tilesBox = el('div');
  listBox = el('div', { class: 'scroll' });
  weightsBox = el('div', { class: 'card w-card' });
  root.replaceChildren(tab.el, tilesBox, el('div', { class: 'card' }, el('h2', {}, 'Leaderboard'), listBox), weightsBox);
  await draw();
}
export const onLive = () => root?.isConnected && draw(false);
