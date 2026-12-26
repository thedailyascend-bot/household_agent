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

/** Back to real time after a demo. Nothing already saved is changed (the legal log keeps the times it was written with);
 *  only the timers of open requests move back with the clock, so none of them waits days too long. */
export async function backToRealTime(): Promise<number> {
  if (frozenAt !== null) throw new Error('A time-skip is still running');
  const db = await getDb();
  const was = Number((await db.query<{ value: number }>("select value from settings where key = 'clock_offset_ms'")).rows[0]?.value ?? 0);
  if (was > 0) {
    await db.query("update jobs set run_at = greatest(run_at - $1 * interval '1 millisecond', $2) where status = 'pending' and (type like 'request.%' or type like 'lead.%')", [was, new Date()]);
    await db.query("update settings set value = $1 where key = 'clock_offset_ms'", [JSON.stringify(0)]);
  }
  offsetMs = 0;
  bus.emit('clock', { now: clock.now().toISOString(), offsetMs });
  return was;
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
