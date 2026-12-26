// Members who do well hear it: when a customer confirms the shop had the items or the job went well, and when
// they rate it 4 or 5 stars. A short positive note (a template: it may come after the 24-hour window), and a
// line in the member's memory. Warnings go only on a real report (see services/shops.ts and safety/reports.ts).
import { getDb } from '../db/index.js';
import { t, type Lang } from '../i18n.js';
import { remember } from '../memory.js';
import { send } from '../messaging/outbox.js';
import { templateMessage } from '../messaging/templates.js';
import { oneLine } from '../services/understand.js';

export async function praise(requestId: number, kind: 'confirmed' | 'rated', stars = 0): Promise<void> {
  if (kind === 'rated' && stars < 4) return; // only good news here
  const db = await getDb();
  const r = (await db.query<any>(
    `select r.module, r.description, c.name_en, c.name_ta, m.phone, k.lang from requests r
     join members m on m.id = r.assigned_member_id join contacts k on k.phone = m.phone
     left join categories c on c.id = r.category_id where r.id = $1`, [requestId])).rows[0];
  if (!r) return;
  const lang: Lang = r.lang;
  const item = r.description ? oneLine(r.description, 80) : lang === 'ta' ? r.name_ta : r.name_en;
  const text = kind === 'rated' ? t(lang, 'praise_stars', { stars, item })
    : t(lang, r.module === 'shop' ? 'praise_had_it' : 'praise_done', { item, category: (lang === 'ta' ? r.name_ta : r.name_en) ?? '' });
  await send(r.phone, templateMessage('member_praise', lang, [text]), { unasked: true });
  await remember(r.phone, kind === 'rated' ? `A customer gave them ${stars} stars.`
    : r.module === 'shop' ? 'A customer confirmed they had the items.' : 'A customer confirmed their job went well.');
}
