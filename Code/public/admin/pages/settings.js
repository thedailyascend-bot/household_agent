// Settings, laid out like a store admin's settings: a section menu on the left, cards on the right.
// Business values and keys are editable (saved to Code\.env, applied at once); secrets are write-only.
// Rules that live in code (safety, matching, deletion) stay read-only and say where they are set.
import { api, el, fmtTime, icon, tag, toast, updateClock, ask, scrollPanelTo } from '../app.js';
import { aiUsageSection } from './ai-usage.js';

const SKIPS = [['+3 min', 3], ['+10 min', 10], ['+1 hour', 60], ['+24 hours', 1440], ['+7 days', 10080], ['+30 days', 43200], ['+60 days', 86400]];
let root;
let dirty = {};          // KEY -> new value (strings); a secret set to '' means remove it
let inputs = {};         // KEY -> { get, reset, setError }
let fields = {};         // KEY -> field description from the server (label, value, secret)
let saveBar;

// ---------- unsaved-changes bar ----------
function updateBar() {
  const n = Object.keys(dirty).length;
  saveBar.hidden = !n;
  saveBar.querySelector('.sb-msg').textContent = n === 1 ? 'Unsaved change' : `${n} unsaved changes`;
}
function markDirty(key, value, original) {
  if (value === original) delete dirty[key]; else dirty[key] = value;
  inputs[key]?.setError('');
  updateBar();
}
/** Popup listing every change (old → new; secrets only say set/removed) before anything is written. */
function reviewChanges() {
  const show = (v) => (v ? v : el('span', { class: 'muted' }, '(empty)'));
  const rows = Object.entries(dirty).map(([k, v]) => {
    const f = fields[k] ?? { label: k };
    const now = f.secret ? (v ? 'New value (hidden)' : el('span', { class: 'bad-t' }, 'Will be removed'))
      : f.kind === 'onoff' ? (v === 'off' ? 'Off' : 'On')
      : el('span', {}, f.value ? [el('s', {}, f.value), ' → '] : null, show(v));
    return el('div', {}, el('dt', {}, f.label), el('dd', {}, now));
  });
  const n = rows.length;
  return ask({
    title: `Save ${n} change${n === 1 ? '' : 's'}?`,
    body: el('div', { class: 'stack' }, el('dl', { class: 'changes' }, rows),
      el('p', { class: 'muted small' }, 'Written to the settings file and applied at once, no restart needed. The legal log records which settings changed, never their values.')),
    ok: 'Save changes',
  });
}

