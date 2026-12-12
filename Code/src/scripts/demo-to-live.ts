// Copies the local DEMO database (Code\demo-data, made by "npm run demo -- seed" and your demo runs) into the
// online database at DATABASE_URL (Supabase), so the live site shows the same members, listings, requests and
// photos. Run it again any time to reset the live demo to the local demo state (for example after a rehearsal).
//
//   npm run demo:to-live              shows what would be copied; changes nothing
//   npm run demo:to-live -- --yes     replaces the live data with the demo data
//
// Kept on the live side: its admin logins (the demo's admins are added next to them, same passwords) and the
// migration list. Everything else in the live database is replaced. The demo folder is never changed: the
// script works on a copy of it. Photos go into the stored_files table, which the live site reads them from.
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEMO_DIR = path.resolve(process.env.DEMO_DATA_DIR || 'demo-data');
const YES = process.argv.includes('--yes');
/** Not copied: kept as they are on the live side (admins are merged separately). */
const KEEP = new Set(['schema_migrations', 'spatial_ref_sys', 'admins', 'admin_sessions', 'stored_files']);
const BATCH = 200;

type Pg = import('pg').PoolClient;
type Lite = import('@electric-sql/pglite').PGlite;

function demoServerRunning(): boolean {
  for (const f of [path.join(DEMO_DIR, 'pgdata.lock')]) {
    if (!existsSync(f)) continue;
    const pid = Number(readFileSync(f, 'utf8'));
    try { if (pid) { process.kill(pid, 0); return true; } } catch { /* not running */ }
  }
  return false;
}

/** Tables ordered so that every table comes after the tables it references (foreign keys). */
async function tableOrder(pg: Pg): Promise<string[]> {
  const tables = (await pg.query<{ t: string }>(
    "select c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' order by 1")).rows.map((r) => r.t);
  const deps = (await pg.query<{ child: string; parent: string }>(
    `select c.relname as child, p.relname as parent from pg_constraint k
       join pg_class c on c.oid = k.conrelid join pg_class p on p.oid = k.confrelid
       join pg_namespace n on n.oid = c.relnamespace
     where k.contype = 'f' and n.nspname = 'public' and c.relname <> p.relname`)).rows;
  const order: string[] = [];
  const done = new Set<string>();
  const visit = (t: string, path: string[] = []) => {
    if (done.has(t)) return;
    if (path.includes(t)) throw new Error(`Foreign keys form a loop: ${[...path, t].join(' -> ')}`);
    for (const d of deps.filter((x) => x.child === t)) visit(d.parent, [...path, t]);
    done.add(t);
    order.push(t);
  };
  tables.forEach((t) => visit(t));
  return order;
}

async function columns(pg: Pg, table: string): Promise<{ name: string; geo: boolean }[]> {
  return (await pg.query<{ name: string; geo: boolean }>(
    `select a.attname as name, t.typname in ('geography', 'geometry') as geo
       from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
       join pg_type t on t.oid = a.atttypid
     where n.nspname = 'public' and c.relname = $1 and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''
     order by a.attnum`, [table])).rows;
}

const q = (id: string) => `"${id.replace(/"/g, '""')}"`;

