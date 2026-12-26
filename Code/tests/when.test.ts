// The wanted time, read from plain words (no AI). Now = Tue 23 Dec 2025, 11:00 am in India.
Object.assign(process.env, { DATA_DIR: 'memory', DATABASE_URL: '', ANTHROPIC_API_KEY: '', META_APP_SECRET: 'x', META_VERIFY_TOKEN: 'x' });
import assert from 'node:assert/strict';
import { test } from 'node:test';
const { specificWhen, readWhen } = await import('../src/services/when.js');
const { urgencyOf } = await import('../src/services/understand.js');
const now = new Date('2025-12-23T05:30:00Z');
const label = (s: string) => specificWhen(s, now)?.label;

test('dates, "mani", "after sunday" and "not today" are read right', () => {
  const want: Array<[string, string | undefined]> = [
    ['tomorrow 10am', 'Wed 24 Dec, 10:00 am'], ['today 5 pm', 'Tue 23 Dec, 5:00 pm'], ['sunday morning', 'Sun 28 Dec, morning'], ['naalai kaalai', 'Wed 24 Dec, morning'], ['நாளை மாலை', 'Wed 24 Dec, evening'],
    ['plumber padi on 25th dec at 11', 'Thu 25 Dec, 11:00 am'], ['dec 26 evening', 'Fri 26 Dec, evening'], ['on 25/12', 'Thu 25 Dec, 10:00 am'], ['on the 5th', 'Mon 5 Jan, 10:00 am'],
    ['plumber padi 3 mani', 'Tue 23 Dec, 3:00 pm'], ['naalai 9 mani', 'Wed 24 Dec, 9:00 am'], ['naalai kaalai 9 mani', 'Wed 24 Dec, 9:00 am'], ['tomorrow night 8 mani', 'Wed 24 Dec, 8:00 pm'], ['நாளை 9 மணி', 'Wed 24 Dec, 9:00 am'],
    ['electrician padi after sunday only', 'after Sun 28 Dec'], ['plumber in padi, not today, tomorrow', 'Wed 24 Dec, 10:00 am'], ['plumber in padi before 6pm i go office at 9', 'Tue 23 Dec, before 6:00 pm'],
    ['sat evening', 'Sat 27 Dec, evening'], ['come on sat', 'Sat 27 Dec, 10:00 am'],
  ];
  for (const [s, l] of want) assert.equal(label(s), l, s);
});
test('greetings, the story and names are not the time they want', () => {
  for (const s of ['good night sir, plumber needed right now in padi', 'good morning, need plumber', 'from morning no water, need plumber in padi now', 'last night pipe broke, send plumber padi', 'power gone since yesterday evening',
    'sun direct dish cable cut need electrician padi', 'mat la water leak, plumber padi, shop in sat colony', 'kaalaila irundhu thanni varala', 'pipe 2nd floor leaking', 'at 14 anna street padi', '2 bhk', 'fan slow at night now come immediately'])
    assert.equal(label(s), undefined, s);
  assert.equal(urgencyOf('from morning no water, need plumber in padi now'), 'now');
  assert.equal(urgencyOf('not today, tomorrow'), 'flexible');
  assert.ok(readWhen('off till monday', now));
});

const { notOffered } = await import('../src/services/understand.js');
test('what we do not offer is named; our own trades and items are not caught', () => {
  for (const s of ['washing machine not working', 'need a maid in padi', 'cook needed', 'need mason', 'bike repair', 'my scooty is not starting', 'need driver for one day trip from ambattur', 'tailor needed korattur blouse stitching',
    'need gardener to cut tree in padi', 'cctv camera installation in padi', 'lift not working in our apartment', 'borewell digging in padi', 'cotton saree for wedding', 'birthday cake 1kg', '2 beer bottles', 'petrol 2 litre', '1 kg tomato', 'milk 1 litre',
    'need home tuition teacher for my son in padi', 'my grandmother needs a nurse at home', 'packers and movers for house shifting', 'there is a snake in my house padi', 'chicken biryani 2 plate', 'gas stove burner not lighting properly'])
    assert.ok(notOffered(s), s);
  for (const s of ['fan not working', 'screw driver', 'washing machine tap leaking need plumber', 'tap for washing machine', 'plug point for tv', 'tv stand fixing', 'fridge not cooling', 'pipe leak in kitchen', 'drain cleaning', 'water tank cleaning', 'cement 1 bag',
    'need driver job', 'motor not working', 'borewell motor repair', 'notebook and pen', 'car porch light', '2 bhk for rent near lift', 'paracetamol', 'cupboard door broken', 'dolo 650', 'need carpenter for sofa', 'rice cooker plug burnt', 'geyser not heating', 'clothes drying rope hook'])
    assert.equal(notOffered(s), undefined, s);
});

const { splitNeeds } = await import('../src/services/understand.js');
test('two needs in one message; one need said in two ways stays one', async () => {
  const kinds = async (s: string) => (await splitNeeds(s))?.map((x) => x.u.categorySlug).join('+');
  assert.equal(await kinds('tap leaking need plumber and also need 2 led bulbs ambattur ot'), 'plumber+electrical');
  assert.equal(await kinds('need plumber and electrician in padi'), 'plumber+electrician');
  assert.equal(await kinds('fan not working, also door hinge broken need carpenter'), 'electrician+carpenter');
  for (const s of ['pipe leak in kitchen, need plumber', 'bulb fused, need electrician', 'fan and light not working', 'need 3 pipe, 2 elbow, 1 valve', 'door hinge broken, need carpenter', 'not plumber, need electrician', 'plumber or electrician', 'water leaking on switch, need electrician'])
    assert.equal(await kinds(s), undefined, s);
});
const { outsideArea } = await import('../src/services/outside.js');
test('places outside our areas', () => {
  assert.equal(outsideArea('need plumber in velachery'), 'Velachery'); assert.equal(outsideArea('ANNA NAGAR'), 'Anna Nagar');
  for (const s of ['need plumber padi', 'banner', 'sale memo', 'recommend me']) assert.equal(outsideArea(s), undefined, s);
});
const { choice } = await import('../src/flows/pickWorker.js');
test('choosing among the free workers in words', () => {
  const free = [{ id: 1, name: 'Ravi Kumar', distance_m: 900 }, { id: 2, name: 'Suresh Babu', distance_m: 400 }];
  const pick = (s: string, f = free) => { const c = choice(s, f); return c && c !== 'which' ? c.id : c; };
  for (const [s, id] of [['ok first one', 1], ['2', 2], ['second', 2], ['ravi', 1], ['Ravi please', 1], ['not ravi, the other one', 2], ['ravi vendam, suresh ok', 2], ['Ravi too costly, Suresh ok', 2], ['nearest', 2], ['nearest one please', 2], ['anyone is fine', 1], ['last one', 2], ['the first one please', 1]] as Array<[string, number]>)
    assert.equal(pick(s), id, s);
  for (const s of ['yes', 'ok', 'choose', 'yes ok']) { assert.equal(pick(s), 'which', s); assert.equal(pick(s, [free[0]!]), 1, s); }
  for (const s of ['is ravi good?', 'how many years experience ravi has', 'cancel', 'send all three', 'no wait dont cancel, i am thinking', 'not ravi', 'i need electrician also', 'come tomorrow', 'no', 'tap still leaking badly']) assert.equal(pick(s), null, s);
});
