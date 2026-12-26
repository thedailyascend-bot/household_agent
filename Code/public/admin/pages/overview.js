// Home, in the style of apple.com product pages: a headline card (greeting left, actions right), then a "bento" of large
// rounded tiles (one black hero tile), mostly black, white and grey, with blue only for "… ›" links.
//   1. headline + status links    3. To do                    5. behind the scenes
//   2. bento of key numbers       4. messages + today's requests
// Every empty state says what it means and what to do next, so a zero never looks broken.
import { api, el, icon, fmtTime, ago } from '../app.js';

let root;
let lastData;

const pct = (a, b) => (b ? Math.round((a / b) * 100) : null);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// Apple system colours (light mode); used only for the small symbol squares and chart marks.
const C = { blue: '#007aff', green: '#34c759', indigo: '#5856d6', orange: '#ff9500', purple: '#af52de', gray: '#8e8e93', red: '#ff3b30', teal: '#30b0c7', pink: '#ff2d55' };

function greeting(now) {
  const h = Number(new Date(now).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }));
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
}
const dateLine = (now) => new Date(now).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'long' });

/** A plain monochrome symbol (apple.com keeps icons quiet; colour is saved for status). */
const sym = (name) => el('span', { class: 'sym' }, icon(name));
const chev = () => el('span', { class: 'chev-r', 'aria-hidden': 'true' }, icon('chev'));

// ---------- 2. widgets ----------
function spark(values, color) {
  if (values.length < 2 || !values.some((v) => v > 0)) return null;
  const w = 84, h = 30, max = Math.max(...values, 1), bw = w / values.length;
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('class', 'spark'); s.setAttribute('viewBox', `0 0 ${w} ${h}`); s.setAttribute('preserveAspectRatio', 'none'); s.setAttribute('aria-hidden', 'true');
  s.innerHTML = values.map((v, i) => { const bh = Math.max(2, (v / max) * (h - 2)); return `<rect class="sbar${i === values.length - 1 ? ' now' : ''}" x="${(i * bw + 1).toFixed(1)}" y="${(h - bh).toFixed(1)}" width="${(bw - 2).toFixed(1)}" height="${bh.toFixed(1)}" rx="1.5" fill="${color}" style="--i:${i}"/>`; }).join('');
  return s;
}
function delta(today, yesterday) {
  if (yesterday == null || !today) return null; // a day that has barely started is not a drop
  if (!yesterday) return el('span', { class: 'delta up', title: 'Yesterday was 0' }, 'new');
  const d = Math.round(((today - yesterday) / yesterday) * 100);
  if (!d) return el('span', { class: 'delta', title: 'Same as yesterday' }, '0%');
  return el('span', { class: `delta ${d > 0 ? 'up' : 'down'}`, title: `Yesterday: ${yesterday}` }, `${d > 0 ? '▲' : '▼'} ${Math.abs(d)}%`);
}
function goalBar(value, goal) {
  return el('div', { class: 'goal', title: `Goal: ${goal}%` },
    el('span', { class: `goal-fill${value != null && value >= goal ? ' met' : ''}`, style: `width:${Math.min(100, value ?? 0)}%` }),
    el('i', { class: 'goal-mark', style: `left:${goal}%` }));
}
const widget = ({ label, value, unit, sub, hint, tone, href, trend, change, extra, more, size = '' }) =>
  el(href ? 'a' : 'div', { class: `widget ${size}${tone ? ` ${tone}` : ''}`, href, title: hint },
    el('div', { class: 'w-label' }, label),
    el('div', { class: 'value' }, value, unit ? el('small', {}, unit) : null),
    el('div', { class: 'w-sub' }, change ?? null, sub),
    extra ?? null,
    trend ?? null,
    more ? el('span', { class: 'more' }, more, ' ›') : null);

