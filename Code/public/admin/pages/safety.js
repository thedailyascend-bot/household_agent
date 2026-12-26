// Safety & appeals: everything only a person may decide (PDF p4-5). Critical reports: 24 hours.
// Appeals: 48 hours, with a reason the member will see. Silent signals: things nobody reported.
// Laid out like Home: a one-line summary and four numbers, then each decision as its own card that
// says in plain words what happened, what each button does, and how long is left.
import { api, el, icon, fmtTime, ago, ask, avatar, detailPopup, scrollPanelTo, toast } from '../app.js';

export const REASON = { late: 'Came late', rude: 'Rude', untidy: 'Untidy work', overcharged: 'Overcharged', unfinished: 'Did not finish',
  theft: 'Theft', harassment: 'Harassment or threat', fraud: 'Fraud', advance_payment: 'Demanded advance money', other: 'Something else', no_show: 'Nobody came' };
export const LEVEL = { minor: ['Minor', 'lv-minor'], major: ['Major · strike', 'lv-major'], critical: ['Critical', 'lv-critical'] };
const SIGNAL = {
  no_show: ['Customer said nobody came', 'A member was matched but did not turn up.'],
  false_available: ['Shop said "Available" but did not have it', 'The customer went and the item was not in stock.'],
  re_search: ['Searched again soon after a match', 'The customer asked again within an hour, so the match may not have worked.'],
  two_identities: ['Possible duplicate identity', 'One number under two names, or one name under two numbers.'],
  single_reporter_strikes: ['3 strikes from one customer', 'All the strikes came from the same person. A human should check.'],
  reporter_many_members: ['One customer reported many members', '3 or more different members in 30 days.'],
};
const ROLE = { worker: 'Worker', shop: 'Shop', broker: 'Broker', owner: 'Owner' };

let root;

/** Every decision is confirmed in a popup first, then the page redraws. */
async function act(url, body, confirm) {
  if (confirm && !await ask(confirm)) return;
  await api(url, body);
  draw();
}
async function openMember(id) {
  const { showMember } = await import('./member-detail.js');
  detailPopup({ rows: [{ id }], kind: 'Member', fill: (box) => showMember(box, id) });
}
const who = (name, id, sub) => el('button', { class: 'who-btn', type: 'button', onclick: () => openMember(id), title: 'Open member' },
  avatar(name, 36), el('span', {}, el('b', {}, name), sub ? el('small', {}, sub) : null));

/** Time left as words plus a bar that drains as the deadline gets close. */
function deadline(created, dueAt, overdue, hours) {
  const left = Math.max(0, (new Date(dueAt) - window.appNow) / 3600000);
  const pct = Math.max(0, Math.min(100, (left / hours) * 100));
  return el('div', { class: `due${overdue ? ' over' : left < hours / 4 ? ' soon' : ''}` },
    el('span', {}, icon('timers'), overdue ? `Overdue ${ago(dueAt)}` : `${left < 1 ? `${Math.round(left * 60)} min` : `${Math.round(left)} h`} left to decide`),
    el('i', {}, el('b', { style: `width:${overdue ? 100 : pct}%` })));
}

function reportCard(r) {
  const note = el('textarea', { rows: 2, placeholder: 'Your reason, in plain words. The member will see it.' });
  return el('article', { class: `dcard ${r.level}`, 'data-report': r.id },
    el('div', { class: 'dc-top' },
      who(r.member, r.member_id, `${ROLE[r.role] ?? ''}${r.member_status === 'suspended' ? ' · paused until you decide' : ''}`),
      el('span', { class: `lv ${LEVEL[r.level][1]}` }, LEVEL[r.level][0])),
    el('h3', {}, REASON[r.reason] ?? r.reason),
    el('p', { class: 'dc-why' }, r.level === 'critical'
      ? 'A customer reported this after a job. Because it is serious, the member was paused straight away. Nothing more happens until you decide.'
      : 'A customer reported this after a job. It needs a person to decide.'),
    el('dl', { class: 'dc-facts' },
      el('div', {}, el('dt', {}, 'Reported'), el('dd', {}, fmtTime(r.created_at))),
      el('div', {}, el('dt', {}, r.lead_ref ? 'Broker lead' : 'Job'), el('dd', {}, el('code', {}, r.request_ref ?? r.lead_ref ?? '–'))),
      el('div', {}, el('dt', {}, 'Report'), el('dd', {}, el('code', {}, r.ref)))),
    r.review_due_at ? deadline(r.created_at, r.review_due_at, r.overdue, 24) : null,
    el('div', { class: 'dc-choices' },
      el('div', { class: 'choice-x' }, el('b', {}, 'Uphold'), el('small', {}, r.level === 'critical' ? 'The report counts. The member stays paused.' : 'The report counts: a strike and lost points.')),
      el('div', { class: 'choice-x' }, el('b', {}, 'Dismiss'), el('small', {}, 'It does not count. The pause is lifted at once.'))),
    note,
    el('div', { class: 'dc-actions' },
      el('button', { onclick: () => act(`/admin/api/safety/reports/${r.id}/dismiss`, { note: note.value }, { title: `Dismiss the report about ${r.member}?`, body: 'It will not count, and the pause it caused is lifted. The member is told on WhatsApp.', ok: 'Dismiss report' }) }, 'Dismiss'),
      el('button', { class: 'primary', onclick: () => act(`/admin/api/safety/reports/${r.id}/uphold`, { note: note.value }, { title: `Uphold the report about ${r.member}?`, body: r.level === 'critical' ? 'The report counts and the member stays paused.' : 'The report counts against the member (a strike and lost points).', ok: 'Uphold', danger: true }) }, 'Uphold')));
}

