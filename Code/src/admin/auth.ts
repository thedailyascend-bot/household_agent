// Admin sign-in (Phase 10). Every local route except /login needs a signed-in admin: the dashboard, the
// simulator, the clock (time-skip triggers deletion), the live event stream, photos and the test checkout.
// There is no bypass flag and no "open when no admin exists": create the first admin with
//   npm run admin -- add <name>
// The legal log names the admin who acted (admin:<name>).
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { audit } from '../audit.js';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { fromRoot } from '../paths.js';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
const COOKIE = 'hh_session';
const SESSION_HOURS = 12;
const REMEMBER_DAYS = 30; // "Remember me" on the sign-in page
const MAX_FAILS = 5;
const LOCK_MINUTES = 15;

const als = new AsyncLocalStorage<{ name: string }>();
/** The signed-in admin for the current request, as the legal log records it. Never guessed. */
export function currentAdmin(): string {
  const a = als.getStore();
  if (!a) throw new Error('No signed-in admin for this action');
  return `admin:${a.name}`;
}

// Real time (not the app clock): a time-skip must not expire or extend sessions and lockouts.
const realNow = () => new Date();

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
async function checkPassword(pw: string, stored: string): Promise<boolean> {
  const [kind, saltHex, hashHex] = stored.split('$');
  if (kind !== 'scrypt' || !saltHex || !hashHex) return false;
  const got = await scrypt(pw, Buffer.from(saltHex, 'hex'), 64);
  const want = Buffer.from(hashHex, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

export function passwordProblem(pw: string): string | undefined {
  if (pw.length < 12) return 'Use at least 12 characters.';
  if (/^(.)\1+$/.test(pw)) return 'That password is too simple.';
  return undefined;
}

/** Used by the setup script (owner types the password) and by tests (generated throwaway passwords). */
export async function createAdmin(name: string, password: string, phone?: string): Promise<void> {
  const problem = passwordProblem(password);
  if (problem) throw new Error(problem);
  const db = await getDb();
  await db.query('insert into admins (name, password_hash, phone, created_at) values ($1, $2, $3, $4)',
    [name.toLowerCase(), await hashPassword(password), phone ?? null, realNow()]);
  await audit({ actor: 'system', action: 'admin.created', subjectRef: `admin:${name.toLowerCase()}` });
}

const tokenHash = (t: string) => createHash('sha256').update(t).digest('hex');
/** The live site is HTTPS only, so its cookie is never sent over plain HTTP. Localhost stays plain HTTP. */
const secure = () => (config.serverless ? '; Secure' : '');
const readCookie = (req: Request) => (req.get('cookie') ?? '').split(';').map((c) => c.trim().split('=')).find(([k]) => k === COOKIE)?.[1];

async function sessionAdmin(req: Request): Promise<{ name: string } | undefined> {
  const tok = readCookie(req);
  if (!tok) return undefined;
  const db = await getDb();
  return (await db.query<{ name: string }>(
    `select a.name from admin_sessions s join admins a on a.id = s.admin_id
     where s.token_hash = $1 and s.expires_at > $2 and a.disabled_at is null`, [tokenHash(tok), realNow()])).rows[0];
}

// Failed sign-ins per name: 5 in 15 minutes locks that name for 15 minutes (kept in memory).
const fails = new Map<string, number[]>();
const recentFails = (name: string) => (fails.get(name) ?? []).filter((t) => t > Date.now() - LOCK_MINUTES * 60_000);

/** Asks the signed-in admin for their own password again, before an action that cannot be taken back.
 *  Returns what is wrong, or undefined. Wrong tries count toward the same lock as the sign-in page. */
export async function passwordRefused(password: unknown): Promise<{ status: 403 | 429; error: string } | undefined> {
  const name = currentAdmin().slice('admin:'.length);
  if (recentFails(name).length >= MAX_FAILS) return { status: 429, error: `Too many wrong passwords. Try again in ${LOCK_MINUTES} minutes.` };
  if (typeof password !== 'string' || !password) return { status: 403, error: 'Enter your password to confirm.' };
  const a = (await (await getDb()).query<{ password_hash: string }>('select password_hash from admins where name = $1 and disabled_at is null', [name])).rows[0];
  if (a && await checkPassword(password, a.password_hash)) { fails.delete(name); return undefined; }
  fails.set(name, [...recentFails(name), Date.now()]);
  await audit({ actor: `admin:${name}`, action: 'admin.password_check_failed' });
  return { status: 403, error: 'Wrong password. Try again.' };
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
// Product name on the sign-in page. Placeholder until the brand is chosen: change it here.
const BRAND = 'Brand Name';
const page = (msg = '', noAdmins = false) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><title>Sign in · ${BRAND}</title><link rel="icon" type="image/png" href="/brand/favicon.png">
<style>*{box-sizing:border-box}
[hidden]{display:none!important}
:root{--font:"Inter","InterVariable","Segoe UI Variable Text","Segoe UI",system-ui,-apple-system,sans-serif;--ink:#141414;--muted:#4a4a4a;--faint:#616161;--line:#e7e5df;
--ring:0 0 0 1px rgba(0,0,0,.07),0 2px 20px rgba(0,0,0,.03),0 5px 20px rgba(0,0,0,.03);--field:0 0 0 1px rgba(0,0,0,.12),0 2px 3px -1px rgba(0,0,0,.04),0 3px 4px -1.5px rgba(0,0,0,.04);
--card:0 0 2px rgba(0,0,0,.24),0 2px 12px rgba(0,0,0,.02),0 4px 16px rgba(0,0,0,.02),0 4px 48px rgba(0,0,0,.02)}
html,body{height:100%}
body{margin:0;font:400 13px/20px var(--font);letter-spacing:-.01em;color:var(--ink);background:#0a0a0a;-webkit-font-smoothing:antialiased;padding:4px}
.panel{min-height:calc(100vh - 8px);min-height:calc(100dvh - 8px);background:#faf9f6;border-radius:16px;display:flex;overflow:hidden}
/* left: the form */
.side{flex:1;display:flex;flex-direction:column;padding:28px 40px}
.legal{justify-content:center}
.brand{display:flex;align-items:center;gap:10px;font-weight:600;font-size:14px;letter-spacing:-.02em}
.logo{width:32px;height:32px;border-radius:8px;flex:none;display:block}
.brand small{display:block;font-weight:400;font-size:12px;line-height:16px;color:var(--faint);letter-spacing:0}
form{width:100%;max-width:360px;margin:auto;padding:40px 0}
.eyebrow{display:inline-flex;align-items:center;gap:6px;height:20px;padding:1px 8px;border-radius:8px;background:rgba(0,0,0,.05);color:var(--muted);font-size:12px;font-weight:500;line-height:18px}
.eyebrow i{width:6px;height:6px;border-radius:50%;background:linear-gradient(135deg,#ff9a4d,#f2287f 55%,#9b3cf0)}
h1{font-size:28px;line-height:36px;font-weight:600;letter-spacing:-.03em;margin:14px 0 6px}
p.s{margin:0 0 28px;color:var(--muted);font-size:14px}
label.f{display:grid;gap:6px;font-weight:500;margin-top:16px}
label.f input{width:100%;height:40px;padding:0 12px;font-size:14px!important;font:inherit;font-weight:400;color:var(--ink);border:0;border-radius:12px;background:#fff;box-shadow:var(--field);transition:box-shadow .12s}
label.f input::placeholder{color:#8a8a8a}
label.f input:hover{box-shadow:0 0 0 1px rgba(0,0,0,.22),0 2px 3px -1px rgba(0,0,0,.04)}
label.f input:focus{outline:none;box-shadow:0 0 0 1px #c03ca8,0 0 0 3px rgba(214,48,160,.16)}
.pw{position:relative}.pw input{padding-right:64px!important}
.eye{position:absolute;right:6px;bottom:6px;height:28px;padding:0 10px;border:0;border-radius:9999px;background:none;font:500 12px/16px var(--font);color:var(--muted);cursor:pointer}
.eye:hover{background:#f1f1f1;color:var(--ink)}
.row{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:16px}
.chk{display:flex;align-items:center;gap:8px;color:var(--muted);cursor:pointer;user-select:none}
.chk input{appearance:none;width:16px;height:16px;margin:0;border-radius:5px;background:#fff;box-shadow:var(--field);display:grid;place-items:center;cursor:pointer}
.chk input:checked{background:#101010;box-shadow:none}
.chk input:checked::after{content:"";width:4px;height:8px;border:solid #fff;border-width:0 2px 2px 0;transform:translateY(-1px) rotate(45deg)}
.link{border:0;background:none;padding:0;font:500 13px/20px var(--font);color:#7a26c9;cursor:pointer}
.link:hover{text-decoration:underline}
.go{margin-top:24px;width:100%;height:44px;border:0;border-radius:9999px;color:#fff;font:500 14px/20px var(--font);cursor:pointer;
 background:#101010 radial-gradient(50% 50% at 50% 0%,rgba(255,255,255,.2),rgba(255,255,255,0));
 box-shadow:0 1px .5px -.5px rgba(0,0,0,.13),0 1px 2px -.5px rgba(0,0,0,.13),0 4px 6px -2px rgba(0,0,0,.13),inset 0 0 4px 1px #101010;transition:background-color .12s,transform .05s}
.go:hover{background-color:#2a2a2a}.go:active{transform:translateY(.5px)}.go:disabled{opacity:.6;cursor:default}
.chk input:focus-visible,.link:focus-visible,.go:focus-visible,.eye:focus-visible{outline:2px solid #c0249a;outline-offset:2px}
.note{margin-top:16px;padding:10px 12px;border-radius:12px;font-size:13px;line-height:19px;display:flex;gap:8px}
.note svg{width:16px;height:16px;flex:none;margin-top:2px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round}
.m{color:#8e0b21;background:#fff0f0;box-shadow:inset 0 0 0 1px #fedad9}
.n{color:#5e4200;background:#fff1e3;margin:0 0 8px}
.h{color:#002c38;background:#d2f6fe}
code{background:rgba(0,0,0,.06);padding:1px 5px;border-radius:6px;font:12px ui-monospace,Consolas,monospace;word-break:break-word}
.legal{display:flex;align-items:center;gap:6px;color:var(--faint);font-size:12px}
.legal svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
.alt{margin-top:20px;text-align:center;color:var(--faint)}
@media (max-width:600px){.side{padding:24px}}
form>*{animation:rise .42s cubic-bezier(.2,.8,.2,1) both}
form>*:nth-child(2){animation-delay:.04s}form>*:nth-child(3){animation-delay:.08s}form>*:nth-child(4){animation-delay:.12s}form>*:nth-child(5){animation-delay:.16s}form>*:nth-child(6){animation-delay:.2s}form>*:nth-child(7){animation-delay:.24s}form>*:nth-child(8){animation-delay:.28s}form>*:nth-child(n+9){animation-delay:.32s}
@keyframes rise{from{opacity:0;transform:translateY(10px)}}
.brand,.legal{animation:fade .5s ease-out both}@keyframes fade{from{opacity:0}}
.note.m{animation:shake .4s cubic-bezier(.36,.07,.19,.97) both}
@keyframes shake{10%,90%{transform:translateX(-1px)}20%,80%{transform:translateX(2px)}30%,50%,70%{transform:translateX(-4px)}40%,60%{transform:translateX(4px)}}
.note.h:not([hidden]){animation:rise .25s cubic-bezier(.2,.8,.2,1)}
.go{display:flex;align-items:center;justify-content:center;gap:8px}
.go .spin{width:14px;height:14px;border-radius:50%;border:2px solid rgba(255,255,255,.35);border-top-color:#fff;animation:spin .7s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.go:active:not(:disabled){transform:scale(.98)}
.chk input{transition:background-color .15s,box-shadow .15s}.chk input:checked::after{animation:pop .25s cubic-bezier(.34,1.56,.64,1)}
@keyframes pop{from{transform:translateY(-1px) rotate(45deg) scale(0)}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}}
@media (max-width:420px){h1{font-size:24px;line-height:32px}}
/* Large screens: the form on the left, what the dashboard is for on the right (Dec 2026) */
.side{min-width:0}
.show{display:none}
@media (min-width:1000px){
.side{flex:1 1 50%;padding:28px 48px}
.show{display:flex;flex:1 1 50%;max-width:760px;margin:8px;border-radius:12px;padding:48px;color:#f4f4f2;position:relative;overflow:hidden;
 background:radial-gradient(110% 75% at 100% 0%,rgba(242,40,127,.32) 0%,rgba(242,40,127,0) 60%),radial-gradient(90% 70% at 0% 100%,rgba(155,60,240,.30) 0%,rgba(155,60,240,0) 60%),radial-gradient(60% 50% at 10% 0%,rgba(255,170,80,.14) 0%,rgba(255,170,80,0) 60%),#0b0b0d}
.show-in{margin:auto 0;max-width:460px;display:grid;gap:28px}
.show .eyebrow{justify-self:start;background:rgba(255,255,255,.1);color:#d9d9d6}
.show .eyebrow i{background:#25d366}
.show h2{margin:0;font-size:30px;line-height:38px;font-weight:600;letter-spacing:-.03em}
.feat{list-style:none;margin:0;padding:0;display:grid;gap:16px}
.feat li{display:flex;gap:12px;align-items:flex-start;color:#b9b9b5;font-size:14px;line-height:20px}
.feat b{display:block;color:#fff;font-weight:500}
.feat .fi{width:32px;height:32px;border-radius:10px;background:rgba(255,255,255,.08);display:grid;place-items:center;flex:none}
.feat svg{width:16px;height:16px;fill:none;stroke:#fff;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}
.demo{background:#efeae2;border-radius:16px;padding:16px;display:grid;gap:8px;color:#111b21;font-size:13.5px;line-height:19px;box-shadow:0 20px 50px rgba(0,0,0,.35)}
.demo .cap{font-size:11px;color:#667781;text-transform:uppercase;letter-spacing:.06em;font-weight:600}
.bub{max-width:82%;padding:7px 10px;border-radius:10px;box-shadow:0 1px .5px rgba(11,20,26,.13)}
.bub.me{justify-self:end;background:#d9fdd3;border-top-right-radius:2px}
.bub.ag{background:#fff;border-top-left-radius:2px}
.bub .btn{display:block;margin:8px -10px -7px;padding:8px;border-top:1px solid #e9edef;text-align:center;color:#027eb5;font-weight:500}
.show-in>*{animation:rise .5s cubic-bezier(.2,.8,.2,1) both}.show-in>*:nth-child(2){animation-delay:.06s}.show-in>*:nth-child(3){animation-delay:.12s}.show-in>*:nth-child(4){animation-delay:.18s}
}
/* Phones: 16px text so the browser does not zoom into the boxes; bigger tap targets */
@media (max-width:600px){label.f input{height:46px;font-size:16px!important}.go{height:48px;font-size:15px}.chk input{width:20px;height:20px}.row{flex-wrap:wrap}form{padding:28px 0}.legal{text-align:center;justify-content:center}}
/* Touch screens (phones and tablets): 16px text in boxes so iOS does not zoom in, finger-sized controls */
@media (pointer:coarse){label.f input{height:46px;font-size:16px!important}.go{height:48px}.eye{height:36px;bottom:5px}.chk{min-height:44px}.chk input{width:20px;height:20px}.link{min-height:44px;padding:0 4px}}</style></head><body>
<div class="panel">
<div class="side">
<div class="brand"><img class="logo" src="/brand/logo.png" alt="" width="32" height="32"><span>${BRAND}<small>Admin dashboard</small></span></div>
<form method="post" action="/login">
<span class="eyebrow"><i></i>Team sign-in</span>
<h1>Welcome back</h1><p class="s">Sign in to see requests, members and chats as they happen.</p>
${noAdmins ? '<div class="note n">No admin exists yet. Stop the server, then in the <code>Code</code> folder run <code>npm run admin -- add yourname</code> and type a password.</div>' : ''}
${msg ? `<div class="note m" role="alert"><svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.5"/><path d="M8 4.8v3.6M8 11h.01"/></svg><span>${esc(msg)}</span></div>` : ''}
<label class="f">Name<input name="name" autocomplete="username" placeholder="e.g. priya" autocapitalize="none" spellcheck="false" required autofocus></label>
<label class="f pw">Password<input id="pw" name="password" type="password" autocomplete="current-password" placeholder="Your password" required><button class="eye" type="button" id="eye" aria-label="Show password">Show</button></label>
<div class="row"><label class="chk"><input type="checkbox" name="remember" value="1">Remember me for ${REMEMBER_DAYS} days</label>
<button class="link" type="button" id="forgot" aria-expanded="false" aria-controls="help">Forgot password?</button></div>
<div class="note h" id="help" hidden><span>Passwords are reset on the computer running the agent. In the <code>Code</code> folder run <code>npm run admin -- reset yourname</code>, or ask the owner.</span></div>
<button class="go" id="go">Sign in</button>
<div class="alt">New to the team? Ask the owner to add you.</div>
</form>
<div class="legal"><svg viewBox="0 0 16 16"><path d="M8 1.8 3 3.8v3.6c0 3.1 2.1 5.7 5 6.8 2.9-1.1 5-3.7 5-6.8V3.8Z"/><path d="m6 8 1.5 1.5L10.5 6.5"/></svg>Every sign-in and action is recorded in the legal log.</div>
</div>
<aside class="show" aria-hidden="true"><div class="show-in">
<span class="eyebrow"><i></i>Your WhatsApp agent</span>
<h2>Every request, member and chat, as it happens.</h2>
<ul class="feat">
<li><span class="fi"><svg viewBox="0 0 16 16"><rect x="2.5" y="2" width="11" height="12" rx="2"/><path d="M5.5 5.5h5M5.5 8h5M5.5 10.5h3"/></svg></span><span><b>Live requests</b>Who was asked, who said yes and who got the job.</span></li>
<li><span class="fi"><svg viewBox="0 0 16 16"><path d="M8 1.8 13 4v3.6c0 3-2.1 5.4-5 6.6-2.9-1.2-5-3.6-5-6.6V4z"/><path d="m5.8 8 1.6 1.6L10.4 6.5"/></svg></span><span><b>ID checks</b>New workers, shops and brokers are checked before they get customers.</span></li>
<li><span class="fi"><svg viewBox="0 0 16 16"><path d="M4 1.5h5.5L12.5 4.5v10H4z"/><path d="M9.5 1.5v3h3M6.5 8h4M6.5 10.5h4"/></svg></span><span><b>Safety and legal log</b>Reports, appeals and every action on personal data, on record.</span></li>
</ul>
<div class="demo"><span class="cap">Example chat</span>
<div class="bub me">Need a plumber in Ambattur today</div>
<div class="bub ag">A verified plumber 1.2 km away is free today. Agree the price with them directly.<span class="btn">Choose</span></div>
</div>
</div></aside>
</div>
<script>
const pw=document.getElementById('pw'),eye=document.getElementById('eye');
eye.onclick=()=>{const s=pw.type==='password';pw.type=s?'text':'password';eye.textContent=s?'Hide':'Show';eye.setAttribute('aria-label',s?'Hide password':'Show password');pw.focus()};
const fb=document.getElementById('forgot'),help=document.getElementById('help');
fb.onclick=()=>{help.hidden=!help.hidden;fb.setAttribute('aria-expanded',String(!help.hidden))};
document.querySelector('form').addEventListener('submit',()=>{const g=document.getElementById('go');g.disabled=true;g.innerHTML='<span class="spin"></span>Signing in…'});
</script></body></html>`;

export function authRouter(): Router {
  const r = express.Router();
  // The logo and tab icon: shown on the sign-in page too, so open without signing in (pictures only).
  r.use('/brand', express.static(fromRoot('public', 'brand'), { index: false, maxAge: '1h' }));
  const anyAdmins = async () => (await (await getDb()).query('select 1 from admins where disabled_at is null limit 1')).rows.length > 0;

  r.get('/login', async (_req, res) => { res.send(page('', !(await anyAdmins()))); });

  r.post('/login', express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
    const name = String(req.body?.name ?? '').trim().toLowerCase();
    const password = String(req.body?.password ?? '');
    if (recentFails(name).length >= MAX_FAILS) { res.status(429).send(page(`Too many attempts. Try again in ${LOCK_MINUTES} minutes.`)); return; }
    const db = await getDb();
    const a = (await db.query<{ id: number; password_hash: string }>('select id, password_hash from admins where name = $1 and disabled_at is null', [name])).rows[0];
    if (!a || !(await checkPassword(password, a.password_hash))) {
      fails.set(name, [...recentFails(name), Date.now()]);
      // The typed name is recorded only if it is a real admin (a password typed into the name box must not be kept).
      await audit({ actor: 'system', action: 'admin.login_failed', subjectRef: a ? `admin:${name}` : 'unknown-name' });
      res.status(401).send(page('Wrong name or password.', !(await anyAdmins())));
      return;
    }
    fails.delete(name);
    const token = randomBytes(32).toString('hex');
    const now = realNow();
    const hours = req.body?.remember === '1' ? REMEMBER_DAYS * 24 : SESSION_HOURS;
    await db.query('insert into admin_sessions (token_hash, admin_id, created_at, expires_at) values ($1, $2, $3, $4)',
      [tokenHash(token), a.id, now, new Date(now.getTime() + hours * 3600_000)]);
    await audit({ actor: `admin:${name}`, action: 'admin.login', data: { hours } });
    res.set('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${hours * 3600}${secure()}`);
    res.redirect(303, '/admin');
  });

  r.post('/logout', async (req, res) => {
    const tok = readCookie(req);
    if (tok) await (await getDb()).query('delete from admin_sessions where token_hash = $1', [tokenHash(tok)]);
    res.set('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure()}`);
    res.redirect(303, '/login');
  });
  return r;
}

/** Every route after this needs a signed-in admin. Pages redirect to /login; APIs, events and files get 401. */
export async function requireAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  const admin = await sessionAdmin(req);
  if (!admin) {
    const wantsPage = req.method === 'GET' && (req.path === '/' || req.path === '/admin' || req.path === '/sim') ;
    if (wantsPage) { res.redirect(303, '/login'); return; }
    res.status(401).json({ error: 'Sign in first' });
    return;
  }
  als.run({ name: admin.name }, () => next());
}

export async function whoAmI(req: Request): Promise<string | undefined> {
  return (await sessionAdmin(req))?.name;
}
