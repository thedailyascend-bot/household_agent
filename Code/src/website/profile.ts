// The private job profile page a company opens from its candidate list (employment/hire.ts). Served on the
// public port like the house pages: no sign-in, the 24-character token is the key, made for ONE company and
// ONE candidate. It shows the photo, name, job roles, experience, area (never the exact place) and the
// "about" line; the phone number appears only after the candidate said yes to this company.
// No cookies, no scripts, hidden from search engines, never cached.
import path from 'node:path';
import express, { type Router } from 'express';
import { filesDir } from '../config.js';
import { t, type TextKey } from '../i18n.js';
import { askContact, ASKS_PER_DAY, openProfile, type ProfilePage } from '../employment/hire.js';
import { profilePhotoOf } from '../members/profilePhoto.js';
import { BADGE } from '../privacy/policy.js';
import { esc, headers, notice, shell } from './house.js';

const dist = (m: number) => (m < 1000 ? `${Math.max(100, Math.round(m / 100) * 100)} m` : `${(m / 1000).toFixed(1)} km`);
const STYLE = `<style>.who{display:flex;gap:16px;align-items:center;padding:18px 18px 4px}.who img,.who .ph{width:92px;height:92px;border-radius:50%;object-fit:cover;background:#e9ecea;flex:none}
.who .ph{display:grid;place-items:center;font-size:34px;color:#69736f}.roles{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}.roles span{background:#eef3f8;color:#1f4d78;border-radius:99px;padding:3px 10px;font-size:14px}</style>`;

function page(p: ProfilePage, extra: { error?: string; justAsked?: boolean } = {}): string {
  const { lang, seeker: s } = p;
  const T = (k: TextKey, v: Record<string, string | number> = {}) => esc(t(lang, k, v));
  const facts = [
    [t(lang, 'pf_for'), p.role],
    [t(lang, 'pf_experience'), t(lang, 'exp_years', { n: s.experience })],
    [t(lang, 'pf_area'), s.area || '-'],
    p.distanceM !== null ? [t(lang, 'pf_distance'), dist(p.distanceM)] : null,
    [t(lang, 'pf_since'), new Date(s.since).toLocaleDateString('en-IN', { month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' })],
  ].filter(Boolean).map((f) => `<li><b>${esc(f![0])}</b><span>${esc(f![1])}</span></li>`).join('');
  let action: string;
  if (p.answer === 'yes' && s.phone) {
    action = `<div class="box"><b>${T('pf_agreed', { name: s.name })}</b><p><a class="tel" href="tel:${esc(s.phone.replace(/\s/g, ''))}">📞 ${esc(s.phone)}</a></p></div>`;
  } else if (p.answer === 'no') {
    action = `<div class="box warn">${T('pf_declined', { name: s.name })}</div>`;
  } else if (p.asked) {
    action = `<div class="box">${T(extra.justAsked ? 'pf_asked_now' : 'pf_asked', { name: s.name })}</div>`;
  } else {
    action = `${extra.error ? `<div class="box warn">${esc(extra.error)}</div>` : ''}
<form method="post" action="/p/${p.token}/ask"><button class="btn" type="submit">${T('pf_ask')}</button></form><p class="note">${T('pf_ask_explain', { name: s.name })}</p>`;
  }
  return shell(lang, s.name, `${STYLE}<div class="who">${s.photo ? `<img src="/p/${p.token}/photo" alt="${esc(s.name)}">` : '<div class="ph">👤</div>'}
<div><h1>${esc(s.name)}</h1><span class="badge">${esc(BADGE)}</span></div></div><div class="body">
<div class="roles">${s.roles.split(', ').filter(Boolean).map((r) => `<span>${esc(r)}</span>`).join('')}</div>
<ul class="facts">${facts}</ul>${s.about ? `<p class="desc">${esc(s.about)}</p>` : ''}
${action}<p class="note">${T('pf_private', { company: p.company })}</p></div>`);
}

export function profilePagesRouter(): Router {
  const r = express.Router();
  const fail = (res: express.Response, s: Exclude<Awaited<ReturnType<typeof openProfile>>, { kind: 'ok' }>) => {
    if (s.kind === 'missing') res.status(404).type('html').send(notice('en', 'pf_missing'));
    else res.status(410).type('html').send(notice(s.lang, s.kind === 'expired' ? 'pf_expired' : 'pf_gone'));
  };

  r.get('/p/:token', async (req, res) => {
    headers(res);
    const s = await openProfile(req.params.token, { markOpened: true });
    if (s.kind !== 'ok') return fail(res, s);
    res.type('html').send(page(s.page, { justAsked: req.query.asked === '1' }));
  });

  r.post('/p/:token/ask', async (req, res) => {
    headers(res);
    const a = await askContact(req.params.token);
    if (a.kind === 'asked' || a.kind === 'already') { res.redirect(303, `/p/${req.params.token}${a.kind === 'asked' ? '?asked=1' : ''}`); return; }
    const s = await openProfile(req.params.token);
    if (s.kind !== 'ok') return fail(res, s);
    res.status(a.kind === 'limit' ? 429 : 410).type('html').send(page(s.page, { error: t(s.page.lang, a.kind === 'limit' ? 'hire_ask_limit' : 'pf_gone', { n: ASKS_PER_DAY, name: s.page.seeker.name }) }));
  });

  r.get('/p/:token/photo', async (req, res) => {
    headers(res);
    const s = await openProfile(req.params.token);
    const file = s.kind === 'ok' ? await profilePhotoOf(s.page.seeker.id) : undefined;
    if (!file) { res.sendStatus(404); return; }
    res.sendFile(path.join(filesDir(), file));
  });
  return r;
}
