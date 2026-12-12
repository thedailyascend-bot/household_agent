// Shop referrals: the requests page limited to shop item requests (same round-by-round view),
// with the customer's "did they have it?" answer. Point losses show on each shop's member page.
import { el } from '../app.js';
import { renderFor, onLive as requestsLive } from './requests.js';

export async function render(root, tools) {
  await renderFor(root, tools, 'shop');
  root.prepend(el('p', { class: 'muted small' },
    'Shops are asked "Do you have this in stock?". The customer is asked 24 hours later whether the shop had it; a "No" costs the shop 3 points (max 15 per 30 days, reversible on the Members page).'));
}
export const onLive = requestsLive;
