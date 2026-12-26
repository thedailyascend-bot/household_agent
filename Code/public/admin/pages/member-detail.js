// Shared member view (used by the verification queue and the members page). Opening it is logged.
import { api, el, fmtPhone, fmtTime, tag, toast, refreshCounts, ask } from '../app.js';

export const ROLE = { worker: 'Worker', shop: 'Shop', broker: 'Property broker', owner: 'House owner', job_seeker: 'Job seeker', employer: 'Company (hiring)' };
const DOC = { coi: 'Certificate of Incorporation (COI)', pan: 'Company PAN', tan: 'TAN', msme: 'MSME / Udyam certificate', gstin: 'GST certificate (GSTIN)' };
export const STATUS = { pending_review: 'Waiting for review', verified: 'ID Verified', rejected: 'Rejected', suspended: 'Paused', draft: 'Draft' };
export const statusTag = (s) => tag(STATUS[s] ?? s, `st ${s === 'verified' ? 'real' : s === 'pending_review' ? 'pending' : s === 'rejected' || s === 'suspended' ? 'failed' : ''}`);
const ID_DOC = { aadhaar_masked: 'Masked Aadhaar', voter_id: 'Voter ID', driving_licence: 'Driving licence', pan: 'PAN card', passport: 'Passport', aadhaar_via_digilocker: 'Aadhaar via DigiLocker' };
const REASON = {
  photo_unclear: 'ID photo not clear', name_mismatch: 'Name does not match the ID', selfie_mismatch: 'Selfie does not match the ID photo',
  under_18: 'Under 18 per the ID', unmasked_aadhaar: 'Aadhaar number not masked (photo deleted at once)', duplicate: 'Already registered under another number',
  company_docs_invalid: 'Company certificates missing, unclear or not matching the company', other: 'Other',
};
const MATCH = { match: ['names match', 'real'], partial: ['names partly match (initials or a missing word)', 'pending'], mismatch: ['names do NOT match', 'failed'] };

