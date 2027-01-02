// Dashboard: "Ask AI" (services/assistant.ts). Reads only; what was asked is not kept.
import express, { type Router } from 'express';
import { aiOn } from '../services/ai.js';
import { askAssistant, rightNow } from '../services/assistant.js';

export function assistantAdminRouter(): Router {
  const r = express.Router();
  r.get('/admin/api/assistant', async (_req, res) => { res.json({ ai: aiOn(), ...(await rightNow()) }); });
  r.post('/admin/api/assistant', express.json({ limit: '20kb' }), async (req, res) => {
    const question = String(req.body?.question ?? '').trim();
    if (!question || question.length > 400) { res.status(400).json({ error: 'Type a question of up to 400 characters' }); return; }
    const before = (Array.isArray(req.body?.before) ? req.body.before : []).slice(-3).map((b: any) => ({ q: String(b?.q ?? ''), a: String(b?.a ?? '') }));
    res.json(await askAssistant(question, before));
  });
  return r;
}
