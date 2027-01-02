// Dashboard: AI usage and limits (Settings page). What the AI cost today and this month, every recent call,
// the limits (cost per call, daily, monthly, per person), and a box to try the chat guide.
import express, { type Router } from 'express';
import { getDb } from '../db/index.js';
import { aiGuide, aiOn } from '../services/ai.js';
import { checkLimits, saveLimits, usageReport, type AiLimits } from '../services/aiUsage.js';
import { voiceReport } from '../services/voice.js';
import { currentAdmin } from './auth.js';

export function aiAdminRouter(): Router {
  const r = express.Router();

  r.get('/admin/api/ai/usage', async (_req, res) => { res.json({ ...(await usageReport()), voice: await voiceReport() }); });

  r.post('/admin/api/ai/limits', async (req, res) => {
    const l = req.body?.limits as AiLimits;
    const bad = checkLimits(l);
    if (bad) { res.status(400).json({ error: bad }); return; }
    res.json({ ok: true, limits: await saveLimits(l, currentAdmin()) });
  });

  // Try the guide as a chat user would, at the main menu. It is a real, recorded call (purpose "test").
  r.post('/admin/api/ai/try', async (req, res) => {
    const text = String(req.body?.text ?? '').trim();
    if (!text || text.length > 500) { res.status(400).json({ error: 'Type a question of up to 500 characters' }); return; }
    if (!aiOn()) { res.status(400).json({ error: 'No Anthropic API key is set yet' }); return; }
    const db = await getDb();
    const lastId = Number((await db.query<{ id: string }>('select coalesce(max(id), 0) as id from ai_calls')).rows[0].id);
    const out = await aiGuide({ text, lang: /[\u0B80-\u0BFF]/.test(text) ? 'ta' : 'en', who: currentAdmin(), flow: null, step: null,
      lastBot: 'Welcome! Choose from the menu. Options: Find a worker | Find an item | Property | Join as a member | தமிழ்', purpose: 'test' });
    const call = (await db.query<any>(
      `select status, note, input_tokens as "inTok", output_tokens as "outTok", cache_read_tokens as "cacheRead", cache_write_tokens as "cacheWrite", cost_usd as cost, ms from ai_calls where id > $1 order by id desc limit 1`, [lastId])).rows[0];
    const reply = !out ? null : 'reply' in out ? out.reply : `(Would offer the action "${out.action}"${out.value ? ` with "${out.value}"` : ''}, after a Yes from the person.)`;
    res.json({ reply, call: call ? { ...call, cost: Number(call.cost) } : null });
  });

  return r;
}
