// Tests sign in like a real admin: a throwaway admin with a randomly generated password, a real
// POST /login, and the session cookie added to every request to that test server. No bypass.
import { randomBytes } from 'node:crypto';

/** The password of the last admin made here, for actions that ask for it again. */
export let testPassword = '';

export async function signInForTests(base: string): Promise<string> {
  const { createAdmin } = await import('../src/admin/auth.js');
  const name = `tester${randomBytes(3).toString('hex')}`;
  const password = randomBytes(18).toString('base64');
  await createAdmin(name, password);
  testPassword = password;
  const res = await fetch(`${base}/login`, {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ name, password }).toString(),
  });
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
  if (!cookie.startsWith('hh_session=')) throw new Error(`Test sign-in failed (${res.status})`);
  const original = globalThis.fetch;
  globalThis.fetch = ((input: any, init: RequestInit = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(base)) return original(input, init);
    const headers = new Headers(init.headers);
    if (!headers.has('cookie')) headers.set('cookie', cookie);
    return original(input, { ...init, headers });
  }) as typeof fetch;
  return name;
}