function appealCard(a) {
  const reason = el('textarea', { rows: 2, placeholder: 'Your answer. Required for a decision: the member will see it on WhatsApp.' });
  const question = el('textarea', { rows: 2, placeholder: 'Ask them something, e.g. "Why did you tap Available if your phone was not working?"' });
  const against = a.kind === 'suspension' ? `the pause after a report of "${(REASON[a.report_reason] ?? 'a problem').toLowerCase()}"` : `a report: ${(REASON[a.report_reason] ?? '').toLowerCase()}`;
  const say = (m) => el('div', { class: `ap-msg ${m.sender}` }, el('small', {}, m.sender === 'team' ? `You asked${m.by ? ` (${m.by})` : ''} · ${fmtTime(m.at)}` : `${a.member} replied · ${fmtTime(m.at)}`), m.body);
  const decide = (decision, title, body, ok, danger) => act(`/admin/api/safety/appeals/${a.id}`, { decision, reason: reason.value }, { title, body, ok, danger });
  return el('article', { class: 'dcard appeal' },
    el('div', { class: 'dc-top' }, who(a.member, a.member_id, a.member_status === 'suspended' ? 'Currently paused' : ''), el('span', { class: 'lv lv-appeal' }, a.waiting_member ? 'Waiting for their answer' : 'Appeal')),
    el('h3', {}, 'Asks you to reverse ', against),
    a.note ? el('blockquote', {}, `“${a.note}”`) : el('p', { class: 'dc-why' }, 'They did not add a message.'),
    a.messages?.length ? el('div', { class: 'ap-thread' }, ...a.messages.map(say)) : null,
    deadline(a.created_at, a.due_at, a.overdue, 48),
    el('div', { class: 'dc-ask' },
      el('b', {}, 'Need more explanation?'), el('small', {}, 'Your question goes to them on WhatsApp. Their answer shows here, and you get at least 24 hours after it to decide.'),
      question,
      el('button', { onclick: () => act(`/admin/api/safety/appeals/${a.id}/ask`, { question: question.value }) }, 'Ask for more')),
    el('div', { class: 'dc-choices' },
      el('div', { class: 'choice-x' }, el('b', {}, 'Grant'), el('small', {}, 'A valid reason or a customer mistake. Reversed, no note.')),
      el('div', { class: 'choice-x' }, el('b', {}, 'Grant with warning'), el('small', {}, 'Reversed, and your answer is sent as a warning.')),
      el('div', { class: 'choice-x' }, el('b', {}, 'Deny'), el('small', {}, 'It stays. They are told at once what it costs them (points, strikes, pause).'))),
    reason,
    el('div', { class: 'dc-actions' },
      el('button', { onclick: () => decide('deny', `Deny ${a.member}'s appeal?`, 'The decision stays. They are told now, with your reason and what it means for them.', 'Deny appeal', true) }, 'Deny'),
      el('button', { onclick: () => decide('grant_warning', `Grant ${a.member}'s appeal with a warning?`, 'The decision is reversed. Your answer is sent to them as a warning.', 'Grant with warning') }, 'Grant with warning'),
      el('button', { class: 'primary', onclick: () => decide('grant', `Grant ${a.member}'s appeal?`, 'The decision is reversed and they are told on WhatsApp.', 'Grant appeal') }, 'Grant')));
}

const stat = (n, label, sub, tone) => el('div', { class: `widget small${tone ? ` ${tone}` : ''}` },
  el('div', { class: 'w-label' }, label), el('div', { class: 'value' }, n), el('div', { class: 'w-sub' }, sub));

