// The property sheet (PDF p2): Property ID, details, first photo and a QR code that opens a WhatsApp
// chat with the agent pre-filled "PROPERTY AMB-1001". Built as HTML and printed by headless Edge,
// so Tamil text and the ₹ sign render with Windows' own fonts (Nirmala UI).
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import QRCode from 'qrcode';
import { config, filesDir } from '../config.js';

const run = promisify(execFile);

/**
 * What the QR holds. With the agent's number: a click-to-chat link (WhatsApp FAQ format
 * https://wa.me/<digits>?text=<url-encoded>). Without it (not set yet): the plain text to send.
 */
export function qrContent(propertyId: string): string {
  const text = `PROPERTY ${propertyId}`;
  return config.agentWhatsAppNumber ? `https://wa.me/${config.agentWhatsAppNumber}?text=${encodeURIComponent(text)}` : text;
}

export const qrPng = (propertyId: string) => QRCode.toBuffer(qrContent(propertyId), { margin: 1, width: 360, errorCorrectionLevel: 'M' });

export interface SheetData {
  propertyId: string; title: string; price: string; size?: string; area: string; description?: string;
  listedBy: string; validUntil: string; photoFile?: string;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function html(d: SheetData, qrDataUrl: string): string {
  const photo = d.photoFile && existsSync(path.join(filesDir(), d.photoFile))
    ? `data:image/${path.extname(d.photoFile).slice(1).replace('jpg', 'jpeg')};base64,${readFileSync(path.join(filesDir(), d.photoFile)).toString('base64')}` : '';
  const how = config.agentWhatsAppNumber ? 'Scan with your phone camera to ask on WhatsApp' : `Send "PROPERTY ${d.propertyId}" to ${config.agentName} on WhatsApp`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
  @page { size: A4; margin: 16mm; }
  body { font-family: "Segoe UI", "Nirmala UI", "Noto Sans Tamil", sans-serif; color: #1d2327; margin: 0; }
  .top { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 3px solid #0f6b5f; padding-bottom: 8px; }
  .id { font-size: 34px; font-weight: 700; letter-spacing: .02em; }
  .agent { color: #667781; font-size: 14px; }
  h1 { font-size: 24px; margin: 18px 0 4px; }
  .price { font-size: 28px; font-weight: 700; color: #0f6b5f; margin: 4px 0 12px; }
  .grid { display: grid; grid-template-columns: 1fr 260px; gap: 22px; align-items: start; }
  .photo { width: 100%; max-height: 320px; object-fit: cover; border-radius: 10px; border: 1px solid #e3e6e8; }
  table { border-collapse: collapse; width: 100%; margin-top: 12px; font-size: 15px; }
  td { padding: 7px 4px; border-bottom: 1px solid #e3e6e8; } td:first-child { color: #667781; width: 34%; }
  .qr { text-align: center; border: 1px solid #e3e6e8; border-radius: 10px; padding: 14px; }
  .qr img { width: 220px; height: 220px; }
  .qr p { margin: 8px 0 0; font-size: 13px; }
  .ta { color: #3b4a4f; }
  .badge { display: inline-block; background: #e3f4ee; color: #067647; border-radius: 12px; padding: 2px 10px; font-size: 13px; }
  .foot { margin-top: 26px; color: #667781; font-size: 12px; border-top: 1px solid #e3e6e8; padding-top: 8px; }
  </style></head><body>
  <div class="top"><div class="id">${esc(d.propertyId)}</div><div class="agent">${esc(config.agentName)} · ${esc(config.launchArea)}</div></div>
  <div class="grid"><div>
    <h1>${esc(d.title)}</h1>
    <div class="price">${esc(d.price)}</div>
    ${photo ? `<img class="photo" src="${photo}">` : ''}
    <table>
      <tr><td>Area / பகுதி</td><td>${esc(d.area)}</td></tr>
      ${d.size ? `<tr><td>Size / அளவு</td><td>${esc(d.size)}</td></tr>` : ''}
      ${d.description ? `<tr><td>Details / விவரம்</td><td>${esc(d.description)}</td></tr>` : ''}
      <tr><td>Listed by</td><td><span class="badge">${esc(d.listedBy)}</span></td></tr>
      <tr><td>Valid until</td><td>${esc(d.validUntil)}</td></tr>
    </table>
  </div>
  <div class="qr"><img src="${qrDataUrl}">
    <p><b>${esc(how)}</b></p>
    <p class="ta">விவரம் அறிய WhatsApp-ல் "PROPERTY ${esc(d.propertyId)}" என்று அனுப்பவும்</p>
  </div></div>
  <div class="foot">Only ID-verified owners and brokers can list. Your number is shared with the lister only when you choose to enquire. "ID Verified" means the lister's identity was checked; it is not a police check.</div>
  </body></html>`;
}

async function waitForFile(file: string, ms: number): Promise<boolean> {
  let last = -1;
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    if (!existsSync(file)) continue;
    const size = statSync(file).size;
    if (size > 0 && size === last) return true;
    last = size;
  }
  return false;
}

/** Writes sheet-<id>.pdf into the files folder and returns its file name. Throws if the browser is missing. */
export async function renderSheet(d: SheetData): Promise<string> {
  if (!existsSync(config.pdfBrowser)) throw new Error(`PDF browser not found at ${config.pdfBrowser} (set PDF_BROWSER in .env)`);
  const work = path.join(os.tmpdir(), `household-sheet-${process.pid}-${Date.now()}`);
  mkdirSync(work, { recursive: true });
  mkdirSync(filesDir(), { recursive: true });
  const name = `sheet-${d.propertyId}.pdf`;
  const out = path.join(filesDir(), name);
  try {
    const page = path.join(work, 'sheet.html');
    writeFileSync(page, html(d, await QRCode.toDataURL(qrContent(d.propertyId), { margin: 1, width: 360 })), 'utf8');
    const tmp = path.join(work, name); // printed here first: a failed re-render must not remove the current sheet
    // Own throwaway profile: never touches the user's Edge, and works while Edge is open.
    await run(config.pdfBrowser, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      `--user-data-dir=${path.join(work, 'profile')}`, '--no-pdf-header-footer', '--print-to-pdf-no-header',
      `--print-to-pdf=${tmp}`, pathToFileURL(page).href], { timeout: 60_000, windowsHide: true });
    // Newer Edge versions return before the PDF is on disk: wait for it (and for it to stop growing).
    if (!(await waitForFile(tmp, 30_000))) throw new Error('The browser did not write the PDF');
    copyFileSync(tmp, out); // replaces the old sheet only once the new one is complete
    return name;
  } finally {
    try { rmSync(work, { recursive: true, force: true }); } catch { /* the profile may still be locked for a moment */ }
  }
}
