// One turn of the chat: a person wrote or tapped something, and our answer to it. The first message of the answer
// waits until about two seconds after theirs, like a person who reads before writing (config.replyPauseMs).
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Inbound } from '../messaging/types.js';

export interface Turn { phone: string; at: number; inbound: Inbound; answered: boolean; aiRead: boolean; private: boolean; over: boolean; voice?: boolean; upTo?: number }
const turns = new AsyncLocalStorage<Turn>();

/** The turn going on for this phone (alerts to other people are not part of it). */
export const turnOf = (phone: string): Turn | undefined => { const x = turns.getStore(); return x && !x.over && x.phone === phone ? x : undefined; };
/** An AI call has read this message already. */
export const aiReadIt = (): void => { const x = turns.getStore(); if (x) x.aiRead = true; };

/** Came in while joining or writing to the team: it never reaches the AI, also when it ends that part. */
export const keepPrivate = (): void => { const x = turns.getStore(); if (x) x.private = true; };

/** They spoke: the answers of this turn are spoken too. inbound: what was said, in place of the tap. upTo: the message
 *  id of the voice note, once they said we heard it right: the words answer what was on their screen before it. */
export const speakTurn = (inbound?: Inbound, upTo?: number): void => { const x = turns.getStore(); if (x) { x.voice = true; if (inbound) x.inbound = inbound; if (upTo) x.upTo = upTo; } };
/** Only messages before this id were on their screen when they said it (no limit for typed words). */
export const seenUpTo = (phone: string): number => turnOf(phone)?.upTo ?? Number.MAX_SAFE_INTEGER;

/** A message handled inside another ("yes" that stands for a button) stays part of the same turn. */
export async function inTurn(inbound: Inbound, run: () => Promise<void>): Promise<void> {
  if (turnOf(inbound.phone)) return run();
  const x: Turn = { phone: inbound.phone, at: Date.now(), inbound, answered: false, aiRead: false, private: false, over: false };
  await turns.run(x, async () => { try { await run(); } finally { x.over = true; } });
}