// ---------- 3. To do ----------
function attention(o) {
  const overdue = o.reviews.overdue_reports + o.reviews.overdue_appeals;
  const items = [
    overdue && ['bad', overdue, 'Reviews past their deadline', 'Critical reports keep the member paused until you decide.', 'safety', 'alert', C.red],
    o.reviews.open_reports - o.reviews.overdue_reports > 0 && ['warn', o.reviews.open_reports - o.reviews.overdue_reports, 'Reports waiting for a decision', 'Dismiss or uphold, with a reason the member sees.', 'safety', 'safety', C.orange],
    o.reviews.open_appeals - o.reviews.overdue_appeals > 0 && ['warn', o.reviews.open_appeals - o.reviews.overdue_appeals, 'Appeals to answer', 'Members appealed a strike or pause. Answer within 48 hours.', 'safety', 'safety', C.orange],
    o.members.pending && ['warn', o.members.pending, 'New members waiting for an ID check', 'They get no customers until you approve them.', 'verification', 'verification', C.orange],
    o.requests.unanswered && ['info', o.requests.unanswered, 'Requests nobody answered today', 'Shows which trade and area to recruit for.', 'requests', 'requests', C.blue],
    o.jobs.failed && ['bad', o.jobs.failed, 'Timers that failed', 'Retry them, or cancel if no longer needed.', 'timers', 'timers', C.red],
    o.messagesToday.undelivered && ['bad', o.messagesToday.undelivered, 'Messages not delivered today', 'Failed, or the person is outside WhatsApp\'s 24-hour window.', 'chats', 'chats', C.red],
    o.reviews.signals && ['info', o.reviews.signals, 'Silent signals to look at', 'Patterns nobody reported, e.g. repeated no-shows.', 'safety', 'info', C.indigo],
  ].filter(Boolean);
  const urgent = items.filter(([c]) => c === 'bad').length;
  const head = el('div', { class: 'sec-head' }, el('h2', {}, 'To do.'),
    items.length ? el('span', { class: `pill ${urgent ? 'bad' : 'warn'}` }, urgent ? `${urgent} urgent` : plural(items.length, 'item')) : null);
  if (!items.length) {
    return el('section', { class: 'card ap-card' }, head,
      el('div', { class: 'all-clear' }, el('span', { class: 'ac-ico' }, icon('check')),
        el('div', {}, el('b', {}, 'You\'re all caught up.'), el('small', {}, 'No ID checks, reports, appeals or failures waiting. New work shows up here the moment it arrives.'))),
      el('div', { class: 'group-label' }, 'Quick actions'),
      el('ul', { class: 'glist cols' },
        el('li', {}, el('a', { href: '/sim', target: '_blank' }, sym('chats', C.green), el('span', { class: 'gl-t' }, 'Test a request', el('small', {}, 'Play a customer in the simulator')), chev())),
        el('li', {}, el('a', { href: '#members' }, sym('members', C.blue), el('span', { class: 'gl-t' }, 'Members', el('small', {}, 'Scores, safety, photos')), chev())),
        el('li', {}, el('a', { href: '#demand' }, sym('demand', C.indigo), el('span', { class: 'gl-t' }, 'Unmet demand', el('small', {}, 'What to recruit next')), chev())),
        el('li', {}, el('a', { href: '#settings/clock' }, sym('timers', C.gray), el('span', { class: 'gl-t' }, 'Skip time', el('small', {}, 'Run timers for a demo')), chev()))));
  }
  return el('section', { class: 'card ap-card' }, head,
    el('ul', { class: 'glist todo' }, items.map(([cls, n, title, hint, page, ico, color]) =>
      el('li', { class: cls }, el('a', { href: `#${page}` }, sym(ico, color),
        el('span', { class: 'gl-t' }, title, el('small', {}, hint)),
        el('span', { class: `gl-n ${cls}` }, n), chev())))));
}

