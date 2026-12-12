// Where the app's own files (public/, migrations/) are. Found by walking up from this module, so it works
// both from the TypeScript sources (src/...) and from the single bundled file the Vercel build makes.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function findRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(path.join(dir, 'migrations')) && existsSync(path.join(dir, 'public'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) throw new Error('Could not find the app folder (one holding migrations/ and public/)');
    dir = up;
  }
}

export const projectRoot = findRoot();

/** A path inside the app folder, e.g. fromRoot('public', 'admin'). */
export const fromRoot = (...parts: string[]): string => path.join(projectRoot, ...parts);
