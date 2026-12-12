// Every incoming message (real WhatsApp or simulator) enters here.
import { randomUUID } from 'node:crypto';
import { route } from '../conversation/router.js';
import { markInbound, upsertContact } from './contacts.js';
import { storeMessage } from './outbox.js';
import type { Inbound } from './types.js';

// One message at a time per phone, so quick double-taps can't race on conversation state.
const queues = new Map<string, Promise<unknown>>();

function serial<T>(phone: string, task: () => Promise<T>): Promise<T> {
  const prev = queues.get(phone) ?? Promise.resolve();
  const next = prev.then(task, task);
  const tail = next.catch(() => {});
  queues.set(phone, tail);
  tail.then(() => { if (queues.get(phone) === tail) queues.delete(phone); });
  return next;
}

/** Returns false if this message was already processed (Meta retries webhooks). */
export function handleInbound(inbound: Inbound): Promise<boolean> {
  return serial(inbound.phone, async () => {
    await upsertContact(inbound.phone, inbound.channel, inbound.profileName);
    const { phone, channel, externalId, profileName, ...content } = inbound;
    const stored = await storeMessage({
      phone, direction: 'in', channel, kind: content.kind, body: content,
      status: 'received', error: null, externalId: externalId ?? `${channel}-${randomUUID()}`,
    });
    if (!stored) return false;
    await markInbound(phone);
    await route(inbound);
    return true;
  });
}
