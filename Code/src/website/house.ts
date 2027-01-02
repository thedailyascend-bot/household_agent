// The private house page a search link opens (property/links.ts). Served on the WEBHOOK app, the public
// port, like the website pages: a seeker's phone opens it without any sign-in. It shows the photos and the
// details (area only, never the pin), and "Choose this house" -> confirm -> the lister's contact.
// No cookies, no scripts, hidden from search engines, never cached.
import path from 'node:path';
import { roughly, spotName } from '../services/nearby.js';
import express, { type Response, type Router } from 'express';
import { filesDir } from '../config.js';
import { t, type Lang, type TextKey } from '../i18n.js';
import { chooseByLink, chosenContact, linkPhoto, openLink, type HousePage } from '../property/links.js';
import { ENQUIRIES_PER_DAY, formatPrice, titleOf } from '../property/listings.js';
import { BADGE } from '../privacy/policy.js';

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const dist = (m: number) => (m < 1000 ? `${Math.max(50, Math.round(m / 50) * 50)} m` : `${(m / 1000).toFixed(1)} km`);

export function headers(res: Response): void {
  res.set({
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store',
  });
}

const CSS = `*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f3f4f2;color:#1d2321}
main{max-width:560px;margin:0 auto;background:#fff;min-height:100vh}
.photos{display:flex;overflow-x:auto;scroll-snap-type:x mandatory;gap:4px;background:#e9ecea}
.photos img{flex:0 0 100%;width:100%;aspect-ratio:4/3;object-fit:cover;scroll-snap-align:start}
.nophoto{padding:48px 16px;text-align:center;color:#69736f;background:#e9ecea}
.body{padding:16px 18px 28px}.pid{color:#69736f;font-size:14px}h1{font-size:22px;margin:2px 0 6px}h2{font-size:17px;margin:18px 0 0}
.price{font-size:20px;font-weight:600;color:#0b6b4f}.facts{list-style:none;padding:0;margin:14px 0;border-top:1px solid #e4e7e5}
.facts li{display:flex;justify-content:space-between;gap:12px;padding:9px 0;border-bottom:1px solid #e4e7e5}.facts b{font-weight:500;color:#69736f}
.badge{display:inline-block;font-size:13px;background:#e3f4ec;color:#0b6b4f;border-radius:99px;padding:2px 10px}
.desc{white-space:pre-wrap;margin:12px 0}.note{color:#69736f;font-size:14px}
.box{border:1px solid #cfe3d9;background:#f2faf6;border-radius:12px;padding:14px 16px;margin:16px 0}
.btn{display:block;width:100%;text-align:center;border:0;border-radius:10px;padding:14px;font:600 16px system-ui,sans-serif;background:#0b6b4f;color:#fff;text-decoration:none;cursor:pointer}
.btn.ghost{background:#fff;color:#0b6b4f;border:1px solid #0b6b4f;margin-top:8px}
.tel{font-size:22px;font-weight:600;color:#0b6b4f;text-decoration:none}.warn{background:#fff6e5;border-color:#f0d9a8}`;

