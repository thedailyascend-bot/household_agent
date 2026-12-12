// Live site (Vercel) only: keeps photos and documents in the database as well as on disk.
// Vercel's disk is empty when an instance starts and is wiped later, and each instance has its own.
// So: an instance pulls every stored file onto its disk (first request), picks up files other instances
// saved (each request, one cheap query), and after each request saves files that appeared on its disk
// and removes ones that disappeared (a photo moved from uploads to files shows up as both).
// The rest of the app keeps reading and writing plain files and needs no change.
// Locally (PGlite, one process, a real disk) none of this runs.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config, filesDir, privateDir, uploadsDir } from '../config.js';
import { getDb } from '../db/index.js';

type Dir = 'files' | 'private' | 'uploads';
const DIRS: Record<Dir, () => string> = { files: filesDir, private: privateDir, uploads: uploadsDir };
const key = (dir: Dir, name: string) => `${dir}/${name}`;
const safeName = (n: string) => path.basename(n) === n && !n.startsWith('.');

/** Files this instance knows are in the database (and on its disk). */
const known = new Set<string>();
let lastPulled: Date | null = null;
let pulling: Promise<void> | undefined;
let saving: Promise<void> | undefined;

function onDisk(dir: Dir): string[] {
  const d = DIRS[dir]();
  if (!existsSync(d)) return [];
  return readdirSync(d, { withFileTypes: true }).filter((e) => e.isFile() && safeName(e.name)).map((e) => e.name);
}

async function pull(): Promise<void> {
  const db = await getDb();
  // names first (cheap); bytes only for files this disk does not have yet
  const rows = (await db.query<{ dir: Dir; name: string; created_at: Date }>(
    lastPulled ? 'select dir, name, created_at from stored_files where created_at >= $1' : 'select dir, name, created_at from stored_files',
    lastPulled ? [new Date(lastPulled.getTime() - 5000)] : [], // 5 s overlap: a save committing late is not missed
  )).rows;
  for (const r of rows) {
    if (!lastPulled || new Date(r.created_at) > lastPulled) lastPulled = new Date(r.created_at);
    if (!DIRS[r.dir] || !safeName(r.name)) continue;
    const file = path.join(DIRS[r.dir](), r.name);
    if (!existsSync(file)) {
      const b = (await db.query<{ bytes: Buffer }>('select bytes from stored_files where dir = $1 and name = $2', [r.dir, r.name])).rows[0];
      if (!b) continue; // deleted meanwhile
      mkdirSync(DIRS[r.dir](), { recursive: true });
      writeFileSync(file, b.bytes);
    }
    known.add(key(r.dir, r.name));
  }
  lastPulled ??= new Date(0);
}

/** Before a request: this instance's disk catches up with the database. */
export function pullStoredFiles(): Promise<void> {
  if (!config.serverless) return Promise.resolve();
  pulling ??= pull().finally(() => { pulling = undefined; });
  return pulling;
}

async function save(): Promise<void> {
  if (pulling) await pulling;
  const db = await getDb();
  for (const dir of Object.keys(DIRS) as Dir[]) {
    const here = new Set(onDisk(dir));
    for (const name of here) {
      if (known.has(key(dir, name))) continue;
      await db.query(
        'insert into stored_files (dir, name, bytes) values ($1, $2, $3) on conflict (dir, name) do update set bytes = excluded.bytes, created_at = now()',
        [dir, name, readFileSync(path.join(DIRS[dir](), name))],
      );
      known.add(key(dir, name));
    }
    for (const k of [...known]) {
      const [d, name] = [k.slice(0, k.indexOf('/')), k.slice(k.indexOf('/') + 1)];
      if (d !== dir || here.has(name)) continue;
      await db.query('delete from stored_files where dir = $1 and name = $2', [dir, name]);
      known.delete(k);
    }
  }
}

/** After a request: files that appeared on this disk are saved, files that went are removed. */
export function saveStoredFiles(): Promise<void> {
  if (!config.serverless) return Promise.resolve();
  saving ??= save().finally(() => { saving = undefined; });
  return saving;
}
