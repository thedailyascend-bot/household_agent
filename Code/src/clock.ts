// App clock = real time + a skip offset. Every timer, expiry and report uses clock.now(),
// so the demo can jump 3 minutes, 24 hours or 60 days without waiting.
// Exception: Meta's 24-hour window for REAL phones runs on real time (clock.realNow()).
import { getDb } from './db/index.js';
import { bus } from './events.js';

let offsetMs = 0;
/** While a time-skip steps through due jobs, the app clock stands still at each job's time. */
let frozenAt: number | null = null;

export const clock = {
  now: (): Date => new Date(frozenAt ?? Date.now() + offsetMs),
  realNow: (): Date => new Date(),
  offsetMs: (): number => offsetMs,
};

export async function loadClock(): Promise<void> {
  const db = await getDb();
  const r = await db.query<{ value: number }>("select value from settings where key = 'clock_offset_ms'");
  offsetMs = r.rows[0] ? Number(r.rows[0].value) : 0;
}

/** Stops the app clock at t (forward only) until releaseClock. Used by the stepped time-skip. */
export function freezeClock(t: Date): void {
  frozenAt = Math.max(t.getTime(), frozenAt ?? Date.now() + offsetMs);
}

/** Lets the clock run again from where it was frozen, and saves the new offset. */
export async function releaseClock(): Promise<void> {
  if (frozenAt === null) return;
  offsetMs = frozenAt - Date.now();
  frozenAt = null;
  const db = await getDb();
  await db.query(
    "insert into settings (key, value) values ('clock_offset_ms', $1) on conflict (key) do update set value = excluded.value",
    [JSON.stringify(offsetMs)],
  );
  bus.emit('clock', { now: clock.now().toISOString(), offsetMs });
}

/** Moves the app clock forward only. Going back would leave records dated in the future. */
export async function skipClock(ms: number): Promise<Date> {
  if (!Number.isFinite(ms) || ms <= 0) throw new Error('Skip must be a positive number of milliseconds');
  offsetMs += Math.round(ms);
  const db = await getDb();
  await db.query(
    "insert into settings (key, value) values ('clock_offset_ms', $1) on conflict (key) do update set value = excluded.value",
    [JSON.stringify(offsetMs)],
  );
  bus.emit('clock', { now: clock.now().toISOString(), offsetMs });
  return clock.now();
}
