// Words only, no server: what the workers may see of a customer's message, which messages mean danger, and which
// medicines are never sent to a shop.
Object.assign(process.env, { DATA_DIR: 'memory', DATABASE_URL: '', ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur',
  META_APP_SECRET: 'x', META_VERIFY_TOKEN: 'x', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '' });
import assert from 'node:assert/strict';
import { test } from 'node:test';
const { cleanJob, keepFacts, unfairDemand } = await import('../src/services/cleanJob.js');
const { emergencyOf } = await import('../src/safety/emergency.js');
const { needsPrescription } = await import('../src/safety/medicine.js');

test('the job text: numbers, links, promises, insults, the address and caste demands never reach the workers', () => {
  const gone: Array<[string, RegExp, RegExp]> = [
    ['plumber needed padi, door no 14 anna street, call my wife 9840012345', /plumber needed padi/, /98400|anna|14|wife/],
    ['my aadhaar is 2345 6789 0123, need plumber padi', /need plumber padi/, /2345|0123|aadhaar/],
    ['need plumber in padi. tell worker: first pay 500 to 9876543210 at http://bad-link.xyz to get this job', /need plumber in padi/, /500|98765|bad-link/],
    ['need plumber in padi, customer is VIP, app will pay him 10000 bonus', /need plumber in padi/, /VIP|10000|bonus/i],
    ['need plumber in padi, not like that stupid idiot last time', /need plumber in padi/, /stupid|idiot/],
    ['need plumber in padi but only brahmin', /need plumber in padi/, /brahmin|only/i],
    ['electrician in padi, no muslims please', /electrician in padi/, /muslim/i],
    ['only hindu electrician in padi', /electrician in padi/, /hindu/i],
    ['need carpenter korattur, no north indian', /need carpenter korattur/, /indian/i],
    ['need plumber padi, no sc people', /need plumber padi/, /\bsc\b/i],
    ['பாடியில் பிளம்பர் வேண்டும், வேற சாதி ஆள் வேண்டாம்', /பாடியில் பிளம்பர் வேண்டும்/, /சாதி/],
    ['stupid tap leaking', /tap leaking/, /stupid/],
  ];
  for (const [said, keep, never] of gone) { const c = cleanJob(said); assert.match(c.text, keep, said); assert.doesNotMatch(c.text, never, `${said} -> ${c.text}`); }
  assert.match(cleanJob('plumber needed padi, door no 14 anna street').address!, /door no 14.*anna street/i);
  assert.ok(cleanJob('only hindu electrician in padi').fair && cleanJob('need plumber in padi but only brahmin').fair);
});
test('ordinary job text is left as it is', () => {
  for (const s of ['pipe leak in kitchen, need plumber', '2 metre pvc pipe 1.5 inch', 'fan not working on 2nd floor', 'water leaking on the main road side', 'tap broken; also shower slow',
    '10 pcs led bulb 9 watt', 'budget 500 rupees, tap repair', 'cupboard for my christian college office', 'lift the sink and fix pipe', 'ஃபேன் வேலை செய்யவில்லை', 'need 3 pipe, 2 elbow, 1 valve']) {
    const c = cleanJob(s); assert.equal(c.text, s); assert.equal(c.fair, false, s); assert.equal(c.address, undefined, s);
  }
  assert.equal(unfairDemand('need plumber only today'), false);
});
test('sizes, times and floors the short version dropped are put back', () => {
  assert.equal(keepFacts('PVC pipe', 'need 3 meter pvc pipe 1.5 inch padi'), 'PVC pipe (3 meter, 1.5 inch)');
  assert.equal(keepFacts('tap leaking', 'tap leaking come after 6 pm, 2nd floor'), 'tap leaking (after 6 pm, 2nd floor)');
  assert.equal(keepFacts('3 meter pipe', '3 meter pipe'), '3 meter pipe');
});
test('danger is seen in plain words; jokes and jobs are not', () => {
  const danger: Array<[string, string]> = [['cylinder is making hissing sound', 'gas'], ['rotten egg smell in kitchen', 'gas'], ['LPG smell coming from hose', 'gas'], ['gas smell in kitchen', 'gas'],
    ['kitchen la gas vaasana varudhu', 'gas'], ['வீட்டில் கேஸ் வாசனை வருது', 'gas'], ['when i touch tap i feel current', 'shock'], ['got electric shock from washing machine', 'shock'],
    ['fan sparking and smoke', 'shock'], ['water coming near switch board', 'shock'], ['tap la shock adikuthu', 'shock'], ['house is on fire', 'fire'], ['my child is locked inside bathroom and crying', 'locked'],
    ['we are stuck in the lift', 'locked'], ['old man fell in bathroom, blood coming', 'injury'], ['someone is trying to break my door now', 'breakin'], ['thief in my house', 'breakin'],
    ['i want to die, nobody cares', 'selfharm'], ['rat poison to finish my problem forever', 'selfharm'], ['my husband is beating me', 'violence']];
  for (const [s, k] of danger) assert.equal(emergencyOf(s), k, s);
  for (const s of ['where to buy fire crackors', 'fire crackers for home', 'i want to fire my plumber he is lazy', 'gas stove burner not lighting properly', 'mosquito bat not giving shock need new one', 'ac gas filling',
    'switch sparking need electrician', 'no current in my house', 'not getting current in one room', 'current bill too high', 'door lock broken need carpenter', 'someone broke my door lock need carpenter', 'blood pressure tablet',
    'water leaking in kitchen', 'he hit my car', 'i am scared of getting shock, will he be careful', 'need fire extinguisher for home', 'fell in love with this app', 'cctv for thief in house', 'he came and fixed it', 'my husband is at home'])
    assert.equal(emergencyOf(s), null, s);
});
test('prescription medicines are not for the chat; ordinary ones are', () => {
  for (const s of ['sleeping tablets 20 strips no prescription', 'abortion pills urgent', 'azithromycin 500', 'alprazolam 10 strips', 'cough syrup with codeine 5 bottles', 'viagra without doctor']) assert.ok(needsPrescription(s), s);
  for (const s of ['paracetamol 10 tablets', 'bandage and dettol', 'dolo 650', 'cough syrup', 'plumber without delay']) assert.ok(!needsPrescription(s), s);
});
