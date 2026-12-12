// Applies migrations/*.sql in name order, once each, each in its own transaction.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDb, getDb } from './index.js';
import { fromRoot } from '../paths.js';

const migrationsDir = fromRoot('migrations');

export async function migrate(): Promise<string[]> {
  const db = await getDb();
  await db.exec('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
  const done = new Set((await db.query<{ name: string }>('select name from schema_migrations')).rows.map((r) => r.name));
  const applied: string[] = [];
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(file)) continue;
    const sql = readFileSync(path.join(migrationsDir, file), 'utf8');
    await db.transaction(async (tx) => {
      await tx.exec(sql);
      await tx.query('insert into schema_migrations (name) values ($1)', [file]);
    });
    applied.push(file);
  }
  if (db.kind === 'postgres' && applied.length) await lockPublicTables();
  return applied;
}

/**
 * Supabase serves every table in the public schema through its Data API (with the project's anon key).
 * This app never uses that API: it connects as the database owner, which row level security does not
 * limit. Turning RLS on with no policies closes the Data API door on every table the app made.
 */
async function lockPublicTables(): Promise<void> {
  const db = await getDb();
  await db.exec(`do $$
declare t record;
begin
  for t in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity
             and pg_get_userbyid(c.relowner) = current_user loop
    execute format('alter table public.%I enable row level security', t.relname);
  end loop;
end $$;`);
}

// Run directly: npm run migrate
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const applied = await migrate();
    console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date.');
  } catch (e: any) {
    console.error(e.message);
    process.exitCode = 1;
  } finally {
    await closeDb();
  }
}
