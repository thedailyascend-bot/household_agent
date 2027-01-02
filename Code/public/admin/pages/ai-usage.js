// Settings → AI usage and limits: what the AI (Haiku) cost today and this month, the limits, every recent
// call, and a box to try the chat guide. Data from /admin/api/ai/usage.
import { api, el, fmtTime, table, tag, toast, ask } from '../app.js';

// Costs are kept in US$ (what the API bills) and shown in rupees. d = decimals the US$ figure needed; a rupee
// is about 1/88 of a dollar, so two fewer are enough (never below 2).
let RATE = 88;
const usd = (n, d = 5) => `₹${(Number(n || 0) * RATE).toLocaleString('en-IN', { minimumFractionDigits: Math.max(2, d - 2), maximumFractionDigits: Math.max(2, d - 2) })}`;
const PURPOSE = { first: 'First words, before the notice', decide: 'Decided what to do', read: 'Read before a fixed answer', verify: 'Checked photos of someone joining', reader: 'Read a request', guide: 'Answered a question', answer: 'Other reply', test: 'Test from Settings', assistant: 'Ask AI on the dashboard' };

// A round meter: the share of a limit used, green under 70%, amber under 90%, red from 90%.
const SVG = 'http://www.w3.org/2000/svg';
function ring(share, colourByUse = true) {
  const v = Math.max(0, Math.min(1, Number.isFinite(share) ? share : 0));
  const r = 34, c = 2 * Math.PI * r;
  const colour = !colourByUse ? 'var(--brand)' : v >= 0.9 ? 'var(--bad-solid)' : v >= 0.7 ? '#d97706' : 'var(--brand)';
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 80 80'); svg.setAttribute('width', '96'); svg.setAttribute('height', '96'); svg.setAttribute('aria-hidden', 'true');
  const circle = (stroke, dash) => {
    const k = document.createElementNS(SVG, 'circle');
    for (const [a, b] of Object.entries({ cx: 40, cy: 40, r, fill: 'none', stroke, 'stroke-width': 8, 'stroke-linecap': 'round', transform: 'rotate(-90 40 40)' })) k.setAttribute(a, String(b));
    if (dash != null) k.setAttribute('stroke-dasharray', `${dash} ${c}`);
    return k;
  };
  svg.append(circle('var(--line-2)'), ...(v > 0 ? [circle(colour, Math.max(v * c, 2))] : []));
  const t = document.createElementNS(SVG, 'text');
  for (const [a, b] of Object.entries({ x: 40, y: 45, 'text-anchor': 'middle', 'font-size': 15, 'font-weight': 650, fill: 'var(--ink)' })) t.setAttribute(a, String(b));
  t.textContent = `${Math.round(v * 100)}%`;
  svg.append(t);
  return svg;
}
const meter = (label, share, line1, line2, colourByUse = true) => el('div', { class: 'meter', role: 'img', 'aria-label': `${label}: ${Math.round(Math.min(1, share || 0) * 100)}%` },
  ring(share, colourByUse), el('div', { class: 'meter-label' }, label), el('div', { class: 'meter-sub' }, line1), el('div', { class: 'meter-sub' }, line2));

export function aiUsageSection() {
  const box = el('div', {}, el('div', { class: 'card muted' }, 'Loading AI usage…'));
  draw(box);
  return box;
}

