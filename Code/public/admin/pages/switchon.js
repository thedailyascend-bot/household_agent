// Switch-on numbers (PDF p7): advisory only. "Charging begins on a number, not on a date."
import { api, el, fmtTime, tag, icon } from '../app.js';

const ROLE = { worker: 'Service workers (from month 7)', broker: 'Property brokers (from month 7)', shop: 'Shops (from month 9)' };
const RUNG = {
  not_yet: ['NOT YET', '', 'Stay free. The problem is supply, not price. Keep the field team recruiting.'],
  prepare: ['PREPARE', 'pending', 'Send earnings reports. Test the wallet with 10 volunteers. Draft the announcement.'],
  switch_on: ['SWITCH ON', 'real', "Announce with 30 days' notice. Then start charging on the Billing page."],
};
let root;

async function draw() {
  const d = await api('/admin/api/switchon');
  const t = d.traffic;
  const [label, cls, advice] = RUNG[t.rung];
  root.replaceChildren(
    el('div', { class: 'card' },
      el('h2', {}, 'Traffic ladder ', el('span', { class: `tag ${cls}` }, label)),
      el('p', {}, el('b', {}, `${t.interactions}`), ` interactions in the ${d.window.definition} (${t.real} from real phones, ${t.simulated} simulated). `,
        `Not yet: under ${t.ladder.prepare} · Prepare: ${t.ladder.prepare}–${t.ladder.switchOn - 100} · Switch on: ${t.ladder.switchOn}+`),
      el('p', { class: 'small' }, advice),
      el('p', { class: 'muted small' }, 'Interactions = property enquiries + service jobs + shop referrals, counted together across the launch area.')),
    ...d.categories.map((c) => el('div', { class: 'card' },
      el('h2', {}, `${ROLE[c.role]} · ₹${c.fee} `, c.ready ? tag('all four conditions met', 'real') : tag('stay free for now', '')),
      el('table', {}, el('tbody', {}, c.checks.map((x) => el('tr', {},
        el('td', { style: 'width:36px' }, el('span', { class: `chk${x.ok ? ' on' : ''}`, title: x.ok ? 'Met' : 'Not met yet' }, x.ok ? '✓' : '')), el('td', {}, x.label), el('td', { class: 'num' }, el('b', {}, String(x.actual))))))),
      el('p', { class: 'muted small' }, [
        c.confirmed != null ? `${c.confirmed} confirmed by the customer's follow-up answer. ` : '',
        c.simVolume ? `${c.simVolume} of these are from simulated phones. ` : '',
        'If a category misses any condition, the free period extends for that category only.',
      ].join('')))),
    el('div', { class: 'card' },
      el('h2', {}, 'Break-even'),
      el('p', {}, `Running cost about ₹${d.breakEven.monthlyCost.toLocaleString('en-IN')} a month — covered by about ${d.breakEven.members} paying members. Paying now: ${d.breakEven.payingNow}.`),
      el('p', { class: 'muted small' }, `Window: ${fmtTime(d.window.from)} – ${fmtTime(d.window.to)}. "Jobs" = matched jobs minus reported no-shows; brokers' "answered" = enquiries delivered to the lister (our definitions). This page is advisory: switching on is done by a person on the Billing page.`),
      el('p', {}, el('a', { href: '#billing' }, 'Open Billing'))),
  );
}

export async function render(el_, tools) {
  root = el_;
  tools.append(el('button', { onclick: draw }, icon('refresh'), 'Refresh'));
  await draw();
}
export const onLive = () => root?.isConnected && draw();