export function shell(lang: Lang, title: string, body: string): string {
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title><style>${CSS}</style></head><body><main>${body}</main></body></html>`;
}

export function notice(lang: Lang, key: TextKey, vars: Record<string, string> = {}): string {
  return shell(lang, t(lang, key, vars), `<div class="body"><div class="box warn">${esc(t(lang, key, vars))}</div></div>`);
}

function page(p: HousePage, extra: { confirm?: boolean; contact?: { name: string; phone: string; role: string; delivered: boolean }; error?: string }): string {
  const { lang, listing: l } = p;
  const T = (k: TextKey, v: Record<string, string | number> = {}) => esc(t(lang, k, v));
  const title = titleOf(l, lang);
  const by = t(lang, l.role === 'broker' ? 'by_broker' : 'by_owner');
  const photos = l.photos
    ? `<div class="photos">${Array.from({ length: l.photos }, (_, i) => `<img src="/h/${p.token}/photo/${i}" alt="${T('h_photo', { n: i + 1 })}">`).join('')}</div>`
    : `<div class="nophoto">${T('h_no_photos')}</div>`;
  const facts = [
    [t(lang, l.purpose === 'rent' ? 'h_rent' : 'h_price'), formatPrice(l.price, l.purpose, lang)],
    l.sizeSqft ? [t(lang, 'h_size'), `${l.sizeSqft.toLocaleString('en-IN')} sq ft`] : null,
    [t(lang, 'h_area'), l.area ?? '-'],
    p.distanceM !== null ? [t(lang, 'h_distance'), dist(p.distanceM)] : null,
    [t(lang, 'h_listed_by'), `${by} · ${BADGE}`],
  ].filter(Boolean).map((f) => `<li><b>${esc(f![0])}</b><span>${esc(f![1])}</span></li>`).join('');
  const near = p.near.length ? `<h2>${T('h_nearby')}</h2><ul class="facts">${p.near.map((x) => `<li><span>${esc(spotName(x.spot, lang))}</span><b>${esc(roughly(x.m, lang))}</b></li>`).join('')}</ul><p class="note">${T('h_nearby_note')}</p>` : '';
  let action: string;
  if (extra.contact) {
    const c = extra.contact;
    action = `${p.ended ? `<div class="box warn">${T('h_ended')}</div>` : ''}<div class="box"><b>${T('h_chosen')}</b><p>${esc(c.name)} (${esc(t(lang, c.role === 'broker' ? 'by_broker' : 'by_owner'))}, ${BADGE})<br>
<a class="tel" href="tel:${esc(c.phone.replace(/\s/g, ''))}">📞 ${esc(c.phone)}</a></p>
<p class="note">${T(c.delivered ? 'h_call' : 'h_call_failed')}</p></div>`;
  } else if (extra.confirm) {
    action = `<div class="box"><b>${T('h_confirm_q', { pid: l.propertyId })}</b><p class="note">${T('h_choose_explain', { by })}</p>
<form method="post" action="/h/${p.token}/choose"><button class="btn" type="submit">${T('h_confirm_yes')}</button></form>
<a class="btn ghost" href="/h/${p.token}">${T('h_back')}</a></div>`;
  } else {
    action = `${extra.error ? `<div class="box warn">${esc(extra.error)}</div>` : ''}
<a class="btn" href="/h/${p.token}?choose=1">${T('h_choose')}</a><p class="note">${T('h_choose_explain', { by })}</p>`;
  }
  return shell(lang, `${l.propertyId} · ${title}`, `${photos}<div class="body">
<div class="pid">${esc(l.propertyId)} · <span class="badge">${esc(BADGE)}</span></div>
<h1>${esc(title)}</h1><div class="price">${esc(formatPrice(l.price, l.purpose, lang))}</div>
<ul class="facts">${facts}</ul>${l.description ? `<p class="desc">${esc(l.description)}</p>` : ''}${near}
${action}<p class="note">${T('h_private')}</p></div>`);
}

export function housePagesRouter(): Router {
  const r = express.Router();

  r.get('/h/:token', async (req, res) => {
    headers(res);
    const s = await openLink(req.params.token, { markOpened: true });
    if (s.kind === 'missing') { res.status(404).type('html').send(notice('en', 'h_missing')); return; }
    if (s.kind === 'expired') { res.status(410).type('html').send(notice(s.lang, 'h_expired')); return; }
    if (s.kind === 'gone') { res.status(410).type('html').send(notice(s.lang, 'h_gone', { pid: s.propertyId })); return; }
    if (s.page.chosen) { // chosen before: the contact again (no second alert to the lister, not counted again)
      const contact = await chosenContact(s.page);
      if (contact) { res.type('html').send(page(s.page, { contact })); return; }
    }
    res.type('html').send(page(s.page, { confirm: req.query.choose === '1' }));
  });

  r.post('/h/:token/choose', async (req, res) => {
    headers(res);
    const c = await chooseByLink(req.params.token);
    if (c.kind === 'ok') { res.redirect(303, `/h/${req.params.token}`); return; } // the page now shows the contact
    const s = await openLink(req.params.token);
    if (s.kind === 'missing') { res.status(404).type('html').send(notice('en', 'h_missing')); return; }
    if (s.kind === 'expired') { res.status(410).type('html').send(notice(s.lang, 'h_expired')); return; }
    if (s.kind === 'gone') { res.status(410).type('html').send(notice(s.lang, 'h_gone', { pid: s.propertyId })); return; }
    if (c.kind === 'gone') { res.status(410).type('html').send(notice(s.page.lang, 'h_gone', { pid: s.page.listing.propertyId })); return; }
    const error = c.kind === 'limit' ? t(s.page.lang, 'h_limit', { n: ENQUIRIES_PER_DAY }) : t(s.page.lang, 'h_own');
    res.status(c.kind === 'limit' ? 429 : 409).type('html').send(page(s.page, { error }));
  });

  r.get('/h/:token/photo/:n', async (req, res) => {
    headers(res);
    const n = Number(req.params.n);
    const file = Number.isInteger(n) && n >= 0 && n < 10 ? await linkPhoto(req.params.token, n) : undefined;
    if (!file) { res.sendStatus(404); return; }
    res.sendFile(path.join(filesDir(), path.basename(file)));
  });
  return r;
}