async function save() {
  if (!await reviewChanges()) return;
  const btn = saveBar.querySelector('button.primary');
  btn.disabled = true; btn.textContent = 'Saving…';
  try {
    const r = await fetch('/admin/api/settings/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values: dirty }) });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) { location.href = '/login'; return; }
    if (!r.ok) {
      for (const [k, p] of Object.entries(j.problems ?? {})) inputs[k]?.setError(p);
      const first = Object.keys(j.problems ?? {})[0];
      if (first) inputs[first]?.focus?.();
      toast(j.error || 'Could not save.', 'bad');
      return;
    }
    toast(j.saved.length ? `Saved ${j.saved.length} setting${j.saved.length === 1 ? '' : 's'}. Applied now, no restart needed.` : 'Nothing changed.', 'ok');
    dirty = {};
    await draw();
  } finally {
    btn.disabled = false; btn.textContent = 'Save';
  }
}
function discard() {
  dirty = {};
  Object.values(inputs).forEach((i) => i.reset());
  updateBar();
}

// ---------- fields ----------
/** Checks one value with the server's own rules (nothing is saved) and shows the result beside the field. */
async function checkField(key, value, setError, wrap) {
  try {
    const r = await fetch('/admin/api/settings/check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values: { [key]: value } }) });
    const j = await r.json();
    const p = j.problems?.[key] ?? '';
    setError(p);
    wrap.classList.toggle('is-ok', !p && key in dirty);
  } catch { /* offline: the save will check again */ }
}
function field(f) {
  fields[f.key] = f;
  const err = el('div', { class: 'f-err', hidden: true });
  const setError = (m) => { err.textContent = m; err.hidden = !m; wrap.classList.toggle('has-err', !!m); };
  const help = f.help ? el('div', { class: 'f-help' }, f.help) : null;
  let control, reset, focus;

  if (f.secret) {
    // write-only: show whether it is set; Replace reveals an empty box, Remove clears it
    const state = el('span', {}, f.isSet ? tag('Set', 'real') : tag('Not set'));
    const box = el('input', { id: `f-${f.key}`, type: 'password', autocomplete: 'new-password', placeholder: f.isSet ? 'Paste the new value' : 'Paste the value', hidden: f.isSet, spellcheck: 'false' });
    const replace = el('button', { type: 'button', class: 'small', hidden: !f.isSet, onclick: () => { box.hidden = false; replace.hidden = true; remove.hidden = true; cancel.hidden = false; box.focus(); } }, 'Replace');
    const remove = el('button', { type: 'button', class: 'small danger', hidden: !f.isSet, onclick: () => { state.replaceChildren(tag('Will be removed', 'failed')); remove.hidden = true; replace.hidden = true; cancel.hidden = false; markDirty(f.key, '', null); } }, 'Remove');
    const cancel = el('button', { type: 'button', class: 'small', hidden: true, onclick: () => reset() }, 'Cancel');
    box.addEventListener('input', () => (box.value.trim() ? markDirty(f.key, box.value.trim(), null) : (delete dirty[f.key], updateBar())));
    reset = () => {
      box.value = ''; box.hidden = f.isSet; replace.hidden = !f.isSet; remove.hidden = !f.isSet; cancel.hidden = true;
      state.replaceChildren(f.isSet ? tag('Set', 'real') : tag('Not set')); setError('');
    };
    focus = () => { if (box.hidden) replace.click(); else box.focus(); };
    control = el('div', { class: 'secret' }, el('div', { class: 'row' }, state, replace, remove, cancel), box);
  } else if (f.kind === 'onoff') {
    const cb = el('input', { id: `f-${f.key}`, type: 'checkbox', role: 'switch' });
    cb.checked = f.value !== 'off';
    const label = el('span', {}, cb.checked ? 'On' : 'Off');
    cb.addEventListener('change', () => { label.textContent = cb.checked ? 'On' : 'Off'; markDirty(f.key, cb.checked ? 'on' : 'off', f.value); });
    reset = () => { cb.checked = f.value !== 'off'; label.textContent = cb.checked ? 'On' : 'Off'; setError(''); };
    focus = () => cb.focus();
    control = el('label', { class: 'switch' }, cb, el('span', { class: 'track' }), label);
  } else {
    const type = { email: 'email', url: 'url', date: 'date' }[f.kind] ?? 'text';
    const inp = f.kind === 'textarea'
      ? el('textarea', { id: `f-${f.key}`, rows: 2, placeholder: f.placeholder ?? '' })
      : el('input', { id: `f-${f.key}`, type, placeholder: f.placeholder ?? '', spellcheck: f.kind === 'email' || f.kind === 'url' ? 'false' : null });
    inp.value = f.value ?? '';
    inp.addEventListener('input', () => {
      const hadErr = wrap.classList.contains('has-err') || inp.t != null;
      markDirty(f.key, inp.value.trim(), f.value ?? '');
      // once a field shows a problem, re-check as they type so the message clears the moment it is fixed
      if (hadErr) { clearTimeout(inp.t); inp.t = setTimeout(() => checkField(f.key, inp.value, setError, wrap), 350); }
      else wrap.classList.remove('is-ok');
    });
    inp.addEventListener('blur', () => { if (f.key in dirty) checkField(f.key, inp.value, setError, wrap); });
    reset = () => { inp.value = f.value ?? ''; setError(''); wrap.classList.remove('is-ok'); inp.t = null; };
    focus = () => inp.focus();
    control = inp;
  }
  const wrap = el('div', { class: `f${f.kind === 'textarea' || f.secret ? ' wide' : ''}` },
    el('label', { class: 'f-label', for: `f-${f.key}` }, f.label, f.secret ? el('span', { class: 'lock', title: 'Write-only: the saved value is never shown' }, icon('safety')) : null),
    control, err, help);
  inputs[f.key] = { reset, setError, focus };
  return wrap;
}

function section(id, title, description, ...body) {
  return el('section', { class: 'set-sec', id: `set-${id}` },
    el('div', { class: 'set-head' }, el('h2', {}, title), description ? el('p', {}, description) : null),
    ...body);
}

// ---------- read-only cards ----------
const kv = (pairs, cls = 'kv') => el('div', { class: cls }, pairs.flatMap(([k, v]) => [el('div', {}, k), el('div', {}, v)]));
const codeNote = (where) => el('p', { class: 'f-help', style: 'margin:12px 0 0' }, icon('info'), ` Set in code: ${where}. Changing these is a code change, on purpose.`);

async function draw() {
  const [s, e] = await Promise.all([api('/admin/api/settings'), api('/admin/api/settings/edit')]);
  inputs = {};
  dirty = {};
  const result = el('div', { class: 'f-help' });
  const sec = (id) => e.sections.find((x) => x.id === id);
  const editCard = (id, extra) => {
    const x = sec(id);
    return section(id, x.title, x.description, el('div', { class: 'card' }, el('div', { class: 'form-grid' }, x.fields.map(field)), extra ?? null));
  };
  const status = (v) => tag(v, v.startsWith('not') ? 'pending' : 'real');

  const menu = [
    ['business', 'Business details', 'overview'], ['company', 'Company and website', 'shops'], ['privacy', 'Privacy', 'safety'],
    ['whatsapp', 'WhatsApp', 'chats'], ['ai', 'AI key', 'info'], ['aiuse', 'AI usage and limits', 'stats'], ['payments', 'Payments', 'billing'], ['advanced', 'Advanced', 'settings'],
    null,
    ['clock', 'Clock and time-skip', 'timers'], ['rules', 'Rules (in code)', 'audit'],
  ];

  root.replaceChildren(el('div', { class: 'settings' },
    el('nav', { class: 'set-nav', 'aria-label': 'Settings sections' }, menu.map((m) => (m
      ? el('a', { href: `#settings`, 'data-sec': m[0], onclick: (ev) => { ev.preventDefault(); goTo(m[0], false); } }, icon(m[2]), m[1])
      : el('div', { class: 'set-nav-sep' })))),
    el('div', { class: 'set-body' },
      e.demo ? el('div', { class: 'note warn', style: 'margin-bottom:20px' }, 'Demo server: saving here changes the same Code\\.env the real server uses.') : null,
      editCard('business'),
      editCard('company', el('p', { class: 'f-help', style: 'margin:12px 0 0' }, s.website.missing.length ? `Still missing for the website: ${s.website.missing.join(', ')}. ` : 'Website details complete. ',
        el('a', { href: s.website.preview, target: '_blank' }, 'Preview the website ↗'))),
      editCard('privacy', kv([['Privacy policy page', s.privacy.privacyPolicyUrl ?? el('span', { class: 'muted' }, 'no address yet (set the website address)')], ['Tamil policy page', s.privacy.privacyPolicyUrlTa ?? el('span', { class: 'muted' }, 'no address yet (set the website address)')], ['Consent notice version', s.privacy.consentVersion]], 'kv small ro')),
      editCard('whatsapp', kv([['Status', status(s.integrations.whatsapp)]], 'kv small ro')),
      editCard('ai', kv([['Status', status(s.integrations.ai)]], 'kv small ro')),
      section('aiuse', 'AI usage and limits', 'What the AI (Haiku only) costs, and the limits it must stay within. Over a limit, the chat keeps working without AI.', aiUsageSection()),
      editCard('payments', kv([['Status', status(s.integrations.payments)], ['Billing master switch', s.billingEnabled ? tag('ON', 'failed') : tag('off (free period)')]], 'kv small ro')),
      editCard('advanced', kv([['PDF printer found', s.property.pdfBrowser === 'found' ? tag('found', 'real') : tag('not found at this path', 'failed')], ['Database', s.database], ['Settings file', el('code', {}, e.envFile)]], 'kv small ro')),

      section('clock', 'Clock and time-skip', 'For demos: move the app clock forward and run every timer that falls due.',
        el('div', { class: 'card' },
          el('p', { style: 'margin-top:0' }, 'App time: ', el('b', {}, fmtTime(s.clock.now)), s.clock.offsetMs ? el('span', { class: 'muted' }, ` (${(s.clock.offsetMs / 86400000).toFixed(2)} days ahead of real time)`) : ''),
          el('div', { class: 'row' }, SKIPS.map(([label, minutes]) => el('button', { onclick: async () => {
            const r = await api('/admin/api/clock/skip', { minutes });
            updateClock(r);
            result.textContent = `Moved ${label}. ${r.jobsRun} timer(s) ran.`;
            setTimeout(draw, 800);
          } }, label))),
          result,
          el('p', { class: 'f-help', style: 'margin-bottom:0' }, 'It only moves forward. Real WhatsApp phones keep Meta\'s real 24-hour window.'))),

      section('rules', 'Rules (in code)', 'How matching, safety, reports and deletion work. Shown so you can check them; they are not dashboard settings.',
        el('div', { class: 'card' }, el('h3', { style: 'margin-top:0' }, 'Matching'),
          kv([['People asked per round', `${s.matching.perRound} (2 highest ranked + 1 new member)`], ['Rounds', `up to ${s.matching.maxRounds}, ${s.matching.roundMinutes} minutes each`],
            ['Customer\'s choice', `${s.matching.pickMinutes} minutes from the first "Available", then the highest ranked is picked`], ['Search radius', `${s.matching.radiusKm} km`], ['"New" member', `fewer than ${s.matching.newMemberJobs} matched jobs`]], 'kv small'),
          codeNote('src/services/engine.ts')),
        el('div', { class: 'card' }, el('h3', { style: 'margin-top:0' }, 'Safety and score'),
          kv([['Score', `rating ${s.safety.score.weights.rating} + reliability ${s.safety.score.weights.reliability} + recency ${s.safety.score.weights.recency} + response ${s.safety.score.weights.response} (workers), minus confirmed reports. Change the weights on the Stats page.`],
            ['Points per confirmed report', `minor −${s.safety.rules.points.minor}, major −${s.safety.rules.points.major} + strike, critical −${s.safety.rules.points.critical}`],
            ['Strikes', `${s.safety.rules.strikesToSuspend} in ${s.safety.rules.strikeDays} days, from ${s.safety.rules.distinctReporters}+ different customers → paused ${s.safety.rules.suspendDays} days`],
            ['Critical', `paused at once; a person reviews within ${s.safety.rules.criticalReviewHours} h`], ['Appeals', `answered by a person within ${s.safety.rules.appealHours} h, with a reason`],
            ['No-show', `first = minor; again within ${s.safety.rules.noShowRepeatDays} days = major`],
            ['Inactivity', `recency falls after ${s.safety.score.inactiveDays} days, reaches 0 at ${s.safety.score.zeroAtDays}`]], 'kv small'),
          codeNote('src/safety/rules.ts')),
        el('div', { class: 'card' }, el('h3', { style: 'margin-top:0' }, 'Monthly report estimates'),
          kv([['Estimated value per job', Object.entries(s.reports.jobValue).map(([k, v]) => `${k} ₹${v}`).join(' · ')],
            ['Per shop customer / broker lead', `₹${s.reports.shopReferral} margin · ₹${s.reports.brokerLead} per lead`], ['Property listings live for', `${s.property.listingDays} days`]], 'kv small'),
          codeNote('src/reports/rates.ts')),
        el('div', { class: 'card' }, el('h3', { style: 'margin-top:0' }, 'Automatic deletion'),
          kv(Object.entries({
            unconsentedDays: 'Never answered the privacy notice', idPhotosAfterDecisionDays: 'ID and selfie photos, after the decision',
            draftRegistrationDays: 'Unfinished registrations', rejectedApplicationDays: 'Rejected applications, after the decision',
            messagesDays: 'Chat messages', inactiveContactDays: 'Inactive people (everything)', endedListingsDays: 'Closed or expired property listings',
          }).map(([k, label]) => [label, `${s.privacy.retentionDays[k]} days`]), 'kv small'),
          codeNote('src/privacy/policy.ts · runs daily at 2 am India time'))),
    )));
  updateBar();
  spyMenu();
  showOnPhone(section1);
  if (window.pageSub) goTo(window.pageSub);
}

/** Scroll to a section, e.g. from a Home link '#settings/whatsapp'. */
export function goTo(sec, flash = true) {
  const t = sec && document.getElementById(`set-${sec}`);
  if (t) showOnPhone(sec);
  if (t && phone.matches) { scrollTo({ top: 0 }); return; }
  if (t) { scrollPanelTo(t); if (flash) t.querySelector('.card')?.animate([{ boxShadow: '0 0 0 3px rgba(0,91,211,.35)' }, { boxShadow: '0 0 0 0 rgba(0,91,211,0)' }], { duration: 1400 }); }
}

// Phones show one section at a time (admin.css), picked from the row of names on top; all ten together were a very long page.
const phone = matchMedia('(max-width: 560px)');
let section1 = 'business';
function showOnPhone(sec) {
  section1 = sec;
  root.querySelectorAll('.set-sec').forEach((s) => s.classList.toggle('cur', s.id === `set-${sec}`));
  if (!phone.matches) return;
  const nav = root.querySelector('.set-nav');
  nav.querySelectorAll('a').forEach((a) => { const on = a.dataset.sec === sec; a.classList.toggle('on', on); if (on) nav.scrollTo({ left: a.offsetLeft - nav.offsetLeft - (nav.clientWidth - a.offsetWidth) / 2 }); });
}

/** Highlights the menu entry for the section in view. */
function spyMenu() {
  const main = document.getElementById('main');
  const links = [...root.querySelectorAll('.set-nav a')];
  const onScroll = () => {
    if (!root.isConnected || (links[0] && !links[0].isConnected)) { main.removeEventListener('scroll', onScroll); removeEventListener('scroll', onScroll); return; }
    if (phone.matches) return;
    let cur = links[0];
    for (const a of links) { const sct = document.getElementById(`set-${a.dataset.sec}`); if (sct && sct.getBoundingClientRect().top < 140) cur = a; }
    links.forEach((a) => a.classList.toggle('on', a === cur));
  };
  main.addEventListener('scroll', onScroll, { passive: true });
  addEventListener('scroll', onScroll, { passive: true }); // phones and portrait tablets scroll the page, not the panel
  onScroll();
}

export async function render(el_, tools) {
  root = el_;
  // Unsaved-changes bar (sits over the top bar, like a store admin's contextual save bar)
  saveBar?.remove();
  saveBar = el('div', { class: 'savebar', hidden: true },
    icon('alert'), el('span', { class: 'sb-msg' }, 'Unsaved changes'), el('span', { class: 'spacer' }),
    el('button', { onclick: discard }, 'Discard'), el('button', { class: 'primary', onclick: save }, 'Save'));
  document.getElementById('topbar').append(saveBar);
  window.addEventListener('hashchange', () => { if (location.hash !== '#settings') saveBar?.remove(); }, { once: true });
  window.onbeforeunload = () => (Object.keys(dirty).length && root.isConnected ? true : null);
  tools.append(el('a', { href: '/sim', target: '_blank' }, 'Open simulator ↗'));
  await draw();
}