async function draw() {
  const d = await api('/admin/api/safety');
  const openAppeals = d.appeals.filter((a) => a.status === 'open');
  const decisions = d.open.length + openAppeals.length;
  const overdue = d.open.filter((r) => r.overdue).length + openAppeals.filter((a) => a.overdue).length;
  const week = d.recent.filter((r) => window.appNow - new Date(r.created_at) < 7 * 86400000).length;

  root.replaceChildren(
    el('header', { class: 'hello ap' },
      el('div', { class: 'hello-t' },
        el('h2', {}, decisions ? `${decisions} ${decisions === 1 ? 'decision needs' : 'decisions need'} you.` : 'Nothing to decide.'),
        el('p', {}, decisions
          ? (overdue ? `${overdue} past the deadline. Members stay paused until you decide.` : 'Read each one, write a short reason, then choose. Members see your reason.')
          : 'Reports and appeals that need a person will appear here, and the menu shows a count.'))),
    el('div', { class: 'widgets bento safety-stats' },
      stat(d.open.length, 'Waiting for you', d.open.length ? 'Reports only a person can decide' : 'None right now', d.open.length ? 'attn' : ''),
      stat(openAppeals.length, 'Appeals', openAppeals.length ? 'Answer within 48 hours' : 'None open', openAppeals.length ? 'attn' : ''),
      stat(d.signals.length, 'Silent signals', 'Patterns nobody reported'),
      stat(week, 'Reports this week', `${d.recent.filter((r) => r.status === 'confirmed').length} counted · ${d.recent.filter((r) => r.status === 'dismissed').length} dismissed`)),

    decisions ? el('section', { class: 'sec' },
      el('div', { class: 'sec-head' }, el('h2', {}, 'Decide.'), el('span', { class: 'pill warn' }, `${decisions} waiting`)),
      el('div', { class: 'dgrid' }, ...d.open.map(reportCard), ...openAppeals.map(appealCard)))
      : el('section', { class: 'card ap-card' }, el('div', { class: 'all-clear' }, el('span', { class: 'ac-ico' }, icon('check')),
        el('div', {}, el('b', {}, 'You\'re all caught up.'), el('small', {}, 'No reports or appeals are waiting for a person.')))),

    el('div', { class: 'ap-row' },
      el('section', { class: 'card ap-card' },
        el('div', { class: 'sec-head' }, el('h2', {}, 'Silent signals.')),
        el('p', { class: 'sec-sub' }, 'Things the system noticed that nobody reported. Look, then dismiss if it is fine.'),
        d.signals.length ? el('ul', { class: 'glist' }, d.signals.map((s) => {
          const [title, hint] = SIGNAL[s.kind] ?? [s.kind, ''];
          return el('li', {}, el('div', {}, el('span', { class: 'sym' }, icon('alert')),
            el('span', { class: 'gl-t' }, title, el('small', {}, `${s.member ?? 'Unknown member'} · ${ago(s.created_at)}${hint ? ` · ${hint}` : ''}`)),
            el('button', { class: 'small', onclick: () => act(`/admin/api/safety/signals/${s.id}/dismiss`, {}, { title: 'Dismiss this signal?', body: 'Use this when you have looked and nothing is wrong.', ok: 'Dismiss' }) }, 'Dismiss')));
        })) : el('p', { class: 'muted' }, 'Nothing noticed.')),
      el('section', { class: 'card ap-card' },
        el('div', { class: 'sec-head' }, el('h2', {}, 'All reports.')),
        el('p', { class: 'sec-sub' }, 'Every report from customers, newest first. Dismiss one if the customer was wrong.'),
        d.recent.length ? el('ul', { class: 'glist reports' }, d.recent.map((r) => {
          const note = el('input', { type: 'text', placeholder: 'Reason (member sees it)', class: 'mini-in' });
          return el('li', { 'data-report': r.id }, el('div', {},
            el('span', { class: `lv-dot ${r.level}` }),
            el('span', { class: 'gl-t' }, `${REASON[r.reason] ?? r.reason} · ${r.member}`,
              el('small', {}, `${LEVEL[r.level][0]} · ${fmtTime(r.created_at)} · ${r.status === 'open' ? 'waiting for you' : r.status === 'confirmed' ? `counts${r.points ? ` (−${r.points} points)` : ''}` : 'dismissed'}${r.review_note ? ` · "${r.review_note}"` : ''}`)),
            r.status === 'confirmed' ? el('span', { class: 'rep-act' }, note, el('button', { class: 'small', onclick: () => act(`/admin/api/safety/reports/${r.id}/dismiss`, { note: note.value },
              { title: `Dismiss the report about ${r.member}?`, body: 'It stops counting, its strike is reversed, and a pause it caused is lifted.', ok: 'Dismiss report' }) }, 'Dismiss')) : null));
        })) : el('p', { class: 'muted' }, 'No reports yet.'))),
  );
}

export async function render(el_, tools) {
  root = el_;
  tools.append(el('button', { onclick: draw }, icon('refresh'), 'Refresh'));
  await draw();
  // after the page has faded in and the panel is back at the top
  if (window.pageSub) setTimeout(() => root.isConnected && goTo(window.pageSub, false), 60);
}
/** '#safety/report-12' (from the bell): scroll to that report and light it up for a moment. */
export async function goTo(sub, redraw = true) {
  const id = /^report-(\d+)$/.exec(sub ?? '')?.[1];
  if (!id) return;
  if (redraw) await draw();
  const box = root.querySelector(`[data-report="${id}"]`); // the decision card comes first, then the list of all reports
  if (!box) { toast('That report is no longer in the list.'); return; }
  scrollPanelTo(box);
  const glow = { boxShadow: '0 0 0 3px #d6248f', borderRadius: getComputedStyle(box).borderRadius };
  box.animate([glow, glow, { boxShadow: '0 0 0 3px transparent', borderRadius: glow.borderRadius }], { duration: 2600 });
}
export const onLive = () => root?.isConnected && draw();
