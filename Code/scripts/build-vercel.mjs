// Builds the app for Vercel using the Build Output API (https://vercel.com/docs/build-output-api):
//   .vercel/output/config.json                every path goes to the one function
//   .vercel/output/functions/index.func/      src/vercel.ts bundled into index.mjs, plus public/ and migrations/
// Vercel runs this as the build command (see vercel.json). Run it locally with: npm run build:vercel
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, '.vercel', 'output');
const func = path.join(out, 'functions', 'index.func');

rmSync(out, { recursive: true, force: true });
mkdirSync(func, { recursive: true });
mkdirSync(path.join(out, 'static'), { recursive: true });

await build({
  entryPoints: [path.join(root, 'src', 'vercel.ts')],
  outfile: path.join(func, 'index.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  // PGlite (the local database) is never used on Vercel: there DATABASE_URL points at Supabase.
  // pg-native is an optional add-on of pg that this app does not use.
  external: ['@electric-sql/pglite', '@electric-sql/pglite-postgis', 'pg-native'],
  // CommonJS packages (express, pg) call require() for Node's own modules; give the ESM bundle one.
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  logLevel: 'warning',
});

// The app finds these next to itself (src/paths.ts looks for a folder holding migrations/ and public/).
cpSync(path.join(root, 'public'), path.join(func, 'public'), { recursive: true });
cpSync(path.join(root, 'migrations'), path.join(func, 'migrations'), { recursive: true });

writeFileSync(path.join(func, '.vc-config.json'), JSON.stringify({
  runtime: 'nodejs22.x',
  handler: 'index.mjs',
  launcherType: 'Nodejs',
  shouldAddHelpers: false,
  supportsResponseStreaming: true,
  maxDuration: 60,
  // Run next to the database: every request makes several queries, so distance adds up fast.
  // The Supabase project is in Tokyo (ap-northeast-1) = Vercel hnd1. A prebuilt function like this one
  // ignores the dashboard's Function Region setting, so it is set here. Change with FUNCTION_REGION.
  regions: [process.env.FUNCTION_REGION || 'hnd1'],
}, null, 2));

writeFileSync(path.join(out, 'config.json'), JSON.stringify({
  version: 3,
  routes: [{ src: '/(.*)', dest: '/index' }],
}, null, 2));

console.log(`Vercel build ready: ${path.relative(root, out)}`);