// ---------- 3b. team alerts: errors, failed sends, nobody free in an area ----------
const KIND = { error: ['bad', 'alert', 'Error'], send_failed: ['bad', 'chats', 'Sending'], no_supply: ['warn', 'demand', 'Recruit'], backup_failed: ['bad', 'timers', 'Backup'] };
async function seen(id) {
  try { await api('/admin/api/ops/alerts/seen', { id }); } catch { /* shown by api() */ }
  draw();
}
function teamAlerts(list) {
  return el('section', { class: 'card ap-card' },
    el('div', { class: 'sec-head' }, el('h2', {}, 'Team alerts.'), el('span', { class: 'pill bad' }, plural(list.length, 'alert')),
      el('span', { class: 'spacer' }), el('button', { class: 'small', onclick: () => seen('all') }, 'Mark all seen')),
    el('ul', { class: 'glist todo' }, list.map((a) => {
      const [cls, ico, tag] = KIND[a.kind] ?? ['info', 'info', a.kind];
      return el('li', { class: cls }, el('div', {}, sym(ico),
        el('span', { class: 'gl-t' }, `${tag}: ${a.title}`, el('small', {}, `${a.detail ?? ''}${a.count > 1 ? ` · ${a.count} times` : ''} · last ${ago(a.last_at)}`)),
        el('button', { class: 'small', onclick: () => seen(a.id) }, 'Seen')));
    })));
}
function backupRow(b) {
  if (!b || !b.applies) return statusRow('off', 'timers', C.gray, 'Backups', 'Kept by the database provider', '—');
  const last = b.last;
  const old = !last || Date.now() - new Date(last.at).getTime() > 2 * 86400_000;
  const li = statusRow(old ? 'warn' : '', 'timers', C.teal, 'Backups', last ? `Last ${ago(last.at)} · ${b.files.length} kept · daily 2:30 am` : 'None yet · daily at 2:30 am', last ? `${Math.round(last.bytes / 1024)} KB` : 'None');
  li.firstChild.append(el('button', { class: 'small', style: 'margin-left:8px', onclick: async (e) => {
    e.preventDefault(); e.target.disabled = true; e.target.textContent = 'Backing up…';
    try { await api('/admin/api/ops/backup', {}); } catch { /* shown by api() */ }
    draw();
  } }, 'Back up now'));
  return li;
}

// ---------- 5. messages + requests ----------
function funnel(o) {
  const r = o.requests;
  if (!r.today) {
    return el('div', { class: 'empty-inline' }, sym('requests', C.blue),
      el('div', {}, el('b', {}, 'No requests yet today'), el('small', {}, 'When a customer asks for a plumber, electrician or an item, it shows here: who answered, how fast, and what nobody could serve.'),
        el('a', { class: 'btn small', href: '/sim', target: '_blank', style: 'margin-top:10px' }, 'Try one in the simulator ↗')));
  }
  const rows = [
    ['Received', r.today, C.blue, 'requests'],
    ['Answered within 5 min', r.answered5, C.green, 'switchon'],
    ['Still looking', r.open, C.orange, 'requests'],
    ['Nobody answered', r.unanswered, C.red, 'requests'],
  ];
  return el('ul', { class: 'funnel' }, rows.map(([k, v, c, href]) =>
    el('li', {}, el('a', { href: `#${href}` }, el('span', { class: 'fk' }, el('i', { style: `background:${c}` }), k), el('span', { class: 'fv' }, v, k === 'Received' ? null : el('small', {}, `${pct(v, r.today)}%`))),
      el('div', { class: 'fbar' }, el('span', { style: `width:${Math.max(v ? 3 : 0, pct(v, r.today))}%;background:${c}` })))));
}

