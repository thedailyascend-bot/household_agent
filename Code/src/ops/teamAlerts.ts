// Things the team should look at, shown on the dashboard's Home page (and once per item as a WhatsApp alert
// to admins who set a phone): server errors, messages that failed to send, and nobody free for a job type
// in one area (where to recruit). Codes and counts only: no names, numbers or message text.
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { alertAdmins } from '../admin/alerts.js';

export type TeamAlertKind = 'error' | 'send_failed' | 'no_supply' | 'backup_failed' | 'taken_back' | 'worker_cannot';

/**
 * Raises (or counts again) one alert. key groups repeats: the same key within its period is one alert with a
 * count, so a burst of errors is one line, not hundreds. Admins get a WhatsApp alert the first time only.
 */
export async function raiseTeamAlert(kind: TeamAlertKind, key: string, title: string, detail?: string): Promise<void> {
  try {
    const db = await getDb();
    const now = clock.now();
    const r = (await db.query<{ count: number }>(
      `insert into team_alerts (key, kind, title, detail, created_at, last_at) values ($1, $2, $3, $4, $5, $5)
       on conflict (key) do update set count = team_alerts.count + 1, last_at = excluded.last_at, detail = coalesce(excluded.detail, team_alerts.detail)
       returning count`, [key, kind, title.slice(0, 200), detail?.slice(0, 500) ?? null, now])).rows[0];
    if (r && Number(r.count) === 1) await alertAdmins('attention').catch(() => 0);
  } catch (e) {
    console.error('Could not record a team alert:', (e as Error).message); // never let alerting break the chat
  }
}

/** India-time day and hour, for grouping keys. */
export const istDay = (t = clock.now()) => new Date(t.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
export const istHour = (t = clock.now()) => new Date(t.getTime() + 5.5 * 3600_000).toISOString().slice(0, 13);

export async function openTeamAlerts(): Promise<any[]> {
  const db = await getDb();
  return (await db.query(
    `select id, kind, title, detail, count, created_at, last_at from team_alerts where seen_at is null order by last_at desc limit 50`)).rows;
}

export async function markSeen(id: number | 'all', admin: string): Promise<number> {
  const db = await getDb();
  const r = id === 'all'
    ? await db.query('update team_alerts set seen_at = $1, seen_by = $2 where seen_at is null returning id', [clock.now(), admin])
    : await db.query('update team_alerts set seen_at = $1, seen_by = $2 where id = $3 and seen_at is null returning id', [clock.now(), admin, id]);
  return r.rows.length;
}

/** After a request ends with nobody free: 3 or more in 2 hours for one job type in one area is worth a look. */
export async function checkNoSupply(categoryId: number, area: string | null, categoryName: string): Promise<void> {
  const db = await getDb();
  const since = new Date(clock.now().getTime() - 2 * 3600_000);
  const n = Number((await db.query<{ n: number }>(
    `select count(*)::int as n from requests where status = 'unanswered' and category_id = $1 and location_name is not distinct from $2 and updated_at >= $3`,
    [categoryId, area, since])).rows[0]!.n);
  if (n >= 3) {
    await raiseTeamAlert('no_supply', `no_supply:${categoryId}:${area ?? '-'}:${istDay()}`,
      `Nobody free for ${categoryName} near ${area ?? 'an unnamed area'}`, `${n} requests in 2 hours ended with nobody free. Recruit ${categoryName} members there.`);
  }
}
