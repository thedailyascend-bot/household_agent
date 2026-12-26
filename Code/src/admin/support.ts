// Dashboard: "Worker support", its own window beside the chats. Members (workers, shops, brokers,
// house owners...) who wrote to the team, the team's answers, and the few details only the team can change.
// "Customer support" is the same window for everyone who is not a member, with their last requests instead.
// Opening a person and every change is written to the legal log (codes only).
import express, { type Router } from 'express';
import { audit } from '../audit.js';
import { currentAdmin } from './auth.js';
import { getDb } from '../db/index.js';
import { t } from '../i18n.js';
import { cleanSkills } from '../members/card.js';
import { updateMember } from '../members/members.js';
import { closeSupport, isMember, MEMBER_SQL, teamReply, TRADE_WAITING_SQL, WAITING_SQL } from '../members/support.js';
import { decideTrade, REFUSALS, tradesOf, type Decision } from '../members/tradeStore.js';
import { send } from '../messaging/outbox.js';

const line = (s: unknown, max: number) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const NOT_SENT: Record<string, string> = {
  unknown: 'This person has not agreed to our privacy notice, or deleted their data',
  blocked_window: 'WhatsApp did not allow this message now. Try again after they write to us.',
};

export function supportAdminRouter(): Router {
  const r = express.Router();
  r.use('/admin/api/support', express.json({ limit: '20kb' }));

  // Every member, the ones waiting for an answer first (longest wait on top), then the newest chats.
  r.get('/admin/api/support', async (req, res) => {
    const db = await getDb();
    if (req.query.who === 'customers') {
      res.json((await db.query(
        `select c.phone, c.channel, c.lang, c.display_name as name, '{}'::text[] as roles, l.category, l.area, s.status, coalesce(${WAITING_SQL('s')}, false) as waiting, false as new_work, s.last_at,
                (select x.body from support_messages x where x.chat_id = s.id order by x.id desc limit 1) as last_body,
                (select x.sender from support_messages x where x.chat_id = s.id order by x.id desc limit 1) as last_sender
         from contacts c
         left join lateral (select k.name_en as category, q.location_name as area from requests q join categories k on k.id = q.category_id where q.seeker_phone = c.phone order by q.id desc limit 1) l on true
         left join lateral (select * from support_chats x where x.phone = c.phone order by x.id desc limit 1) s on true
         where not ${MEMBER_SQL('c.phone')} and (c.consent_version is not null or s.id is not null)
         order by coalesce(${WAITING_SQL('s')}, false) desc, case when ${WAITING_SQL('s')} then s.last_at end asc, s.last_at desc nulls last, c.created_at desc limit 500`)).rows);
      return;
    }
    res.json((await db.query(
      `select c.phone, c.channel, c.lang, p.name, p.roles, p.category, p.area, p.photo_id, s.status, coalesce(${WAITING_SQL('s')}, false) as waiting, ${TRADE_WAITING_SQL('c.phone')} as new_work, s.last_at,
              (select x.body from support_messages x where x.chat_id = s.id order by x.id desc limit 1) as last_body,
              (select x.sender from support_messages x where x.chat_id = s.id order by x.id desc limit 1) as last_sender
       from contacts c
       join lateral (select (array_agg(coalesce(m.business_name, m.full_name) order by m.id) filter (where coalesce(m.business_name, m.full_name) is not null))[1] as name,
                            array_agg(m.role order by m.id) as roles, (array_agg(k.name_en order by m.id) filter (where k.id is not null))[1] as category,
                            (array_agg(m.location_name order by m.id) filter (where m.location_name is not null))[1] as area,
                            (array_agg(m.id order by m.id) filter (where m.profile_photo is not null))[1] as photo_id,
                            bool_or(m.status in ('verified', 'suspended', 'pending_review')) as real
                     from members m left join categories k on k.id = m.category_id where m.phone = c.phone) p on p.roles is not null
       left join lateral (select * from support_chats x where x.phone = c.phone order by x.id desc limit 1) s on true
       where p.real or s.id is not null
       order by coalesce(${WAITING_SQL('s')}, false) desc, case when ${WAITING_SQL('s')} then s.last_at end asc, s.last_at desc nulls last, p.name limit 500`)).rows);
  });

  r.get('/admin/api/support/:phone', async (req, res) => {
    const db = await getDb();
    const c = (await db.query<any>('select phone, ref, channel, lang, display_name from contacts where phone = $1', [req.params.phone])).rows[0];
    if (!c) { res.status(404).json({ error: 'Not found' }); return; }
    const [members, messages, open, categories] = await Promise.all([
      db.query<any>(`select m.id, m.ref, m.role, m.status, m.full_name, m.business_name, m.category_id, m.experience_years, m.about, m.location_name, m.profile_photo is not null as photo
                from members m where m.phone = $1 order by m.id`, [c.phone]),
      db.query(`select x.id, x.sender, x.body, x.created_by, x.created_at, case when g.kind = 'image' and g.body->>'file' is not null then x.message_id end as photo_message
                from support_messages x join support_chats s on s.id = x.chat_id left join messages g on g.id = x.message_id
                where s.phone = $1 order by x.id desc limit 300`, [c.phone]),
      db.query("select waiting_team from support_chats where phone = $1 and status = 'open'", [c.phone]),
      db.query('select id, module, name_en from categories order by sort'),
    ]);
    const changes = await db.query(
      `select at as created_at, actor, action, data from audit_log where subject_ref = any($1::text[])
         and action in ('member.profile_changed', 'member.profile_photo_set', 'member.profile_photo_removed', 'member.trade_verified', 'member.trade_rejected', 'member.trade_removed') order by id desc limit 6`, [members.rows.map((m) => m.ref)]);
    // further kinds of work, each with its proof (opened through the logged private-file address)
    for (const m of members.rows) {
      m.trades = m.role === 'worker' ? await tradesOf(Number(m.id)) : [];
      for (const x of m.trades) x.files = (await db.query("select id, (file ilike '%.pdf') as pdf from member_files where trade_id = $1 order by id", [x.id])).rows;
    }
    const requests = members.rows.length ? [] : (await db.query(
      `select q.id, q.created_at, q.status, q.outcome, q.location_name as area, k.name_en as category, coalesce(w.business_name, w.full_name) as worker
       from requests q join categories k on k.id = q.category_id left join members w on w.id = q.assigned_member_id
       where q.seeker_phone = $1 order by q.id desc limit 5`, [c.phone])).rows;
    await audit({ actor: currentAdmin(), action: 'admin.viewed_contact', subjectRef: c.ref, reason: `Opened in ${(await isMember(c.phone)) ? 'worker' : 'customer'} support` });
    res.json({ contact: c, members: members.rows, messages: messages.rows.reverse(), open: open.rows.length > 0, categories: categories.rows, changes: changes.rows, requests });
  });

  r.post('/admin/api/support/:phone/reply', async (req, res) => {
    const text = line(req.body?.text, 700);
    if (!text) { res.status(400).json({ error: 'Write a message first' }); return; }
    const status = await teamReply(req.params.phone, currentAdmin(), text);
    if (status !== 'sent') { res.status(409).json({ error: NOT_SENT[status] ?? 'The message could not be sent. Please try again.' }); return; }
    res.json({ ok: true });
  });

  r.post('/admin/api/support/:phone/close', async (req, res) => {
    const done = await closeSupport(req.params.phone, currentAdmin());
    if (done === 'undecided') { res.status(409).json({ error: 'Approve or reject the new work first' }); return; }
    if (!done) { res.status(409).json({ error: 'This chat is already done' }); return; }
    res.json({ ok: true, told: done.told });
  });

  // A further kind of work: approved or not after looking at the proof, or taken away later. The worker is told.
  r.post('/admin/api/support/:phone/trade', async (req, res) => {
    const b = req.body ?? {}, decision = String(b.decision) as Decision;
    const bad = (error: string, code = 400) => { res.status(code).json({ error }); };
    if (!['approve', 'reject', 'remove'].includes(decision)) return bad('Choose approve or reject');
    if (decision === 'approve' && b.checked !== true) return bad('Open the proof and tick that you checked it');
    if (decision === 'reject' && !REFUSALS.includes(b.reason)) return bad('Choose a reason');
    const x = (await (await getDb()).query<{ id: number; status: string }>(
      'select x.id, m.status from member_trades x join members m on m.id = x.member_id where x.id = $1 and m.phone = $2', [Number(b.tradeId) || 0, req.params.phone])).rows[0];
    if (!x) return bad('Not found', 404);
    if (decision === 'approve' && x.status !== 'verified') return bad('This worker is not verified now, so another work cannot be approved', 409);
    const done = await decideTrade(Number(x.id), decision, currentAdmin(), decision === 'reject' ? b.reason : undefined);
    if (!done) return bad('This was already decided', 409);
    res.json({ ok: true, told: done.told });
  });

  // What the member asked the team to change. They are told, and can check it with MY PROFILE.
  r.post('/admin/api/support/:phone/profile', async (req, res) => {
    const db = await getDb();
    const m = (await db.query<any>(
      `select m.*, c.lang from members m join contacts c on c.phone = m.phone where m.phone = $1 and m.id = $2`, [req.params.phone, Number(req.body?.memberId) || 0])).rows[0];
    if (!m) { res.status(404).json({ error: 'Not found' }); return; }
    const b = req.body, next: Record<string, unknown> = {};
    const bad = (error: string) => { res.status(400).json({ error }); };
    if (b.full_name !== undefined) { const v = line(b.full_name, 60); if (v.length < 2) return bad('Write the name'); next.full_name = v; }
    if (b.business_name !== undefined && (m.role === 'shop' || m.role === 'broker')) {
      const v = line(b.business_name, 80);
      if (!v && m.role === 'shop') return bad('Write the shop name');
      next.business_name = v || null;
    }
    if (m.role === 'worker' || m.role === 'shop') {
      if (b.experience_years !== undefined) {
        const v = b.experience_years === '' || b.experience_years === null ? null : Number(b.experience_years);
        if (v !== null && (!Number.isInteger(v) || v < 0 || v > 50)) return bad('Experience is a number of years, 0 to 50');
        next.experience_years = v;
      }
      if (b.about !== undefined) {
        const v = line(b.about, 200), s = v ? cleanSkills(v) : null;
        if (v && !s) return bad('Write only the work they do: no phone numbers, links or words like "certified"');
        next.about = s;
      }
      if (b.category_id !== undefined) {
        const ok = (await db.query('select 1 from categories where id = $1 and module = $2', [Number(b.category_id) || 0, m.role === 'shop' ? 'shop' : 'service'])).rows.length;
        if (!ok) return bad('Choose the kind of work');
        if ((await tradesOf(Number(m.id))).some((x) => x.category_id === Number(b.category_id))) return bad('They already have this as another work');
        next.category_id = Number(b.category_id);
      }
    }
    const changed = Object.keys(next).filter((k) => String(next[k] ?? '') !== String(m[k] ?? ''));
    if (!changed.length) { res.json({ ok: true, changed }); return; }
    await updateMember(Number(m.id), Object.fromEntries(changed.map((k) => [k, next[k]])));
    await audit({ actor: currentAdmin(), action: 'member.profile_changed', subjectRef: m.ref, data: { field: changed.join(', ') } });
    const told = (await send(m.phone, { kind: 'text', text: t(m.lang, 'mypf_team_changed') }, { unasked: true })) === 'sent';
    res.json({ ok: true, changed, told });
  });
  return r;
}