/** Daily bars (received and sent side by side), like Apple Health. Today is the solid pair; hover reads out a day. */
function barChart(wrap, days) {
  const W = Math.max(280, wrap.clientWidth), H = 210, L = 4, R = 34, T = 12, B = 26;
  const max = Math.max(4, ...days.flatMap((d) => [d.inbound, d.outbound]));
  const mag = Math.pow(10, Math.floor(Math.log10(max)));
  const st = Math.max(1, max / mag > 5 ? mag : mag / 2);
  const top = Math.ceil(max / st) * st;
  const n = days.length, slot = (W - L - R) / n, bw = Math.max(3, Math.min(10, slot / 3.2));
  const y = (v) => T + (1 - v / top) * (H - T - B);
  const ticks = []; for (let v = 0; v <= top + 1e-9; v += st) ticks.push(v);
  const label = (d, opts) => new Date(d.day + 'T00:00:00').toLocaleDateString('en-IN', opts);
  const every = W < 560 ? 3 : 2;
  const bar = (x, v, cls, i) => { const h = Math.max(v ? 3 : 0, y(0) - y(v)); return `<rect class="${cls}" x="${x.toFixed(1)}" y="${(y(0) - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="${(bw / 2).toFixed(1)}" style="--i:${i}"/>`; };
  wrap.innerHTML = `<svg class="chart bars-chart" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Messages received and sent per day, last ${n} days">
    <g class="grid">${ticks.map((v) => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text x="${W - R + 8}" y="${y(v) + 4}">${v}</text>`).join('')}</g>
    <rect class="hover-col" x="0" y="${T - 6}" width="${slot.toFixed(1)}" height="${(H - T - B + 6).toFixed(1)}" rx="8" visibility="hidden"/>
    ${days.map((d, i) => { const cx = L + slot * i + slot / 2, today = i === n - 1 ? ' today' : ''; return bar(cx - bw - 1, d.inbound, `b-in${today}`, i) + bar(cx + 1, d.outbound, `b-out${today}`, i); }).join('')}
    <g class="x">${days.map((d, i) => ((n - 1 - i) % every === 0 ? `<text x="${(L + slot * i + slot / 2).toFixed(1)}" y="${H - 6}" text-anchor="middle"${i === n - 1 ? ' class="today"' : ''}>${i === n - 1 ? 'Today' : label(d, { day: 'numeric', month: 'short' })}</text>` : '')).join('')}</g>
  </svg>`;
  const tip = el('div', { class: 'chart-tip', hidden: true });
  wrap.append(tip);
  const s = wrap.querySelector('svg'), col = s.querySelector('.hover-col');
  s.addEventListener('mousemove', (e) => {
    const bx = s.getBoundingClientRect();
    const i = Math.max(0, Math.min(n - 1, Math.floor((e.clientX - bx.left - L) / slot)));
    const d = days[i];
    col.setAttribute('x', (L + slot * i).toFixed(1)); col.setAttribute('visibility', 'visible');
    tip.replaceChildren(el('b', {}, label(d, { weekday: 'short', day: 'numeric', month: 'short' })),
      el('div', {}, el('i', { class: 'lg in' }), `${d.inbound} received`), el('div', {}, el('i', { class: 'lg out' }), `${d.outbound} sent`));
    tip.hidden = false;
    tip.style.left = `${Math.min(W - tip.offsetWidth - 4, Math.max(0, L + slot * i + slot + 6))}px`; tip.style.top = '4px';
  });
  s.addEventListener('mouseleave', () => { tip.hidden = true; col.setAttribute('visibility', 'hidden'); });
}

// ---------- 6. health ----------
const statusRow = (tone, ico, color, k, sub, v, href) => el('li', { class: tone || null },
  el(href ? 'a' : 'div', { href }, sym(ico, color), el('span', { class: 'gl-t' }, k, sub ? el('small', {}, sub) : null),
    el('span', { class: `gl-v ${tone}` }, tone && tone !== 'off' ? el('i', { class: `st-dot ${tone}` }) : null, v), href ? chev() : null));

async function draw() {
  const [o, s, ops] = await Promise.all([api('/admin/api/overview'), api('/admin/api/settings'), api('/admin/api/ops').catch(() => null)]);
  lastData = o;
  const days = o.days;
  const totals = days.map((d) => d.inbound + d.outbound);
  const todayMsgs = o.messagesToday.inbound + o.messagesToday.outbound;
  const answeredPct = pct(o.requests.answered5, o.requests.today);
  const who = String(s.me).replace(/^admin:/, '');
  const wa = s.integrations.whatsapp === 'connected';
  const sum = totals.reduce((a, b) => a + b, 0);
  const inSum = days.reduce((a, d) => a + d.inbound, 0);
  const busiest = days.reduce((b, d) => (d.inbound + d.outbound > b.inbound + b.outbound ? d : b), days[0]);
  const waiting = o.members.pending + o.reviews.open_reports + o.reviews.open_appeals + o.jobs.failed;
  const healthy = !(o.jobs.failed || o.messagesToday.undelivered);

  const chartWrap = el('div', { class: 'chart-wrap' });
  root.replaceChildren(
    // 1. date + large title
    el('header', { class: 'hello ap' },
      el('div', { class: 'hello-t' },
        el('div', { class: 'eyebrow' }, dateLine(o.now)),
        el('h2', {}, `${greeting(o.now)}, ${who}.`),
        el('p', {}, waiting ? el('span', {}, el('b', { class: 'needs' }, `${plural(waiting, 'thing')} ${waiting === 1 ? 'needs' : 'need'} you`), ` in ${s.launchArea} today.`) : `Everything is running smoothly in ${s.launchArea}.`)),
      // right side: what to do now, then the app's status
      el('div', { class: 'hello-side' },
        el('div', { class: 'hero-links' },
          el('a', { class: 'more', href: '#requests' }, 'See all requests ›'),
          waiting ? el('a', { class: 'pill-btn', href: o.members.pending ? '#verification' : '#safety' }, 'Review now') : el('a', { class: 'pill-btn', href: '/sim', target: '_blank' }, 'Test a request')),
        el('div', { class: 'chips' },
        el('span', { class: 'chip', title: 'App time' }, icon('calendar'), fmtTime(o.now)),
        el('a', { class: 'chip', href: '#settings/whatsapp', title: 'Where customers reach the agent' }, el('span', { class: `sym ${wa ? 'ok' : 'warn'}`, 'aria-hidden': 'true' }, icon(wa ? 'walive' : 'sim')), wa ? 'WhatsApp live' : 'Simulator only'),
        el('a', { class: 'chip', href: '#billing', title: 'Member billing' }, el('span', { class: `sym ${s.billingEnabled ? 'bill' : 'off'}`, 'aria-hidden': 'true' }, icon(s.billingEnabled ? 'rupee' : 'gift')), s.billingEnabled ? 'Billing on' : 'Free period')))),

    // 2. widgets
    el('div', { class: 'widgets bento' },
      widget({ size: 'hero dark', label: 'Messages today', value: todayMsgs, href: '#chats', hint: 'All messages today, both ways. Change is against yesterday.', more: 'Open chats',
        sub: todayMsgs ? `${o.messagesToday.inbound} received · ${o.messagesToday.outbound} sent` : 'Quiet so far. The bars show the last 14 days.', change: delta(todayMsgs, totals.length > 1 ? totals.at(-2) : null), trend: spark(totals, '#2997ff') }),
      widget({ label: 'Requests today', value: o.requests.today, href: '#requests', hint: 'Customer requests since midnight (India time).', more: 'View requests',
        sub: o.requests.today ? `${o.requests.open} looking · ${o.requests.unanswered} unanswered` : 'None yet today' }),
      widget({ more: 'How billing switches on', label: 'Answered in 5 minutes', value: answeredPct == null ? '–' : answeredPct, unit: answeredPct == null ? null : '%', href: '#switchon', tone: answeredPct != null && answeredPct < 60 ? 'warn' : '',
        hint: 'Share of today\'s requests where a member said "Available" within 5 minutes. Members are only charged once this stays above 60%.',
        sub: answeredPct == null ? 'Goal 60% · after the first request' : answeredPct >= 60 ? 'Above the 60% goal' : 'Below the 60% goal', extra: goalBar(answeredPct, 60) }),
      widget({ size: 'small', label: 'Active chats', value: o.activeChats24h, href: '#chats', hint: `People who wrote in the last 24 hours. ${o.contacts.real} real phones, ${o.contacts.sim} simulated.`, sub: `Wrote in the last 24 h · ${plural(o.contacts.total, 'person', 'people')} in total` }),
      widget({ size: 'small', label: 'Verified members', value: o.members.verified, href: '#members', hint: 'Workers, shops, brokers and owners who passed the ID check.',
        sub: o.members.pending || o.members.suspended ? `${o.members.pending} waiting · ${o.members.suspended} paused` : 'Nobody waiting or paused', tone: o.members.pending ? 'attn' : '' })),

    // 3 + 4
    el('div', { class: 'ap-row one' }, attention(o)),
    ops?.alerts?.length ? el('div', { class: 'ap-row one' }, teamAlerts(ops.alerts)) : '', // '' and not null: replaceChildren would write the word "null"

    // 5
    el('div', { class: 'ap-row wide-left' },
      el('section', { class: 'card ap-card' },
        el('div', { class: 'chart-head' },
          el('div', {}, el('h2', { class: 'chart-title' }, 'Messages.'), el('div', { class: 'eyebrow' }, 'Last 14 days'),
            el('div', { class: 'big' }, sum, el('small', {}, ' total')),
            el('div', { class: 'small muted' }, sum ? `${inSum} received · ${sum - inSum} sent · busiest ${new Date(busiest.day + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}` : 'No messages in this period yet')),
          el('span', { class: 'spacer' }),
          el('span', { class: 'legend' }, el('span', {}, el('i', { class: 'lg in' }), 'Received'), el('span', {}, el('i', { class: 'lg out' }), 'Sent'))),
        chartWrap),
      el('section', { class: 'card ap-card' },
        el('div', { class: 'sec-head' }, el('h2', {}, 'Today\'s requests.'), el('a', { class: 'more', href: '#requests' }, 'View all ›')),
        funnel(o),
        el('ul', { class: 'mini-stats' },
          el('li', {}, el('a', { href: '#chats' }, el('b', {}, o.contacts.new_today), 'new people')),
          el('li', {}, el('a', { href: '#verification' }, el('b', {}, o.members.pending), 'ID checks')),
          el('li', {}, el('a', { href: '#audit' }, el('b', {}, o.auditToday), 'logged actions'))))),

    // 6
    el('div', { class: 'ap-row one' },
      el('section', { class: 'card ap-card' },
        el('div', { class: 'sec-head' }, el('h2', {}, 'Behind the scenes.'), el('span', { class: `pill ${healthy ? 'ok' : 'bad'}` }, healthy ? 'Healthy' : 'Needs a look')),
        el('ul', { class: 'glist cols' },
          statusRow(o.jobs.failed ? 'bad' : '', 'timers', C.gray, 'Timers', o.jobs.next_run ? `Next one ${ago(o.jobs.next_run)}` : 'Nothing scheduled', o.jobs.failed ? `${o.jobs.failed} failed` : `${o.jobs.pending} waiting`, '#timers'),
          statusRow(o.messagesToday.undelivered ? 'warn' : '', 'chats', C.green, 'Message delivery', 'Today', o.messagesToday.undelivered ? `${o.messagesToday.undelivered} not delivered` : 'All delivered', '#chats'),
          statusRow('', 'audit', C.indigo, 'Legal log', 'Every action on personal data is recorded', `${o.auditToday} today`, '#audit'),
          backupRow(ops?.backup),
          statusRow('', 'calendar', C.orange, 'App clock', s.clock.offsetMs ? 'Moved forward for a demo' : 'Real time', fmtTime(o.now), '#settings/clock')))),
  );
  barChart(chartWrap, days);
}

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { const w = root?.isConnected && root.querySelector('.chart-wrap'); if (w && lastData) barChart(w, lastData.days); }, 150);
});

export async function render(el_, tools) {
  root = el_;
  tools.append(el('a', { class: 'btn', href: '/sim', target: '_blank' }, 'Open simulator ↗'), el('button', { onclick: draw }, icon('refresh'), 'Refresh'));
  await draw();
}
export const onLive = () => root?.isConnected && draw();
