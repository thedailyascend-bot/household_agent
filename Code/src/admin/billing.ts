// Dashboard: billing. Shows the master switch (.env), each category's switch, the rules, members'
// modes, money in and out. Announcing (30 days' notice) and then starting to charge are each a person's
// logged action, confirmed by typing the words and their own password.
import { currentAdmin, passwordRefused } from './auth.js';
import express, { type Router } from 'express';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { announce, canStart, startCharging, switchOff } from '../billing/announce.js';
import { switchOnNumbers } from '../billing/switchon.js';
import { balance, categories, entitlement } from '../billing/billing.js';
import { EARLY_DISCOUNT_PCT, FREE, LISTING_FEE, MONTHLY, NOTICE_DAYS, PRICE_LOCK_MONTHS, SHOP_PRICE_AFTER_INTRO, TEN_X, WALLET, type BillRole } from '../billing/rules.js';

const ROLES: BillRole[] = ['worker', 'shop', 'broker', 'owner'];

export function billingAdminRouter(): Router {
  const r = express.Router();
  r.use('/admin/api/billing', express.json({ limit: '10kb' }));

  r.get('/admin/api/billing', async (_req, res) => {
    const db = await getDb();
    const cats = await categories(db);
    const members = (await db.query<any>(
      "select id, ref, role, coalesce(business_name, full_name) as name from members where status = 'verified' and role in ('worker', 'shop', 'broker') order by role, id limit 300")).rows;
    const rows = [];
    for (const m of members) rows.push({ name: m.name, role: m.role, mode: await entitlement(db, Number(m.id)), balance: await balance(db, m.ref) });
    const money = (await db.query<any>(
      `select (select coalesce(sum(amount), 0)::int from payments where status = 'paid') as paid_in,
              (select count(*)::int from payments where status = 'paid') as payments,
              (select coalesce(sum(-amount), 0)::int from wallet_ledger where kind = 'charge') as wallet_charged`)).rows[0];
    const payments = (await db.query(
      `select p.id, p.ref, p.member_ref, p.purpose, p.amount, p.provider, p.status, p.created_at, p.paid_at, p.order_id, p.provider_payment_id,
              p.method, p.method_detail, p.attempts, p.last_error, coalesce(m.business_name, m.full_name) as member, m.role
       from payments p left join members m on m.id = p.member_id order by p.id desc limit 100`)).rows;
    res.json({
      masterSwitch: config.billingEnabled,
      categories: ROLES.map((role) => ({ role, ...(cats.get(role) ?? {}), canStart: canStart(cats.get(role)) })),
      rules: { MONTHLY, SHOP_PRICE_AFTER_INTRO, LISTING_FEE, WALLET, FREE, TEN_X, NOTICE_DAYS, PRICE_LOCK_MONTHS, EARLY_DISCOUNT_PCT },
      members: rows, money, payments,
    });
  });

  // One payment's timeline (order created, failed attempts, captured, paid) for the dashboard popup.
  r.get('/admin/api/billing/payments/:ref', async (req, res) => {
    const db = await getDb();
    const p = (await db.query<any>(`select p.*, coalesce(m.business_name, m.full_name) as member, m.role from payments p left join members m on m.id = p.member_id where p.ref = $1`, [req.params.ref])).rows[0];
    if (!p) { res.status(404).json({ error: 'No such payment' }); return; }
    const events = (await db.query('select event, data, created_at from payment_events where payment_id = $1 order by id', [p.id])).rows;
    res.json({ payment: p, events });
  });

  r.get('/admin/api/switchon', async (_req, res) => { res.json(await switchOnNumbers()); });

  r.post('/admin/api/billing/:role/:action', async (req, res) => {
    const role = req.params.role as BillRole;
    if (!ROLES.includes(role)) { res.status(400).json({ error: 'Unknown category' }); return; }
    try {
      const action = req.params.action;
      if (action === 'announce' || action === 'start') {
        const words = `${action.toUpperCase()} ${role.toUpperCase()}`;
        if (req.body?.confirm !== words) { res.status(400).json({ error: `Type ${words} to confirm` }); return; }
        const refused = await passwordRefused(req.body?.password);
        if (refused) { res.status(refused.status).json({ error: refused.error }); return; }
        if (action === 'announce') { res.json(await announce(role, currentAdmin())); return; }
        await startCharging(role, currentAdmin());
        res.json({ ok: true });
        return;
      }
      if (action === 'off') { await switchOff(role, currentAdmin()); res.json({ ok: true }); return; }
      res.status(400).json({ error: 'Unknown action' });
    } catch (e: any) {
      res.status(409).json({ error: e.message });
    }
  });

  return r;
}
