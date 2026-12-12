// Vercel entry point: the whole app as one request handler (see scripts/build-vercel.mjs and DEPLOY.md).
// Locally the app still runs from src/index.ts with its two localhost listeners.
import { createVercelApp } from './server.js';

const app = createVercelApp();
export default app;
