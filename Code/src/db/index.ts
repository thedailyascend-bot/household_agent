// One database interface for the whole app.
// Default: local PGlite (Postgres + PostGIS in-process, data in DATA_DIR/pgdata).
// DATA_DIR=memory gives a throwaway in-memory database (tests).
// If DATABASE_URL is set (e.g. Supabase at launch), the same code runs on real Postgres.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

export interface Tx {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /** Run one or more statements with no parameters (migrations). */
  exec(sql: string): Promise<void>;
}

export interface Db extends Tx {
  kind: 'pglite' | 'postgres';
  /** Runs fn atomically. On PGlite this also blocks other queries until it finishes. */
  transaction<R>(fn: (tx: Tx) => Promise<R>): Promise<R>;
  close(): Promise<void>;
  /** PGlite only: the whole database as one compressed file (backups). */
  dump?(): Promise<Blob>;
}

let instance: Promise<Db> | undefined;

export function getDb(): Promise<Db> {
  if (!instance && config.serverless && !config.supabase.databaseUrl) {
    return Promise.reject(new Error('DATABASE_URL is not set. On Vercel the app needs the Supabase Postgres connection string (see DEPLOY.md).'));
  }
  instance ??= config.supabase.databaseUrl ? openPostgres(config.supabase.databaseUrl) : openPglite(config.dataDir);
  return instance;
}

export async function closeDb(): Promise<void> {
  if (!instance) return;
  const opening = instance;
  instance = undefined;
  const db = await opening.catch(() => undefined); // it may have failed to open (e.g. locked)
  await db?.close();
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Two processes opening the same PGlite folder would corrupt it, so the folder is locked. */
function lockDataDir(dir: string): () => void {
  const lock = `${dir}.lock`;
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, 'utf8'));
    if (pid && pid !== process.pid && pidAlive(pid)) {
      throw new Error(`The database at ${dir} is in use by another process (pid ${pid}). Stop the dev server first.`);
    }
  }
  writeFileSync(lock, String(process.pid));
  const release = () => { try { rmSync(lock, { force: true }); } catch { /* ignore */ } };
  process.once('exit', release);
  return release;
}

async function openPglite(dataDir: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const { postgis } = await import('@electric-sql/pglite-postgis');
  const inMemory = dataDir === 'memory';
  let release = () => {};
  let pg;
  if (inMemory) {
    pg = await PGlite.create({ extensions: { postgis } });
  } else {
    const dir = path.resolve(dataDir, 'pgdata');
    mkdirSync(dir, { recursive: true });
    release = lockDataDir(dir);
    pg = await PGlite.create(dir, { extensions: { postgis } });
  }
  const wrap = (q: Tx['query'], e: Tx['exec']): Tx => ({ query: q, exec: e });
  return {
    kind: 'pglite',
    query: async <T>(sql: string, params?: unknown[]) => ({ rows: (await pg.query<T>(sql, params)).rows }),
    exec: async (sql) => { await pg.exec(sql); },
    transaction: (fn) => pg.transaction((tx) => fn(wrap(
      async <T>(sql: string, params?: unknown[]) => ({ rows: (await tx.query<T>(sql, params)).rows }),
      async (sql) => { await tx.exec(sql); },
    ))),
    close: async () => { await pg.close(); release(); },
    dump: async () => pg.dumpDataDir('gzip'),
  };
}

/** Restores a backup made by dump() into a NEW data folder (the server must be stopped). */
export async function restorePglite(backup: Blob, intoDir: string): Promise<void> {
  const { PGlite } = await import('@electric-sql/pglite');
  const { postgis } = await import('@electric-sql/pglite-postgis');
  const pg = await PGlite.create(intoDir === 'memory' ? undefined : intoDir, { extensions: { postgis }, loadDataDir: backup });
  await pg.query('select 1');
  await pg.close();
}

async function openPostgres(url: string): Promise<Db> {
  const { default: pg } = await import('pg');
  // Return the same JS types PGlite does, so the code behaves the same on both:
  // bigint / bigserial / count(*) as numbers (pg gives strings), and dates as UTC midnight.
  pg.types.setTypeParser(20, (v: string) => Number(v));
  pg.types.setTypeParser(1082, (v: string) => new Date(`${v}T00:00:00Z`));
  // Serverless: many short-lived instances, each with a tiny pool (use Supabase's transaction pooler, port 6543).
  const max = Number(process.env.DB_POOL_MAX) || (config.serverless ? 2 : 5);
  // Supabase needs SSL (its certificate is signed by Supabase's own CA, hence no verification); a local test database has none.
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url) || /sslmode=disable/.test(url);
  const pool = new pg.Pool({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false }, max, idleTimeoutMillis: 10_000 });
  pool.on('error', (e) => console.error('Database pool:', e.message)); // a dropped idle connection must not crash the app
  return {
    kind: 'postgres',
    query: async <T>(sql: string, params?: unknown[]) => ({ rows: (await pool.query(sql, params)).rows as T[] }),
    exec: async (sql) => { await pool.query(sql); },
    transaction: async (fn) => {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const result = await fn({
          query: async <T>(sql: string, params?: unknown[]) => ({ rows: (await client.query(sql, params)).rows as T[] }),
          exec: async (sql) => { await client.query(sql); },
        });
        await client.query('commit');
        return result;
      } catch (e) {
        await client.query('rollback').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}
