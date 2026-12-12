// Typed property requests are read without the AI; jobs and shop items are left alone.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur',
});

import assert from 'node:assert/strict';
import { test } from 'node:test';

const { readPropertyText } = await import('../src/property/readText.js');
const read = (t: string) => {
  const r = readPropertyText(t);
  return r && { ...r, place: r.place?.name };
};

test('property requests in English, Tanglish and Tamil', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['i need to house for rent', { want: 'rent', ptype: 'house' }],
    ['2bhk flat vaadagaiku Padi la 15k', { want: 'rent', ptype: 'flat', bhk: 2, budget: 15000, place: 'Padi' }],
    ['plot vaanganum Avadi budget 45 lakh', { want: 'buy', ptype: 'plot', budget: 4500000, place: 'Avadi' }],
    ['I want to rent out my house', { want: 'rent_out', ptype: 'house' }],
    ['want to lease my plot', { want: 'rent_out', ptype: 'plot' }],
    ['sell my flat in Korattur', { want: 'sell', ptype: 'flat', place: 'Korattur' }],
    ['room for rent near Ambattur OT under 8000', { want: 'rent', budget: 8000, place: 'Ambattur OT' }],
    ['veedu vaadagaiku venum', { want: 'rent', ptype: 'house' }],
    ['வாடகைக்கு வீடு வேண்டும்', { want: 'rent', ptype: 'house' }],
    ['3 bhk for sale mogappair 600037', { want: 'buy', bhk: 3, place: 'Mogappair' }], // the PIN code is not a price
    ['need a flat to buy around 60L', { want: 'buy', ptype: 'flat', budget: 6000000 }],
  ];
  for (const [t, want] of cases) {
    const r = read(t);
    assert.ok(r, t);
    for (const [k, v] of Object.entries(want)) assert.equal((r as any)[k], v, `${t}: ${k}`);
  }
});

test('jobs and shop items are not property', () => {
  for (const t of ['buy house paint', 'need plumber at home', 'pipe leak need plumber now', 'buy medicine for home', 'house wiring problem',
    'AC not working in my rented house', 'is it free?', 'Ravi Kumar'])
    assert.equal(readPropertyText(t), null, t);
});
