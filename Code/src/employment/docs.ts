// Company certificates for a company that hires (at least MIN_DOCS different ones): sent in chat as a photo or
// a PDF, moved out of the chat uploads into the private folder (like ID photos), seen only by the reviewer.
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { clock } from '../clock.js';
import { privateDir, uploadsDir } from '../config.js';
import { getDb } from '../db/index.js';

export const DOC_TYPES = ['coi', 'pan', 'tan', 'msme', 'gstin'] as const;
export type DocType = (typeof DOC_TYPES)[number];
export const MIN_DOCS = 2;

/** Saves one certificate; the same type sent again replaces the old one. */
export async function attachCompanyDoc(memberId: number, phone: string, docType: DocType, uploadedFile: string): Promise<void> {
  const name = path.basename(uploadedFile);
  const from = path.join(uploadsDir(), name);
  mkdirSync(privateDir(), { recursive: true });
  if (existsSync(from)) renameSync(from, path.join(privateDir(), name));
  const db = await getDb();
  let replaced: string[] = [];
  await db.transaction(async (tx) => {
    replaced = (await tx.query<{ file: string }>("delete from member_files where member_id = $1 and kind = 'company_doc' and doc_type = $2 returning file",
      [memberId, docType])).rows.map((r) => r.file);
    await tx.query("insert into member_files (member_id, kind, doc_type, file, created_at) values ($1, 'company_doc', $2, $3, $4)", [memberId, docType, name, clock.now()]);
    // the chat record no longer points at the file (the simulator and chat views cannot show it)
    await tx.query(
      `update messages set body = jsonb_build_object('kind', kind, 'private', true, 'purpose', 'company_doc')
       where phone = $1 and kind in ('image', 'document') and body->>'file' = $2`, [phone, name]);
  });
  for (const f of replaced) if (f !== name) rmSync(path.join(privateDir(), path.basename(f)), { force: true });
}

/** The certificate types this company has sent, in the order of DOC_TYPES. */
export async function docsOf(memberId: number): Promise<DocType[]> {
  const db = await getDb();
  const have = new Set((await db.query<{ doc_type: DocType }>("select doc_type from member_files where member_id = $1 and kind = 'company_doc'", [memberId])).rows.map((r) => r.doc_type));
  return DOC_TYPES.filter((d) => have.has(d));
}
