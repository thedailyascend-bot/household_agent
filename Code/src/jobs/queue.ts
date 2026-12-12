// Postgres-backed job queue for every timer in the system (3-minute rounds, 24-hour follow-ups,
// 60-day expiry, monthly reports). Due-ness is judged by the APP clock, so time-skip fires jobs.
import { clock, freezeClock, releaseClock } from '../clock.js';
import { getDb, type Tx } from '../db/index.js';

export interface Job {
  id: number;
  type: string;
  key: string | null;
  run_at: Date;
  payload: any;
  attempts: number;
}

export type JobHandler = (payload: any, job: Job) => Promise<void>;

const handlers = new Map<string, JobHandler>();
const MAX_ATTEMPTS = 3;

/** Handlers must be safe to run twice (a crash after the work but before 'done' re-runs it). */
export function registerJobHandler(type: string, handler: JobHandler): void {
  handlers.set(type, handler);
}

/** Pass tx when calling inside db.transaction (a plain query there would wait forever on PGlite). */
export async function enqueue(opts: { type: string; payload?: unknown; key?: string; delayMs?: number; runAt?: Date }, tx?: Tx): Promise<number> {
  const runAt = opts.runAt ?? new Date(clock.now().getTime() + (opts.delayMs ?? 0));
  const db = tx ?? (await getDb());
  const r = await db.query<{ id: number }>(
    'insert into jobs (type, key, run_at, payload, created_at) values ($1, $2, $3, $4, $5) returning id',
    [opts.type, opts.key ?? null, runAt, JSON.stringify(opts.payload ?? {}), clock.now()],
  );
  return Number(r.rows[0].id);
}

/** Cancels pending jobs with this key. Returns how many were cancelled. */
export async function cancelJobs(key: string, tx?: Tx): Promise<number> {
  const db = tx ?? (await getDb());
  const r = await db.query(
    "update jobs set status = 'cancelled', finished_at = $2 where key = $1 and status = 'pending' returning id",
    [key, clock.now()],
  );
  return r.rows.length;
}

/** After a crash, jobs left 'running' go back to 'pending'. */
export async function resetStuckJobs(): Promise<number> {
  const db = await getDb();
  return (await db.query("update jobs set status = 'pending' where status = 'running' returning id")).rows.length;
}

async function claimNext(): Promise<Job | undefined> {
  const db = await getDb();
  const r = await db.query<Job>(
    `update jobs set status = 'running', attempts = attempts + 1
     where id = (select id from jobs where status = 'pending' and run_at <= $1
                 order by run_at, id limit 1 for update skip locked)
     returning id, type, key, run_at, payload, attempts`,
    [clock.now()],
  );
  return r.rows[0];
}

async function runOne(job: Job): Promise<void> {
  const db = await getDb();
  const handler = handlers.get(job.type);
  try {
    if (!handler) throw new Error(`No handler for job type "${job.type}"`);
    await handler(job.payload, job);
    await db.query("update jobs set status = 'done', finished_at = $2 where id = $1", [job.id, clock.now()]);
  } catch (e: any) {
    const failed = !handler || job.attempts >= MAX_ATTEMPTS;
    console.error(`Job ${job.id} (${job.type}) attempt ${job.attempts} failed: ${e.message}`);
    await db.query(
      `update jobs set status = $2, last_error = $3, run_at = $4, finished_at = $5 where id = $1`,
      [job.id, failed ? 'failed' : 'pending', String(e.message).slice(0, 1000),
        new Date(clock.now().getTime() + 30_000 * job.attempts), failed ? clock.now() : null],
    );
  }
}

let draining: Promise<number> | undefined;

/** Runs every due job, oldest first, until none are due. Safe to call concurrently. */
export function runDueJobs(): Promise<number> {
  draining ??= (async () => {
    let count = 0;
    try {
      for (let job = await claimNext(); job; job = await claimNext()) {
        await runOne(job);
        count++;
      }
    } finally {
      draining = undefined;
    }
    return count;
  })();
  return draining;
}

/**
 * Time-skip that STEPS through every due job: the clock moves to each job's run_at before it runs,
 * so jobs that schedule follow-ups (rounds, monthly reports) fire the right number of times,
 * stamped with the right time. Returns how many jobs ran.
 */
export async function skipAndRun(ms: number): Promise<number> {
  if (!Number.isFinite(ms) || ms <= 0) throw new Error('Skip must be a positive number of milliseconds');
  const target = clock.now().getTime() + ms;
  const db = await getDb();
  let ran = await runDueJobs();
  // The clock stands still at each job's own time while it runs, so follow-ups it schedules
  // ("+1 minute") land exactly, not a few real milliseconds late.
  freezeClock(clock.now());
  try {
    for (let i = 0; i < 10_000; i++) {
      const next = (await db.query<{ run_at: Date }>(
        "select run_at from jobs where status = 'pending' and run_at <= $1 order by run_at, id limit 1",
        [new Date(target)],
      )).rows[0];
      if (!next) break;
      freezeClock(new Date(next.run_at));
      ran += await runDueJobs();
    }
    freezeClock(new Date(target));
  } finally {
    await releaseClock();
  }
  return ran + (await runDueJobs());
}

let timer: NodeJS.Timeout | undefined;

export function startWorker(intervalMs = 1000): void {
  timer ??= setInterval(() => { runDueJobs().catch((e) => console.error('Job worker:', e.message)); }, intervalMs);
}

export async function stopWorker(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = undefined;
  await draining;
}