/** Renders the member into box. onDecided is called after approve/reject. */
export async function showMember(box, id, onDecided) {
  const d = await api(`/admin/api/members/${id}`);
  const m = d.member;
  const kv = (pairs) => el('div', { class: 'kv small' }, pairs.filter(([, v]) => v != null && v !== '').flatMap(([k, v]) => [el('div', {}, k), el('div', {}, v)]));
  // the member's own profile photo (what customers see), with Remove for an unsuitable one
  const profile = m.profile_photo ? el('figure', {},
    el('a', { href: `/admin/api/members/${m.id}/profile-photo`, target: '_blank' }, el('img', { src: `/admin/api/members/${m.id}/profile-photo`, alt: 'profile photo' })),
    el('figcaption', {}, 'Profile photo (customers see this)', el('div', {}, el('button', { class: 'small', onclick: async () => {
      if (!(await ask({ title: 'Remove this profile photo?', body: 'Customers will no longer see it. The member can send a new one with PHOTO. This is logged.', ok: 'Remove' }))) return;
      try { await api(`/admin/api/members/${m.id}/profile-photo/remove`, {}); toast('Profile photo removed', 'ok'); showMember(box, id, onDecided); } catch (e) { toast(e.message, 'bad'); }
    } }, 'Remove')))) : null;
  const photos = el('div', { class: 'photos' }, profile, ...(d.files.length ? d.files.map((f) => el('figure', {},
    el('a', { href: `/admin/api/members/${m.id}/files/${f.id}`, target: '_blank' }, f.pdf
      ? el('div', { class: 'pdf-file' }, '📄 PDF', el('div', { class: 'small' }, 'Open in a new tab'))
      : el('img', { src: `/admin/api/members/${m.id}/files/${f.id}`, alt: f.kind })),
    el('figcaption', {}, { id_photo: 'ID photo', selfie: `Selfie (should show ${m.liveness_code} fingers)`, signboard: 'Shop signboard', company_doc: DOC[f.doc_type] ?? 'Company certificate', trade_proof: 'Proof for another work' }[f.kind],
      f.delete_after ? el('div', { class: 'muted' }, `auto-deletes ${fmtTime(f.delete_after)}`) : null)))
    : [el('div', { class: 'muted small' }, 'No ID photos (deleted on schedule after the decision, or none sent).')]));

  const warnings = [
    m.id_method === 'digilocker_mock' ? 'Checked with the DEMO DigiLocker stand-in: re-verify at launch.' : null,
    d.checks.ageFromBirthYear != null && d.checks.ageFromBirthYear < 19 ? `Says born ${m.birth_year}: confirm 18+ on the ID.` : null,
    d.sameIdentity.length ? `Same name and birth year is registered under another number (${d.sameIdentity.map((x) => `${ROLE[x.role]}, ${STATUS[x.status]}`).join('; ')}).` : null,
    d.otherRoles.length ? `This number also has: ${d.otherRoles.map((x) => `${ROLE[x.role]} as "${x.full_name}" (${STATUS[x.status]})`).join('; ')}.` : null,
  ].filter(Boolean);

  const parts = [
    el('div', { class: 'card' },
      el('h2', {}, m.full_name || '(no name)', ' ', statusTag(m.status)),
      kv([
        ['Joining as', ROLE[m.role]], [m.role === 'employer' ? 'Company' : 'Business', m.business_name], ['Work / shop type', m.category],
        ['Other work', d.trades?.length ? d.trades.map((x) => `${x.name_en}${x.status === 'pending' ? ' (waiting for a check in Worker support)' : ''}`).join(', ') : ''],
        ['Jobs wanted', d.jobRoles?.length ? d.jobRoles.join(', ') : ''], ['Experience', m.role === 'job_seeker' || m.experience_years != null ? `${m.experience_years ?? 0} years` : ''],
        ['About', m.about], ['Looking for work', m.role === 'job_seeker' ? (m.open_to_work ? 'Yes' : 'No (paused)') : ''],
        ['Certificates', m.role === 'employer' ? `${new Set(d.files.filter((f) => f.kind === 'company_doc').map((f) => f.doc_type)).size} of 2 needed` : ''],
        ['Phone', `${fmtPhone(m.phone)} (${m.channel === 'whatsapp' ? 'real WhatsApp' : 'simulated'})`],
        ['Born', m.birth_year ? `${m.birth_year} (about ${d.checks.ageFromBirthYear})` : ''],
        ['Location', m.lat != null ? el('a', { href: `https://www.openstreetmap.org/?mlat=${m.lat}&mlon=${m.lng}#map=16/${m.lat}/${m.lng}`, target: '_blank' }, m.location_name || `${(+m.lat).toFixed(4)}, ${(+m.lng).toFixed(4)}`) : ''],
        ['Reference', m.reference_phone ? `${m.reference_name}, ${fmtPhone(m.reference_phone)}` : ''],
        ['ID check', m.id_method === 'manual' ? `Photo of ${ID_DOC[m.id_doc_type] ?? m.id_doc_type}` : m.id_method ? `${m.id_method === 'digilocker_mock' ? 'DEMO DigiLocker' : 'DigiLocker'}: name "${m.id_name}", ref ${m.id_provider_ref}` : ''],
        ['Name match', m.name_match ? tag(MATCH[m.name_match][0], MATCH[m.name_match][1]) : ''],
        ['Submitted', m.submitted_at ? fmtTime(m.submitted_at) : ''],
        ['Decision', m.reviewed_at ? `${fmtTime(m.reviewed_at)} by ${m.reviewed_by}${m.decision_reason ? `: ${m.decision_reason}` : ''}` : ''],
        ['Log reference', el('a', { href: '#audit', onclick: () => sessionStorage.setItem('auditSubject', m.ref) }, m.ref)],
      ]),
      warnings.length ? el('ul', { class: 'warn-list' }, warnings.map((w) => el('li', {}, w))) : null),
    el('div', { class: 'card' }, el('h2', {}, 'Photos'), photos),
  ];
  if (d.score) {
    const s = d.score;
    const bar = (label, v, max) => el('div', { class: 'meter' }, el('span', {}, label),
      el('div', { class: 'track' }, el('span', { style: `width:${Math.max(0, Math.min(100, max ? (v / max) * 100 : 0))}%` })), el('span', { class: 'v' }, `${v} / ${max}`));
    parts.push(el('div', { class: 'card' },
      el('h2', {}, 'Score ', el('span', { class: 'tag real' }, s.isNew ? `NEW · ${s.total}` : String(s.total))),
      el('p', { class: 'muted small' }, s.isNew
        ? `New member (${s.matchedJobs} of 10 ${m.role === 'broker' ? 'leads' : 'jobs'}): starts at the category average (${s.categoryAverage}) and moves to their own score ${m.role === 'broker' ? 'lead by lead' : 'job by job'}. No stars are shown yet.`
        : `${s.matchedJobs} jobs${s.averageStars ? ` · average ${s.averageStars} ★` : ''}`),
      ...(() => {
        const L = m.role === 'broker' ? ['Customer stars', 'Called the customer', 'Recent activity', 'Customers helped']
          : m.role === 'shop' ? ['Customer stars', 'Had the item', 'Recent activity', 'Quick replies'] : ['Customer stars', 'Finished jobs', 'Recent activity', 'Quick replies'];
        const w = s.weights ?? { rating: 35, reliability: 30, recency: 20, response: 15 };
        return [bar(L[0], s.parts.rating, w.rating), bar(L[1], s.parts.reliability, w.reliability), bar(L[2], s.parts.recency, w.recency), bar(L[3], s.parts.response, w.response)];
      })(),
      el('div', { class: 'kv small' }, el('div', {}, 'Confirmed reports / point losses'), el('div', {}, s.minus ? `−${s.minus}` : '0'))));
  }
  if (d.safety) {
    const sf = d.safety;
    const suspended = m.status === 'suspended';
    const reasons = { three_strikes: '3 strikes in 90 days', critical_report: 'critical report: a person must review', admin: 'paused by the team' };
    parts.push(el('div', { class: 'card' },
      el('h2', {}, 'Safety'),
      suspended ? el('p', {}, tag('PAUSED', 'failed'), ` ${reasons[sf.suspension.reason] ?? ''}${sf.suspension.until ? ` · until ${fmtTime(sf.suspension.until)}` : ''}`) : null,
      el('p', { class: 'small' }, `Strikes: ${sf.strikes.filter((x) => x.status === 'active' && new Date(x.expires_at) > new Date(window.appNow)).length} active in 90 days · `,
        `${sf.reports.length} report(s) · `, el('a', { href: '#safety' }, 'open Safety & appeals')),
      sf.reports.length ? el('table', {}, el('tbody', {}, sf.reports.map((r) => el('tr', {},
        el('td', {}, fmtTime(r.created_at)), el('td', {}, `${r.level}: ${r.reason}`), el('td', {}, r.status), el('td', {}, r.points ? `−${r.points}` : ''))))) : null,
      el('p', {}, suspended
        ? el('button', { onclick: async () => { if (!await ask({ title: `Lift the pause on ${m.full_name}?`, body: 'They are restored in full and can be sent customers again straight away.', ok: 'Lift pause' })) return; await api(`/admin/api/safety/members/${m.id}/lift`, {}); showMember(box, id, onDecided); refreshCounts();
          toast(`${m.full_name} is active again.`, 'ok', 5000, { label: 'Undo', run: async () => { await api(`/admin/api/safety/members/${m.id}/suspend`, {}); showMember(box, id, onDecided); toast(`${m.full_name} is paused again.`); } }); } }, 'Lift pause')
        : m.status === 'verified' ? el('button', { onclick: async () => { if (!await ask({ title: `Pause ${m.full_name}?`, body: 'They get no customer requests until someone on the team lifts the pause. This is recorded in the legal log.', ok: 'Pause member', danger: true })) return; await api(`/admin/api/safety/members/${m.id}/suspend`, {}); showMember(box, id, onDecided); refreshCounts();
          toast(`${m.full_name} is paused. They get no requests.`, 'ok', 5000, { label: 'Undo', run: async () => { await api(`/admin/api/safety/members/${m.id}/lift`, {}); showMember(box, id, onDecided); toast(`${m.full_name} is active again.`); } }); } }, 'Pause member') : null)));
  }
  if (d.penalties?.length) {
    parts.push(el('div', { class: 'card' },
      el('h2', {}, 'Point losses'),
      el('p', { class: 'muted small' }, 'A customer said the item was not in stock after the shop tapped Available. One complaint never removes anyone; reverse it if the customer was wrong.'),
      el('table', {}, el('tbody', {}, d.penalties.map((p) => el('tr', {},
        el('td', {}, fmtTime(p.created_at)), el('td', {}, p.item ?? ''), el('td', {}, `-${p.points}`),
        el('td', {}, p.status === 'active'
          ? el('button', { onclick: async () => { if (!await ask({ title: 'Reverse this point loss?', body: `The ${p.points} points come back to ${m.full_name}'s score. Do this when the customer was wrong.`, ok: 'Reverse' })) return; await api(`/admin/api/penalties/${p.id}/reverse`, {}); showMember(box, id, onDecided); } }, 'Reverse')
          : tag(`reversed by ${p.reversed_by}`))))))));
  }
  if (d.autoCheck) {
    const a = d.autoCheck, bad = a.rules.filter((r) => !r.ok);
    parts.splice(2, 0, el('div', { class: 'card' },
      el('h2', {}, 'Automatic check ', tag(a.outcome === 'approved' ? 'approved' : a.outcome === 'again' ? 'asked for a new photo' : 'sent to a person', a.outcome === 'approved' ? 'real' : 'pending')),
      a.reason === 'spot_check' ? el('p', { class: 'small' }, 'Everything passed. This one is a spot check: please look with fresh eyes.')
        : bad.length ? el('ul', { class: 'warn-list' }, bad.map((r) => el('li', {}, `Not passed: ${r.text}`))) : null,
      a.rules.some((r) => r.ok) ? el('details', {}, el('summary', {}, `${a.rules.filter((r) => r.ok).length} rules passed`), el('ul', { class: 'small' }, a.rules.filter((r) => r.ok).map((r) => el('li', {}, r.text)))) : null,
      el('p', { class: 'muted small' }, `Checked ${fmtTime(a.created_at)}. The AI can be wrong: decide from the photos.`)));
  }
  // Waiting applications: the decision sits right under the photos it depends on.
  // onDecided returns true when the page moved on itself (the popup opened the next applicant).
  if (m.status === 'pending_review') parts.splice(2, 0, decisionForm(m, d.reasons, d.files, d.autoCheck?.id_name, () => { if (!onDecided?.()) showMember(box, id, onDecided); }));
  box.replaceChildren(...parts);
}