async function main(): Promise<void> {
  // dotenv is loaded by config; DATABASE_URL must point at the online database.
  const { config } = await import('../config.js');
  const url = config.supabase.databaseUrl;
  if (!url) throw new Error('DATABASE_URL is not set (in Code\\.env or this terminal). It must point at the live Supabase database.');
  const host = new URL(url).hostname;
  if (/^(localhost|127\.0\.0\.1)$/.test(host) && !process.env.DEMO_TO_LIVE_ALLOW_LOCAL) throw new Error('DATABASE_URL points at this computer, not Supabase.');
  if (!existsSync(path.join(DEMO_DIR, 'pgdata'))) throw new Error(`No demo database at ${DEMO_DIR}. Make one with: npm run demo -- seed`);
  if (demoServerRunning()) throw new Error('The demo server is running (npm run demo -- start). Stop it first.');

  console.log(`From: ${DEMO_DIR} (a copy of it)`);
  console.log(`To:   ${host} (DATABASE_URL)${YES ? '' : '   [dry run: nothing is changed]'}`);

  // 1. Copy the demo folder, bring the copy up to the current migrations (the original is never touched).
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'demo-to-live-'));
  cpSync(path.join(DEMO_DIR, 'pgdata'), path.join(tmp, 'pgdata'), { recursive: true });
  const { PGlite } = await import('@electric-sql/pglite');
  const { postgis } = await import('@electric-sql/pglite-postgis');
  const lite: Lite = await PGlite.create(path.join(tmp, 'pgdata'), { extensions: { postgis } });
  const { fromRoot } = await import('../paths.js');
  const migrationsDir = fromRoot('migrations');
  await lite.exec('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
  const liteDone = new Set((await lite.query<{ name: string }>('select name from schema_migrations')).rows.map((r) => r.name));
  for (const f of readdirSync(migrationsDir).filter((x) => x.endsWith('.sql')).sort()) {
    if (liteDone.has(f)) continue;
    await lite.transaction(async (tx) => {
      await tx.exec(readFileSync(path.join(migrationsDir, f), 'utf8'));
      await tx.query('insert into schema_migrations (name) values ($1)', [f]);
    });
  }

  // 2. The live database: up to the same migrations.
  const { migrate } = await import('../db/migrate.js');
  await migrate();
  const { default: pgmod } = await import('pg');
  const pool = new pgmod.Pool({ connectionString: url, ssl: /sslmode=disable/.test(url) || /^(localhost|127\.0\.0\.1)$/.test(host) ? false : { rejectUnauthorized: false }, max: 1 });
  const pg = await pool.connect();
  try {
    const liveMig = new Set((await pg.query<{ name: string }>('select name from schema_migrations')).rows.map((r) => r.name));
    const demoMig = (await lite.query<{ name: string }>('select name from schema_migrations')).rows.map((r) => r.name);
    const missing = demoMig.filter((m) => !liveMig.has(m));
    if (missing.length) throw new Error(`The live database lacks migrations the demo has: ${missing.join(', ')}`);

    const order = (await tableOrder(pg)).filter((t) => !KEEP.has(t));
    const counts: Record<string, number> = {};
    for (const t of order) counts[t] = Number((await lite.query<{ n: number }>(`select count(*)::int as n from ${q(t)}`)).rows[0].n);
    const files = existsSync(path.join(DEMO_DIR, 'files')) ? readdirSync(path.join(DEMO_DIR, 'files')).filter((f) => !f.startsWith('.')) : [];
    const privateFiles = existsSync(path.join(DEMO_DIR, 'private')) ? readdirSync(path.join(DEMO_DIR, 'private')).filter((f) => !f.startsWith('.')) : [];
    const demoAdmins = (await lite.query<{ name: string }>('select name from admins where disabled_at is null order by name')).rows.map((r) => r.name);
    const liveAdmins = (await pg.query<{ name: string }>('select name from admins where disabled_at is null order by name')).rows.map((r) => r.name);

    console.log('\nWill copy:');
    for (const t of order) if (counts[t]) console.log(`  ${t.padEnd(22)} ${counts[t]}`);
    console.log(`  photos/documents       ${files.length + privateFiles.length}`);
    console.log(`Admins kept on live: ${liveAdmins.join(', ') || 'none'} · added from demo: ${demoAdmins.filter((a) => !liveAdmins.includes(a)).join(', ') || 'none'}`);
    if (!YES) { console.log('\nDry run only. To replace the live data: npm run demo:to-live -- --yes'); return; }

    // 3. Replace, all in one transaction: if anything fails, the live data stays as it was.
    await pg.query('begin');
    await pg.query(`truncate ${order.map(q).join(', ')} restart identity`);
    await pg.query('delete from stored_files');
    for (const t of order) {
      if (!counts[t]) continue;
      const cols = await columns(pg, t);
      const list = cols.map((c) => q(c.name)).join(', ');
      const pick = cols.map((c) => (c.geo ? `ST_AsEWKT(${q(c.name)}) as ${q(c.name)}` : q(c.name))).join(', ');
      for (let off = 0; off < counts[t]; off += BATCH) {
        const rows = (await lite.query<{ j: unknown }>(`select coalesce(json_agg(x), '[]'::json) as j from (select ${pick} from ${q(t)} order by 1 limit ${BATCH} offset ${off}) x`)).rows[0].j;
        await pg.query(`insert into ${q(t)} (${list}) overriding system value select ${list} from json_populate_recordset(null::${q(t)}, $1::json)`, [JSON.stringify(rows)]);
      }
      // the next new row gets an id after the copied ones
      const seqs = (await pg.query<{ col: string; seq: string }>(
        `select a.attname as col, pg_get_serial_sequence($1, a.attname) as seq from pg_attribute a
          where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped and pg_get_serial_sequence($1, a.attname) is not null`, [`public.${q(t)}`])).rows;
      for (const s of seqs) await pg.query(`select setval($1, coalesce((select max(${q(s.col)}) from ${q(t)}), 0) + 1, false)`, [s.seq]);
    }
    // admins: the demo's logins are added next to the live ones (a name already on live keeps its live password)
    const admins = (await lite.query<{ name: string; password_hash: string; created_at: Date; phone: string | null }>(
      'select * from admins where disabled_at is null')).rows as any[];
    for (const a of admins) {
      if (liveAdmins.includes(a.name)) continue;
      const cols = Object.keys(a).filter((k) => k !== 'id');
      await pg.query(`insert into admins (${cols.map(q).join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')}) on conflict (name) do nothing`, cols.map((k) => a[k]));
    }
    for (const [dir, list] of [['files', files], ['private', privateFiles]] as const) {
      for (const f of list) {
        await pg.query('insert into stored_files (dir, name, bytes) values ($1, $2, $3)', [dir, f, readFileSync(path.join(DEMO_DIR, dir, f))]);
      }
    }
    await pg.query('commit');
    console.log(`\nDone: the live site now has the demo data (${Object.values(counts).reduce((a, b) => a + b, 0)} rows, ${files.length + privateFiles.length} files).`);
    console.log('Open the live dashboard and sign in. Any of these admins work: ' + [...new Set([...liveAdmins, ...demoAdmins])].join(', '));
  } catch (e) {
    await pg.query('rollback').catch(() => {});
    throw e;
  } finally {
    pg.release();
    await pool.end();
    await lite.close();
    const { closeDb } = await import('../db/index.js');
    await closeDb();
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(`Stopped: ${e.message}`); process.exitCode = 1; });