async function draw(box) {
  let d;
  try { d = await api('/admin/api/ai/usage'); RATE = d.usdToInr || 88; } catch (e) { box.replaceChildren(el('div', { class: 'card' }, `Could not load AI usage: ${e.message}`)); return; }
  const t = (label, value, sub) => el('div', { class: 'tile' }, el('span', { class: 'label' }, label), el('div', { class: 'value' }, value), el('div', { class: 'sub' }, sub));
  const L = d.limits;
  const pct = (a, b) => (b ? `${Math.min(100, Math.round((a / b) * 100))}% of ${usd(b, 2)}` : 'no budget');

  const tiles = el('div', { class: 'tiles' },
    t('Status', !d.keySet ? tag('No key', 'pending') : tag('On', 'real'), d.model),
    t('Today', usd(d.today.cost, 4), `${d.today.calls} calls · ${pct(d.today.cost, L.dailyUsd)}`),
    t('This month', usd(d.month.cost, 4), `${d.month.calls} calls · ${pct(d.month.cost, L.monthlyUsd)}`),
    t('Average per call', usd(d.month.avg, 6), `this month · cap ${usd(L.perCallUsd, 5)}`),
    t('Saved answers reused', String(d.month.reused ?? 0), 'this month · free, no AI call'),
    t('Skipped by limits', String(d.month.blocked), 'this month'),
    t('Errors', String(d.month.errors), 'this month'));

  // round meters: how much of each limit is used
  const share = (a, b) => (b ? a / b : 0);
  const meters = el('div', { class: 'card' }, el('h3', { style: 'margin-top:0' }, 'At a glance'),
    el('div', { class: 'meters' },
      meter('Today', share(d.today.cost, L.dailyUsd), `${usd(d.today.cost, 4)} of ${usd(L.dailyUsd, 2)}`, `${d.today.calls} ${d.today.calls === 1 ? 'call' : 'calls'} today`),
      meter('This month', share(d.month.cost, L.monthlyUsd), `${usd(d.month.cost, 4)} of ${usd(L.monthlyUsd, 2)}`, `${d.month.calls} ${d.month.calls === 1 ? 'call' : 'calls'} this month`),
      meter('Average call', share(d.month.avg, L.perCallUsd), `${usd(d.month.avg, 6)} of ${usd(L.perCallUsd, 5)}`, 'the most one call may cost'),
      meter('Answered free', share(d.month.reused ?? 0, d.month.calls + (d.month.reused ?? 0)), `${d.month.reused ?? 0} saved ${(d.month.reused ?? 0) === 1 ? 'answer' : 'answers'} reused`, 'this month, no AI cost', false)));

  // limits form
  // the money limits are typed in rupees and saved in US$
  const MONEY = ['perCallUsd', 'dailyUsd', 'monthlyUsd'];
  const shown = (key, v) => (MONEY.includes(key) ? String(Math.round(v * RATE * 10000) / 10000) : String(v));
  const kept = (key) => (MONEY.includes(key) ? Number(f[key].value) / RATE : Number(f[key].value));
  const num = (key, step, min, max) => el('input', { id: `ai-${key}`, type: 'number', step, min, max, value: shown(key, L[key]) });
  const f = {
    perCallUsd: num('perCallUsd', '0.001', '0.001', '1'), dailyUsd: num('dailyUsd', '1', '0', '10000'),
    monthlyUsd: num('monthlyUsd', '10', '0', '100000'), perPersonDaily: num('perPersonDaily', '1', '1', '1000'),
  };
  const row = (key, label, help) => el('div', { class: 'f' }, el('label', { class: 'f-label', for: `ai-${key}` }, label), f[key], el('div', { class: 'f-help' }, help));
  const est = el('p', { class: 'f-help', style: 'margin:12px 0 0' });
  const p = d.prices;
  const explain = () => {
    const cap = kept('perCallUsd') || 0;
    // the guide's fixed instructions are about 1,500 tokens: cached (asked again within 5 minutes) they cost
    // 0.1x, otherwise they are written to the cache at 1.25x. The cap must cover the uncached case.
    const cold = (1500 * p.in * 1.25) / 1e6, warm = (1500 * p.in * 0.1) / 1e6;
    const words = Math.max(0, Math.floor((((cap - cold) * 1e6) / p.out) * 0.75));
    est.textContent = (cap <= cold
      ? `At ${usd(cap)} per call most questions will be skipped: the instructions alone cost about ${usd(cold)} when not cached. `
      : `At ${usd(cap)} per call a reply can be about ${Math.min(words, 160)} words. `)
      + `The fixed instructions cost about ${usd(warm, 6)} when cached (another question within 5 minutes) and ${usd(cold)} when not; the reply adds about ${usd(p.out / 1e6 * 100, 5)} per 75 words. Prices for ${d.model}: ${usd(p.in, 2)} / ${usd(p.out, 2)} per million input / output tokens. Rupee figures use ₹${RATE} per US$ (the API bills in US$; ${d.rateDate ? `European Central Bank rate of ${d.rateDate}, checked on the 1st of each month` : 'from USD_TO_INR until the live rate is fetched'}).`;
  };
  Object.values(f).forEach((i) => i.addEventListener('input', explain));
  explain();
  const save = el('button', { class: 'primary', onclick: async () => {
    const limits = { perCallUsd: kept('perCallUsd'), dailyUsd: kept('dailyUsd'), monthlyUsd: kept('monthlyUsd'), perPersonDaily: kept('perPersonDaily') };
    const body = `${usd(limits.perCallUsd)} per call · ${usd(limits.dailyUsd, 2)} a day · ${usd(limits.monthlyUsd, 2)} a month · ${limits.perPersonDaily} calls per person a day. The change is logged.`;
    if (!(await ask({ title: 'Save AI limits?', body, ok: 'Save' }))) return;
    try { await api('/admin/api/ai/limits', { limits }); toast('AI limits saved', 'ok'); draw(box); } catch (e) { toast(e.message, 'bad'); }
  } }, 'Save limits');
  const rateBtn = el('button', { title: 'Fetch today\'s US$ to ₹ rate (European Central Bank)', onclick: async () => {
    try { const r = await api('/admin/api/ops/rate', {}); toast(`Rate updated: ₹${r.rate.rate} per US$`, 'ok'); draw(box); } catch { /* shown by api() */ }
  } }, 'Update ₹ rate');
  const reset = el('button', { onclick: () => { for (const k of Object.keys(f)) f[k].value = shown(k, d.defaults[k]); explain(); } }, 'Defaults');
  const limitsCard = el('div', { class: 'card' },
    el('h3', { style: 'margin-top:0' }, 'Limits'),
    el('p', { class: 'f-help', style: 'margin:0 0 12px' }, 'The AI reads every chat. It pauses only when one of these limits is reached.'),
    el('div', { class: 'form-grid' },
      row('perCallUsd', 'Most one call may cost (₹)', 'The reply is cut shorter to stay under this. Too low and calls are skipped.'),
      row('dailyUsd', 'Daily limit (₹)', 'India time. When reached, the AI waits until tomorrow; the chat keeps working without it.'),
      row('monthlyUsd', 'Monthly limit (₹)', 'Calendar month, India time.'),
      row('perPersonDaily', 'AI calls per person per day', 'Stops one person using up the budget. Set it high: past it, the AI no longer reads that person until tomorrow.')),
    est,
    el('div', { class: 'row', style: 'margin-top:12px' }, save, reset, rateBtn));

  // try box
  const q = el('input', { type: 'text', placeholder: 'e.g. Is it free? / epdi worker ah join panradhu?', maxlength: '500', style: 'flex:1;min-width:0' });
  const out = el('div', { class: 'f-help', style: 'margin-top:10px;white-space:pre-wrap' });
  const go = el('button', { onclick: async () => {
    if (!q.value.trim()) return;
    out.textContent = 'Asking…';
    try {
      const r = await api('/admin/api/ai/try', { text: q.value.trim() });
      const c = r.call;
      const cache = c?.cacheRead ? ` + ${c.cacheRead} cached` : c?.cacheWrite ? ` + ${c.cacheWrite} written to cache` : '';
      const cost = c ? `\n(${c.status}${c.note ? `: ${c.note}` : ''} · ${c.inTok}${cache} in / ${c.outTok} out tokens · ${usd(c.cost, 6)}${c.ms ? ` · ${c.ms} ms` : ''})` : '\n(no call made)';
      out.textContent = (r.reply ?? (c?.status === 'ok' ? 'The guide treated this as not a question: in the chat it goes to the normal steps.' : 'No answer.')) + cost;
      draw(box);
    } catch (e) { out.textContent = e.message; }
  } }, 'Ask the guide');
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') go.click(); });
  const tryCard = el('div', { class: 'card' }, el('h3', { style: 'margin-top:0' }, 'Try the chat guide'),
    el('p', { class: 'f-help', style: 'margin-top:0' }, 'Ask what a chat user might ask. This is a real call and is counted below.'),
    el('div', { class: 'row' }, q, go), out);

  // history
  const money = { label: 'Cost', num: true, render: (r) => usd(r.cost, 5) };
  const days = d.byDay.length
    ? table([{ label: 'Day', key: 'day' }, { label: 'Calls', key: 'calls', num: true }, { label: 'Reused', key: 'reused', num: true }, { label: 'Skipped', key: 'blocked', num: true }, money], d.byDay)
    : el('p', { class: 'muted' }, 'No AI calls in the last 14 days.');
  const purposes = d.byPurpose.length
    ? table([{ label: 'What for', render: (r) => PURPOSE[r.purpose] ?? r.purpose }, { label: 'Calls', key: 'calls', num: true }, { label: 'Reused', key: 'reused', num: true }, { label: 'Skipped', key: 'blocked', num: true }, money], d.byPurpose)
    : el('p', { class: 'muted' }, 'Nothing this month yet.');
  const recent = d.recent.length
    ? table([
      { label: 'When', m: 'plain', render: (r) => fmtTime(r.at) },
      { label: 'What for', m: 'main', render: (r) => PURPOSE[r.purpose] ?? r.purpose },
      { label: 'Who', m: 'plain', render: (r) => r.contactRef ?? '–' },
      { label: 'Tokens in / out', m: 'plain', render: (r) => (r.status === 'blocked' || r.status === 'reused' ? '–' : `${r.inTok}${r.cacheRead ? ` + ${r.cacheRead} cached` : r.cacheWrite ? ` + ${r.cacheWrite} to cache` : ''} / ${r.outTok}`) },
      { label: 'Cost', num: true, render: (r) => usd(r.cost, 6) },
      { label: 'Result', m: 'end', render: (r) => el('span', {}, tag(r.status, r.status === 'ok' || r.status === 'reused' ? 'real' : r.status === 'blocked' ? 'pending' : 'failed'), r.note ? el('span', { class: 'muted small' }, ` ${r.note}`) : null) },
    ], d.recent)
    : el('p', { class: 'muted' }, 'No AI calls yet.');

  const card = (title, ...kids) => el('div', { class: 'card' }, el('h3', { style: 'margin-top:0' }, title), ...kids);
  // speech (Azure, free plan): counted in minutes heard and letters spoken, with a monthly free amount
  const V = d.voice, mins = (s) => `${Math.round((s || 0) / 6) / 10} min`, count = (n) => Math.round(n || 0).toLocaleString('en-IN');
  const voiceTiles = V ? el('div', { class: 'tiles' },
    t('Status', V.keySet ? tag('On', 'real') : tag('No key', 'pending'), V.keySet ? 'Azure Speech, free plan' : 'people are asked to type'),
    t('Listened this month', mins(V.month.seconds), `${V.month.heard} times · free up to ${count(V.limit.seconds / 60)} min`),
    t('Spoken this month', `${count(V.month.letters)} letters`, `${V.month.spoken} voice replies · free up to ${count(V.limit.letters)}`),
    t('Errors and skipped', String(V.month.errors + V.month.blocked), 'this month')) : null;
  box.replaceChildren(...[meters, tiles, limitsCard, tryCard,
    d.voice ? card('Voice notes', voiceTiles) : null,
    card('This month by use', purposes),
    card('Last 14 days', days),
    card('Recent calls', el('p', { class: 'f-help', style: 'margin-top:0' }, 'The last 60. Message text is never stored: only who, what for, tokens and cost.'), recent)].filter(Boolean));
}
