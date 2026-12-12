// Admin accounts, run by the owner in their own terminal (stop the server first: it holds the database).
//   npm run admin -- add <name> [phone]     create an admin; you type the password twice (hidden)
//   npm run admin -- list                   list admins
//   npm run admin -- disable <name>         sign an admin out for good
//   npm run admin -- phone <name> <digits>  WhatsApp number for urgent-review alerts ("none" removes it)
//   npm run admin -- reset <name>           new password (typed twice, hidden); signs that admin out everywhere
//   npm run admin -- reset <name> --generate   makes a strong password and saves it to data\ADMIN-LOGIN-<name>.txt
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { createAdmin, hashPassword, passwordProblem } from '../admin/auth.js';
import { audit } from '../audit.js';
import { config } from '../config.js';
import { closeDb, getDb } from '../db/index.js';
import { migrate } from '../db/migrate.js';

const NAME = /^[a-z][a-z0-9._-]{1,30}$/;
const PHONE = /^[0-9]{10,15}$/;

/**
 * Asks for the password twice with ONE readline interface. In a terminal the typing is hidden; when
 * the input is piped (automated checks), lines are read as they come.
 */
function askPasswordTwice(): Promise<[string, string]> {
  return new Promise((resolve, reject) => {
    const tty = !!process.stdin.isTTY;
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: tty });
    const answers: string[] = [];
    const prompts = ['Password (12+ characters, hidden): ', 'Type it again: '];
    if (tty) {
      const r = rl as unknown as { _writeToOutput: (s: string) => void };
      r._writeToOutput = (s: string) => { if (prompts.some((p) => s.includes(p))) process.stdout.write(s); };
    }
    const ask = () => rl.question(prompts[answers.length], (a) => {
      if (tty) process.stdout.write('\n');
      answers.push(a);
      if (answers.length === 2) { rl.close(); resolve([answers[0], answers[1]]); } else ask();
    });
    rl.on('close', () => { if (answers.length < 2) reject(new Error('Cancelled. Nothing was saved.')); });
    ask();
  });
}

async function main(): Promise<void> {
  const [cmd, rawName, extra] = process.argv.slice(2);
  const name = (rawName ?? '').toLowerCase();
  await migrate();
  const db = await getDb();
  if (cmd === 'add') {
    // Check everything BEFORE asking for the password.
    if (!NAME.test(name)) throw new Error('Name: 2-31 characters, starting with a letter; use a-z, 0-9, dot, dash or underscore (no spaces). Example: npm run admin -- add priya');
    const phone = extra ? extra.replace(/\D/g, '') : undefined;
    if (extra && !PHONE.test(phone!)) throw new Error('Phone: 10-15 digits with country code, e.g. 919876543210 (or leave it out).');
    if ((await db.query('select 1 from admins where name = $1', [name])).rows.length) throw new Error(`An admin called "${name}" already exists. Choose another name.`);
    const [pw, again] = await askPasswordTwice();
    const problem = passwordProblem(pw);
    if (problem) throw new Error(`${problem} Nothing was saved.`);
    if (pw !== again) throw new Error('The two passwords are different. Nothing was saved.');
    await createAdmin(name, pw, phone);
    const start = process.env.HH_DEMO ? 'npm run demo -- start' : 'npm start';
    console.log(`Admin "${name}" created${process.env.HH_DEMO ? ' in the DEMO database' : ''}. Start the server (${start}) and sign in at http://localhost:3000/login`);
  } else if (cmd === 'reset' && name) {
    // New password for an existing admin; signs them out everywhere. --generate makes one and saves it to a
    // file in the data folder (never printed), for owners who would rather not type one.
    const a = (await db.query<{ id: number; disabled_at: Date | null }>('select id, disabled_at from admins where name = $1', [name])).rows[0];
    if (!a) throw new Error(`No admin called "${name}". See: npm run admin -- list`);
    if (a.disabled_at) throw new Error(`"${name}" is disabled; a reset does not bring it back. Add a new admin instead.`);
    let pw: string;
    if (extra === '--generate') {
      const abc = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alikes (0/o, 1/l/i)
      const bytes = randomBytes(16);
      pw = Array.from(bytes, (b) => abc[b % abc.length]).join('').replace(/(.{4})(?!$)/g, '$1-');
    } else {
      const [p1, p2] = await askPasswordTwice();
      const problem = passwordProblem(p1);
      if (problem) throw new Error(`${problem} Nothing was changed.`);
      if (p1 !== p2) throw new Error('The two passwords are different. Nothing was changed.');
      pw = p1;
    }
    await db.query('update admins set password_hash = $2 where id = $1', [a.id, await hashPassword(pw)]);
    await db.query('delete from admin_sessions where admin_id = $1', [a.id]);
    await audit({ actor: 'system', action: 'admin.password_reset', subjectRef: `admin:${name}` });
    if (extra === '--generate') {
      const file = path.resolve(config.dataDir, `ADMIN-LOGIN-${name}.txt`);
      writeFileSync(file, `Sign in at http://localhost:3000/login\nName: ${name}\nPassword: ${pw}\n\nKeep this file private. Delete it once you have saved the password somewhere safe.\n`);
      console.log(`New password for "${name}" saved in:\n  ${file}\nOpen that file to see it (it is not shown here). Old sessions are signed out.`);
    } else {
      console.log(`Password for "${name}" changed. Old sessions are signed out.`);
    }
  } else if (cmd === 'list') {
    const rows = (await db.query<any>('select name, phone, disabled_at from admins order by id')).rows;
    if (!rows.length) console.log('No admins yet. Create one: npm run admin -- add <name>');
    for (const r of rows) console.log(`${r.name}${r.phone ? ` · alerts to +${r.phone}` : ''}${r.disabled_at ? ' · DISABLED' : ''}`);
  } else if (cmd === 'disable' && name) {
    const r = await db.query('update admins set disabled_at = now() where name = $1 and disabled_at is null returning id', [name]);
    await db.query('delete from admin_sessions where admin_id in (select id from admins where name = $1)', [name]);
    console.log(r.rows.length ? `Admin "${name}" disabled and signed out.` : 'No such active admin.');
  } else if (cmd === 'phone' && name && extra) {
    const phone = extra.toLowerCase() === 'none' ? null : extra.replace(/\D/g, '');
    if (phone !== null && !PHONE.test(phone)) throw new Error('Phone: 10-15 digits with country code, e.g. 919876543210 (or "none").');
    const r = await db.query('update admins set phone = $2 where name = $1 returning id', [name, phone]);
    console.log(!r.rows.length ? 'No such admin.' : phone ? `Urgent-review alerts for "${name}" go to +${phone}.` : `Alerts for "${name}" removed.`);
  } else {
    console.log('Usage: npm run admin -- add <name> [phone] | reset <name> [--generate] | list | disable <name> | phone <name> <digits|none>');
  }
}

main().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => closeDb());
