// Ask AI: a button in the corner of every page that opens a small pop-up for quick questions. It opens on what needs
// someone now and shows one answer at a time (no long chat). It answers from the records and links to the right page.
import { api, el, icon, PAGES } from './app.js';

const IDEAS = ['How is this week going?', 'Who should we recruit next?', 'Is anyone waiting for an answer?', 'How many workers do we have?', 'What did the AI cost?'];
const past = []; // the last few questions, so "and last week?" is understood; gone when the dashboard closes
let shown; // the question and answer on screen
let now;   // what needs someone now
let busy = false;

/** Numbers stand out, so an answer can be read at a glance. */
const rich = (line) => line.split(/(\$?\b\d+(?:[.,]\d+)*\b%?(?! days\b))/).map((x, i) => (i % 2 ? el('b', {}, x) : x)).filter(Boolean);
/** Plain text to paragraphs, lists and (from the records) small headings. */
const words = (x) => x.a.split(/\n{2,}/).map((part) => {
  const lines = part.split('\n').map((l) => l.trim()).filter(Boolean), out = [];
  let list;
  lines.forEach((l, i) => {
    if (/^[•\-–]\s/.test(l)) { if (!list) { list = el('ul'); out.push(list); } list.append(el('li', {}, rich(l.replace(/^[•\-–]\s+/, '')))); return; }
    list = undefined;
    const head = lines.length > 1 && i === 0 && (l.endsWith(':') || (x.by === 'records' && !/[.\d]/.test(l)));
    out.push(head ? el('h4', {}, l.replace(/:$/, '')) : el('p', {}, rich(l)));
  });
  return el('div', { class: 'askw-part' }, out);
});

const btn = el('button', { type: 'button', class: 'askw-btn', 'aria-label': 'Ask AI', 'aria-expanded': 'false', 'aria-controls': 'askPanel', onclick: () => open() }, icon('ask'), el('span', {}, 'Ask AI'));
const back = el('button', { type: 'button', class: 'askw-back', onclick: () => { shown = undefined; past.length = 0; draw(); load(); text.focus(); } }, 'Start again');
const view = el('div', { class: 'askw-view', 'aria-live': 'polite' });
const text = el('textarea', { rows: '1', maxlength: '400', placeholder: 'Ask a quick question', 'aria-label': 'Your question' });
const go = el('button', { class: 'askw-go', type: 'submit', 'aria-label': 'Ask' }, icon('send'));
const form = el('form', { class: 'askw-bar', onsubmit: (e) => { e.preventDefault(); ask(text.value); } }, text, go);
const panel = el('section', { class: 'askw', id: 'askPanel', role: 'dialog', 'aria-label': 'Ask AI', hidden: '' },
  el('header', {}, icon('ask'), el('b', {}, 'Ask AI'), back, el('button', { type: 'button', class: 'askw-x', 'aria-label': 'Close', onclick: () => close() }, icon('x'))),
  view, form);

const fit = () => { text.style.height = 'auto'; text.style.height = `${Math.min(text.scrollHeight, 96)}px`; go.disabled = busy || !text.value.trim(); };
const ideas = (n) => el('div', { class: 'askw-ideas' }, IDEAS.filter((q) => q !== shown?.q && !past.some((p) => p.q === q)).slice(0, n).map((q) => el('button', { type: 'button', onclick: () => ask(q) }, q)));
const link = (id) => { const p = PAGES.find((x) => x.id === id); return p && el('a', { href: `#${p.id}`, onclick: () => close(false) }, icon(p.id), `Open ${p.label}`); };
const waiting = (label) => el('div', { class: 'askw-wait', role: 'status', 'aria-label': label }, el('i'), el('i'), el('i'));

function draw() {
  back.hidden = !shown;
  view.replaceChildren(...(shown
    ? [el('h3', {}, shown.q), shown.a ? el('div', { class: 'askw-answer' }, words(shown)) : waiting('Looking at the records'),
      shown.a && shown.pages?.length ? el('div', { class: 'askw-links' }, shown.pages.slice(0, 2).map(link)) : null, shown.a ? ideas(2) : null]
    : !now ? [waiting('Loading')]
      : [el('h3', {}, now.todo.length ? 'What needs you now' : 'Nothing is waiting for you'),
        now.todo.length ? el('div', { class: 'askw-todo' }, now.todo.map((x) => el('a', { href: `#${x.page}`, onclick: () => close(false) }, icon(x.page), el('span', {}, x.text), icon('chev', 'i askw-chev')))) : null,
        ideas(3), now.ai ? null : el('p', { class: 'askw-note' }, 'The AI is off, so answers come straight from the records.')]).filter(Boolean));
  view.scrollTop = 0;
  fit();
}
async function load() { try { now = await api('/admin/api/assistant'); } catch { now ??= { ai: true, todo: [] }; } if (!shown) draw(); }

async function ask(q) {
  if (!q.trim() || busy) return;
  const was = shown;
  busy = true; shown = { q: q.trim() }; text.value = ''; draw();
  try {
    const r = await api('/admin/api/assistant', { question: shown.q, before: past.slice(-3) });
    Object.assign(shown, { a: r.text, pages: r.pages, by: r.by }); past.push({ q: shown.q, a: r.text });
  } catch { text.value = shown.q; shown = was; } // the message in the corner says why; the words stay in the box
  finally { busy = false; draw(); }
}

function open() {
  panel.hidden = false; btn.hidden = true; btn.setAttribute('aria-expanded', 'true');
  draw(); if (!shown) load();
  text.focus({ preventScroll: true });
}
function close(focus = true) {
  panel.hidden = true; btn.hidden = false; btn.setAttribute('aria-expanded', 'false');
  if (focus) btn.focus({ preventScroll: true });
}

export function setup() {
  text.addEventListener('input', fit);
  text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); } });
  panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  document.body.append(btn, panel);
}
