// "Ask AI" on the dashboard: one place to ask what is going on. The app reads its own records into a short list of
// facts (numbers, areas, request ids; never a name, a phone number or anyone's words), and the AI answers from that
// list only. It can look, explain and open a page; it changes nothing. With the AI off, the same facts are the answer.
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { MEMBER_SQL, WAITING_SQL } from '../members/support.js';
import { aiDashboard } from './ai.js';
import { periodStarts, usageReport } from './aiUsage.js';
import { sideOf } from './nearby.js';

export const ASK_PAGES = ['overview', 'chats', 'support', 'customer-support', 'requests', 'shops', 'members', 'verification', 'property', 'stats', 'safety', 'demand', 'billing', 'timers', 'audit', 'settings'] as const;
export type AskPage = (typeof ASK_PAGES)[number];
/** One part of the picture: what it is about, the words that ask for it, the page to open, and how much it needs someone now. */
interface Part { id: string; title: string; page: AskPage; ask: RegExp; lines: string[]; todo?: string }

const wait = (from: Date | string | null): string => {
  if (!from) return '';
  const m = Math.max(0, Math.round((clock.now().getTime() - new Date(from).getTime()) / 60_000));
  return m < 1 ? 'less than a minute' : m < 90 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} hours` : `${Math.round(m / 1440)} days`;
};
const s = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const STATUS: Record<string, string> = { searching: 'looking for someone', offered: 'customer is choosing' };

/** Everything that is going on now, as short lines. */
export async function snapshot(): Promise<Part[]> {
  const db = await getDb();
  const now = clock.now(), { day } = periodStarts();
  const d7 = new Date(now.getTime() - 7 * 86400_000), d14 = new Date(now.getTime() - 14 * 86400_000), d30 = new Date(now.getTime() - 30 * 86400_000);
  const all = async <T = any>(sql: string, p: unknown[] = []) => (await db.query<T>(sql, p)).rows;
  const one = async (sql: string, p: unknown[] = []) => (await all(sql, p))[0] as any;
  const count = `count(*) filter (where q.created_at >= $1)::int as today, count(*) filter (where q.created_at >= $2)::int as week,
    count(*) filter (where q.created_at < $2)::int as before, count(*) filter (where q.created_at >= $2 and q.status = 'assigned')::int as matched,
    count(*) filter (where q.created_at >= $2 and q.status = 'unanswered')::int as nobody, count(*) filter (where q.created_at >= $1 and q.status = 'unanswered')::int as nobody_today, count(*) filter (where q.created_at >= $2 and q.outcome in ('problem', 'no_show'))::int as bad,
    round(avg(extract(epoch from q.first_response_at - q.created_at)) filter (where q.created_at >= $2 and q.first_response_at is not null) / 60)::int as reply_min`;
  const [r, open, top, gaps, mem, trades, sup, safe, house, msg, jobs, ai] = await Promise.all([
    one(`select ${count} from requests q where q.created_at >= $3`, [day, d7, d14]),
    all(`select q.id, c.name_en as cat, q.status, q.urgency, q.created_at, st_y(q.location::geometry) as lat, st_x(q.location::geometry) as lng,
           (select count(*)::int from alerts a where a.request_id = q.id) as asked, (select count(*)::int from alerts a where a.request_id = q.id and a.response = 'available') as free
         from requests q join categories c on c.id = q.category_id where q.status in ('searching', 'offered') order by q.created_at limit 8`),
    all(`select c.name_en as cat, count(*)::int as n from requests q join categories c on c.id = q.category_id where q.created_at >= $1 group by 1 order by 2 desc, 1 limit 6`, [d30]),
    all(`select coalesce(c.name_en, 'House or flat') as cat, d.area, count(*)::int as n, bool_or(d.reason = 'no_supply') as none from demand_log d left join categories c on c.id = d.category_id
         where d.created_at >= $1 group by 1, 2 order by 3 desc, 1 limit 6`, [d30]),
    all(`select role, count(*) filter (where status = 'verified')::int as ok, count(*) filter (where status = 'pending_review')::int as waiting, count(*) filter (where status = 'suspended')::int as paused,
           min(submitted_at) filter (where status = 'pending_review') as oldest from members group by 1 order by 1`),
    all(`select c.name_en as cat, count(*)::int as n from members m join categories c on c.id = m.category_id where m.status = 'verified' and m.role in ('worker', 'shop') group by 1 order by 2 desc, 1 limit 14`),
    one(`select count(*) filter (where ${MEMBER_SQL('s.phone')})::int as members, count(*) filter (where not ${MEMBER_SQL('s.phone')})::int as customers, min(s.last_at) as oldest from support_chats s where ${WAITING_SQL('s')}`),
    one(`select (select count(*)::int from reports where status = 'open') as reports, (select count(*)::int from appeals where status = 'open') as appeals, (select count(*)::int from signals where status = 'open') as signals,
           (select count(*)::int from reports where status = 'open' and review_due_at < $1) + (select count(*)::int from appeals where status = 'open' and due_at < $1) as late`, [now]),
    one(`select (select count(*)::int from listings where status = 'active' and purpose = 'rent') as rent, (select count(*)::int from listings where status = 'active' and purpose = 'sale') as sale,
           (select count(*)::int from enquiries where created_at >= $1) as asked`, [d7]),
    one(`select count(*) filter (where direction = 'in' and created_at >= $1)::int as inb, count(*) filter (where status in ('failed', 'blocked_window') and created_at >= $1)::int as failed,
           count(distinct phone) filter (where direction = 'in' and created_at >= $1)::int as people, (select count(*)::int from contacts where created_at >= $1) as fresh,
           (select count(*)::int from contacts) as total from messages where created_at >= $1`, [day]),
    one(`select count(*) filter (where status = 'failed')::int as failed from jobs`),
    usageReport(),
  ]);
  const waiting = mem.reduce((n, m) => n + m.waiting, 0), oldest = mem.map((m) => m.oldest).filter(Boolean).sort((a, b) => +new Date(a) - +new Date(b))[0];
  const role: Record<string, string> = { worker: 'workers', shop: 'shops', broker: 'brokers', owner: 'house owners', job_seeker: 'job seekers', employer: 'employers' };
  const team = sup.members + sup.customers;
  const spent = Number((ai as any).today?.cost ?? 0), month = Number((ai as any).month?.cost ?? 0);
  return [
    { id: 'requests', title: 'Requests', page: 'requests', ask: /\b(requests?|orders?|bookings?|jobs? (today|open)|matched|waiting customers?|plumbers? needed|busy|busiest|today|week)\b/i, todo: open.length ? `${s(open.length, 'request')} open now, the oldest for ${wait(open[0]!.created_at)}` : '',
      lines: [`Today ${s(r.today, 'request')}. Last 7 days: ${r.week}, the 7 days before: ${r.before}.`,
        `Last 7 days: ${r.matched} matched, ${r.nobody} with nobody free, ${r.bad} ended with a problem or no-show${r.reply_min != null ? `; the first "I am free" came after ${r.reply_min} min on average` : ''}.`,
        ...open.map((q) => `• Open: request ${q.id}, ${q.cat} in ${sideOf(q.lat, q.lng, 'en')?.area ?? 'area not known'}, ${STATUS[q.status]}. Waiting ${wait(q.created_at)}, ${q.asked} asked, ${q.free} free.`),
        top.length ? `Most asked in 30 days: ${top.map((x) => `${x.cat} (${x.n})`).join(', ')}.` : ''] },
    { id: 'verification', title: 'New members to check', page: 'verification', ask: /\b(verif\w*|approv\w*|pending|queue|new (workers?|shops?|members?)|join(ed|ing)?|id check)\b/i, todo: waiting ? `${s(waiting, 'person', 'people')} waiting for the ID check, the oldest for ${wait(oldest)}` : '',
      lines: [waiting ? `${waiting} waiting for the ID check (${mem.filter((m) => m.waiting).map((m) => `${m.waiting} ${role[m.role] ?? m.role}`).join(', ')}), the oldest for ${wait(oldest)}.` : 'Nobody is waiting for the ID check.'] },
    { id: 'support', title: 'People waiting for the team', page: sup.members >= sup.customers && sup.members ? 'support' : 'customer-support', ask: /\b(support|help|complain\w*|answer|repl(y|ies)|waiting for (us|the team)|messages? to (us|the team))\b/i, todo: team ? `${s(team, 'person', 'people')} waiting for an answer from the team, the longest for ${wait(sup.oldest)}` : '',
      lines: [team ? `Waiting for an answer from the team: ${s(sup.members, 'member')} (Worker support) and ${s(sup.customers, 'customer')} (Customer support), the longest for ${wait(sup.oldest)}.` : 'Nobody is waiting for an answer from the team.'] },
    { id: 'safety', title: 'Safety', page: 'safety', ask: /\b(safety|reports?|appeals?|suspend\w*|bad|no.?shows?|problems?|issues?|danger)\b/i, todo: safe.reports + safe.appeals ? `${s(safe.reports, 'report')} and ${s(safe.appeals, 'appeal')} to decide${safe.late ? `, ${safe.late} of them late` : ''}` : '',
      lines: [`To decide: ${s(safe.reports, 'report')}, ${s(safe.appeals, 'appeal')}; ${safe.late} past the due time. Warning signs to look at: ${safe.signals}.`] },
    { id: 'demand', title: 'What nobody could serve', page: 'demand', ask: /\b(demand|recruit\w*|missing|short(age)?|gap|need more|lack\w*|unanswered|nobody|grow|improve|focus|hire)\b/i, todo: r.nobody_today ? `${s(r.nobody_today, 'request')} today with nobody free` : '',
      lines: gaps.length ? ['Asked for but not served in 30 days:', ...gaps.map((g) => `• ${g.cat}${g.area ? ` in ${g.area}` : ''}: ${s(g.n, 'time')}, ${g.none ? 'no such member there yet' : 'nobody was free'}`)] : ['Everything asked for in the last 30 days could be served.'] },
    { id: 'members', title: 'Members', page: 'members', ask: /\b(members?|workers?|shops?|brokers?|owners?|how many (plumber|electrician|carpenter|painter|cleaner|maid)s?|plumbers?|electricians?)\b/i,
      lines: [mem.some((m) => m.ok) ? `Verified: ${mem.filter((m) => m.ok).map((m) => `${m.ok} ${role[m.role] ?? m.role}`).join(', ')}. Paused: ${mem.reduce((n, m) => n + m.paused, 0)}.` : 'No verified members yet.',
        trades.length ? `Workers and shops by kind: ${trades.map((x) => `${x.cat} ${x.n}`).join(', ')}.` : ''] },
    { id: 'property', title: 'Property', page: 'property', ask: /\b(propert\w*|hous(e|es|ing)|homes?|flats?|rent\w*|listings?|enquir\w*|plots?)\b/i,
      lines: [`Live homes: ${house.rent} for rent, ${house.sale} for sale. Enquiries in 7 days: ${house.asked}.`] },
    { id: 'chats', title: 'Chats', page: 'chats', ask: /\b(chats?|messages?|people|customers?|users?|visitors?|contacts?)\b/i, todo: msg.failed ? `${s(msg.failed, 'message')} not delivered today` : '',
      lines: [`Today ${s(msg.people, 'person', 'people')} wrote ${s(msg.inb, 'message')}; ${msg.fresh} new. ${s(msg.total, 'person', 'people')} in all. Not delivered today: ${msg.failed}.`] },
    { id: 'system', title: 'System', page: jobs.failed ? 'timers' : 'settings', ask: /\b(system|timers?|errors?|fail\w*|broken|ai|cost|spen[dt]\w*|money|limit)\b/i, todo: jobs.failed ? `${s(jobs.failed, 'timer')} failed` : '',
      lines: [`Failed timers: ${jobs.failed}. AI cost: $${spent.toFixed(4)} today, $${month.toFixed(4)} this month.`] },
  ].map((p) => ({ ...p, lines: p.lines.filter(Boolean), todo: p.todo || undefined })) as Part[];
}

/** What the pop-up opens with: what needs someone now. */
export async function rightNow(): Promise<{ todo: { title: string; text: string; page: AskPage }[] }> {
  const parts = await snapshot();
  return { todo: parts.filter((p) => p.todo).map((p) => ({ title: p.title, text: p.todo!, page: p.page })) };
}

export interface Answer { text: string; pages: AskPage[]; by: 'ai' | 'records' }
const GENERAL = /\b(going on|happening|summary|overview|status|first|now|attention|to ?do|what should|update|everything|hi|hello)\b/i;

/** The answer from the records alone: the parts the question is about, or what needs someone first. */
export function plainAnswer(question: string, parts: Part[]): Answer {
  const hit = GENERAL.test(question) && !/\b(which|how many|how much)\b/i.test(question) ? [] : parts.filter((p) => p.ask.test(question)).slice(0, 2);
  if (hit.length) return { by: 'records', text: hit.map((p) => `${p.title}\n${p.lines.slice(0, 6).join('\n')}`).join('\n\n'), pages: hit.map((p) => p.page) };
  const todo = parts.filter((p) => p.todo);
  const today = [parts.find((p) => p.id === 'requests')!.lines[0], parts.find((p) => p.id === 'chats')!.lines[0]].join('\n');
  return { by: 'records', pages: todo.map((p) => p.page).slice(0, 4),
    text: todo.length ? `This needs you now:\n${todo.map((p) => `• ${p.todo}`).join('\n')}\n\n${today}` : `Nothing is waiting for you now.\n\n${today}` };
}

/** Phone numbers and emails typed into the question stay here. */
const hide = (x: string) => x.replace(/\+?\d[\d\s-]{7,}\d/g, '[number]').replace(/\S+@\S+/g, '[email]');

export async function askAssistant(question: string, before: { q: string; a: string }[] = []): Promise<Answer> {
  const parts = await snapshot();
  const facts = parts.map((p) => `${p.title} [${p.page}]\n${p.lines.join('\n')}`).join('\n');
  const out = await aiDashboard({ question: hide(question).slice(0, 400), facts, before: before.slice(-3).map((b) => ({ q: hide(b.q).slice(0, 200), a: hide(b.a).slice(0, 300) })), pages: ASK_PAGES });
  if (!out) return plainAnswer(question, parts);
  return { by: 'ai', text: out.answer, pages: [...new Set(out.pages.filter((p): p is AskPage => (ASK_PAGES as readonly string[]).includes(p)))].slice(0, 3) };
}
