// Wording: a count of 1 reads "1 more person", not "1 more people", in English and Tamil.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur',
});

import assert from 'node:assert/strict';
import { test } from 'node:test';

const { t, allTexts } = await import('../src/i18n.js');

test('a count of 1 uses the singular wording', () => {
  assert.equal(t('en', 'svc_still_looking', { n: 1 }), 'We are still on it, and are now checking with 1 more person near you.');
  assert.equal(t('en', 'svc_still_looking', { n: 3 }), 'We are still on it, and are now checking with 3 more people near you.');
  assert.match(t('en', 'svc_checking', { n: 1, category: 'Plumber' }), /^We are checking with 1 verified person near you for: Plumber\./);
  assert.match(t('en', 'shop_checking', { n: 1, item: 'tap' }), /^We are checking with 1 verified shop near you/);
  assert.equal(t('en', 'shop_still_looking', { n: 1 }), 'We are still on it, and are now checking with 1 more shop near you.');
  assert.equal(t('en', 's_links', { n: 1, area: 'Padi' }), '1 verified option near Padi:');
  assert.equal(t('en', 's_links', { n: 3, area: 'Padi' }), '3 verified options near Padi:');
  assert.equal(t('en', 's_links_more', { n: 1, area: 'Padi' }), '1 more option near Padi:');
  assert.equal(t('en', 'ml_enquiries', { n: 1 }), 'chosen by 1 person');
  assert.match(t('ta', 'svc_still_looking', { n: 1 }), /ஒருவரிடம்/);
  assert.match(t('ta', 'svc_still_looking', { n: 4 }), /4 பேரிடம்/);
  assert.equal(t('en', 'svc_still_looking'), 'We are still on it, and are now checking with {n} more people near you.', 'no count: plural kept');
});

test('no "listing(s)" style wording left', () => {
  for (const s of allTexts()) assert.ok(!/\w\((s|கள்)\)/.test(s), s);
});
