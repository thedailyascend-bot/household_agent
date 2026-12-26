import { api, el, fmtTime, ago, table, tag, ask } from '../app.js';

const STATUSES = ['pending', 'failed', 'done', 'cancelled', 'all'];
let root, status = 'pending';

async function draw() {
  const rows = await api(`/admin/api/jobs?status=${status}`);
  root.replaceChildren(
    el('p', { class: 'muted small' }, 'Timers are every scheduled step: 3-minute rounds, 24-hour follow-ups, 60-day expiry, monthly reports. They run on the app clock.'),
    el('div', { class: 'scroll' }, table([
      { label: '#', m: 'plain', key: 'id' },
      { label: 'What', m: 'main', render: (r) => el('div', {}, el('b', {}, r.type), r.key ? el('div', { class: `muted small${r.key === r.type ? ' pc' : ''}` }, r.key) : null) },
      { label: 'Runs at', m: 'plain', render: (r) => el('div', {}, fmtTime(r.run_at), el('div', { class: 'muted small' }, ago(r.run_at))) },
      { label: 'Status', m: 'plain', render: (r) => tag(r.status, r.status) },
      { label: 'Tries', key: 'attempts' },
      { label: 'Error', m: 'block', render: (r) => (r.last_error ? el('span', { class: 'small' }, r.last_error) : '') },
      { label: '', m: 'end', render: (r) => r.status === 'pending' ? el('button', { onclick: () => act(r, 'cancel') }, 'Cancel')
        : r.status === 'failed' ? el('button', { onclick: () => act(r, 'retry') }, 'Retry') : '' },
    ], rows)));
}

async function act(r, what) {
  if (what === 'cancel' && !await ask({ title: `Cancel timer #${r.id}?`, body: `The "${r.type}" job will not run. This cannot be undone.`, ok: 'Cancel timer', cancel: 'Keep it', danger: true })) return;
  await api(`/admin/api/jobs/${r.id}/${what}`, {});
  draw();
}

export async function render(el_, tools) {
  root = el_;
  const sel = el('select', { 'aria-label': 'Show timers' }, STATUSES.map((s) => el('option', { value: s, selected: s === status ? 'selected' : null }, s)));
  sel.addEventListener('change', () => { status = sel.value; draw(); });
  tools.append(el('span', { class: 'muted small' }, 'Show '), sel);
  await draw();
}
export const onLive = () => root?.isConnected && draw();