function decisionForm(m, reasons, files, readName, done) {
  const company = m.role === 'employer';
  const docCount = new Set(files.filter((f) => f.kind === 'company_doc').map((f) => f.doc_type)).size;
  const docs = el('input', { type: 'checkbox' });
  const idName = el('input', { type: 'text', placeholder: 'Name exactly as on the ID', value: m.id_name ?? '' });
  const readNote = readName ? el('p', { class: 'small muted' }, `The AI read "${readName}". Check it on the card and type it yourself.`) : null;
  const age = el('input', { type: 'checkbox' });
  const note = el('input', { type: 'text', placeholder: 'Internal note (needed to override a name mismatch)' });
  const reason = el('select', {}, el('option', { value: '' }, 'Choose a reason…'), reasons.map((r) => el('option', { value: r }, REASON[r])));
  const manual = m.id_method === 'manual';
  const told = (d) => (d === 'sent' ? 'The member has been told on WhatsApp.' : `The message to the member was NOT delivered (${d}). Contact them another way.`);
  const approveBtn = el('button', { class: 'primary' }, 'Approve: ID Verified');
  const rejectBtn = el('button', { class: 'danger' }, 'Reject');
  // a greyed-out button always says what it is waiting for
  const approveWhy = el('p', { class: 'why', 'aria-live': 'polite' });
  const rejectWhy = el('p', { class: 'why', 'aria-live': 'polite' });
  const check = () => {
    const need = [manual && !idName.value.trim() && 'type the name on the ID', !age.checked && 'tick "18 or older"',
      company && docCount < 2 && 'the company must send at least 2 certificates (reject with that reason)', company && !docs.checked && 'tick "certificates checked"'].filter(Boolean);
    approveBtn.disabled = need.length > 0;
    approveWhy.textContent = need.length ? `To approve, ${need.join(' and ')}.` : '';
    rejectBtn.disabled = !reason.value;
    rejectWhy.textContent = reason.value ? '' : 'To reject, choose the reason the member will be told.';
  };
  [idName, note].forEach((i) => i.addEventListener('input', check));
  age.addEventListener('change', check);
  docs.addEventListener('change', check);
  reason.addEventListener('change', check);
  check();
  approveBtn.addEventListener('click', async () => {
    const name = manual ? idName.value.trim() : m.id_name;
    if (!await ask({ title: `Approve ${m.full_name}?`, body: el('div', { class: 'stack' }, el('p', {}, `They become ID Verified and can be sent customers. Name on the ID: "${name}".`), el('p', { class: 'muted small' }, 'They are told on WhatsApp.')), ok: 'Approve' })) return;
    approveBtn.disabled = true;
    try {
      const r = await api(`/admin/api/members/${m.id}/decision`, { decision: 'approve', idName: idName.value, ageConfirmed: age.checked, docsChecked: docs.checked, note: note.value });
      toast(`${m.full_name} is now ID Verified (names: ${r.nameMatch}).
${told(r.delivery)}`, r.delivery === 'sent' ? 'ok' : 'bad');
      refreshCounts();
      done();
    } catch { check(); }
  });
  rejectBtn.addEventListener('click', async () => {
    if (!await ask({ title: `Reject ${m.full_name}?`, body: el('div', { class: 'stack' }, el('p', {}, 'They are told on WhatsApp:'), el('blockquote', {}, REASON[reason.value]), el('p', { class: 'muted small' }, 'They can register again after fixing it.')), ok: 'Reject', danger: true })) return;
    rejectBtn.disabled = true;
    try {
      const r = await api(`/admin/api/members/${m.id}/decision`, { decision: 'reject', reasonCode: reason.value, note: note.value });
      toast(`Rejected.
${told(r.delivery)}`, r.delivery === 'sent' ? '' : 'bad');
      refreshCounts();
      done();
    } catch { check(); }
  });
  return el('div', { class: 'card decision' },
    el('h2', {}, 'Decision'),
    el('p', { class: 'note' }, company
      ? 'Open each certificate: the company name must match on all of them and on what they typed (GSTIN and Udyam can be checked on the government sites). Then compare the selfie with the ID photo of the person registering.'
      : 'Compare the selfie with the ID photo. WhatsApp cannot prove a photo is live, so check the finger count. Never write the ID number anywhere.'),
    el('div', { class: 'choices' },
      el('div', { class: 'choice' },
        el('h3', {}, 'Approve'),
        manual ? el('label', { class: 'field' }, el('span', {}, 'Name on the ID'), idName, readNote) : el('p', { class: 'small' }, `Name from the identity check: ${m.id_name}`),
        el('label', { class: 'check field' }, age, '18 or older per the ID'),
        company ? el('label', { class: 'check field' }, docs, `Certificates checked: valid and in the company's name (${docCount} sent)`) : null,
        el('label', { class: 'field' }, el('span', {}, 'Note (optional)'), note),
        approveBtn, approveWhy),
      el('div', { class: 'choice' },
        el('h3', {}, 'Reject'),
        el('label', { class: 'field' }, el('span', {}, 'Reason (the member is told)'), reason),
        el('p', { class: 'small muted' }, 'They can register again after fixing it.'),
        rejectBtn, rejectWhy)));
}
