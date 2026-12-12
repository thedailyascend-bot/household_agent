// Work that carries on after the response has gone (webhook processing, due timers).
// Locally the process keeps running, so the promise just runs. On Vercel a function may be frozen once it
// has answered, so the promise is handed to Vercel's waitUntil, which keeps the function alive until it ends.
// (The same lookup @vercel/functions does, without adding the package.)
const REQUEST_CONTEXT = Symbol.for('@vercel/request-context');

type Ctx = { get?: () => { waitUntil?: (p: Promise<unknown>) => void } | undefined };

export function background(task: Promise<unknown>, label = 'Background task'): void {
  const safe = task.catch((e) => console.error(`${label} failed:`, (e as Error)?.message ?? e));
  const ctx = (globalThis as Record<symbol, Ctx | undefined>)[REQUEST_CONTEXT];
  ctx?.get?.()?.waitUntil?.(safe);
}
