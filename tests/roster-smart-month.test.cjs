const { test } = require('node:test');
const assert = require('node:assert/strict');
const modelModule = import('../js/roster-model.js');
const optimizeModule = import('../js/roster-smart-fixes.js');

async function fixture(team, withManual = false) {
  const { seed, contextFor, key, weekday } = await modelModule;
  const model = seed();
  model.people = model.people.filter(p => p.team === team).slice(0, 2);
  model.leave = {};
  const context = contextFor(model, team, '2027-01');
  const [a, b] = context.people, group = a.group;
  const jobs = context.catalog.filter(s => s.kind === 'work'), [first, second] = jobs;
  const date = '2027-01-05';
  for (const day of context.dates) for (const person of context.people) {
    const k = key(person.id, day);
    const off = person === a ? [1, 2].includes(weekday(day)) : [0, 6].includes(weekday(day));
    context.draft.cells[k] = off ? 'OFF' : first.id;
    context.draft.sources[k] = 'generated';
  }
  for (const shift of [first, second]) context.draft.coverage[`${group}|${date}|${shift.id}`] = { min: 1, target: 1 };
  context.leave[key(b.id, '2027-01-08')] = context.draft.cells[key(b.id, '2027-01-08')] = 'AL';
  context.draft.locks[key(b.id, date)] = true;
  if (withManual) context.draft.sources[key(a.id, date)] = 'manual';
  return { context, date, a, b, group, second, key };
}

for (const team of ['Affiliate', 'CSP']) test(`${team}: coordinate whole-month shift and generated OFF-pair changes`, async () => {
  const { optimizeAdjustments } = await optimizeModule;
  const { validate } = await import('../js/roster-generator.js');
  const { context, date, a, b, key, second } = await fixture(team);
  const before = structuredClone(context);
  const result = optimizeAdjustments(context, { keepAssigned: true });
  assert.ok(result.before.errors.length > 0);
  assert.equal(result.plan?.errors.length, 0, JSON.stringify(result.plan?.errors));
  assert.equal(result.plan.cells[key(a.id, date)], second.id);
  assert.equal(result.plan.cells[key(b.id, date)], before.draft.cells[key(b.id, date)]);
  assert.equal(result.plan.cells[key(b.id, '2027-01-08')], 'AL');
  assert.ok(result.plan.changes.filter(c => c.off).length >= 2);
  assert.equal(result.plan.exceptions.length, 0);
  assert.equal(validate(context, result.plan.cells).errors.length, 0);
  assert.deepEqual(context, before);
});

test('manual changes are only offered as a separate validated alternative', async () => {
  const { optimizeAdjustments } = await optimizeModule;
  const { context, date, a, key } = await fixture('Affiliate', true);
  const result = optimizeAdjustments(context);
  assert.ok(!result.plan || result.plan.cells[key(a.id, date)] === 'OFF');
  assert.equal(result.manualPlan?.errors.length, 0);
  assert.deepEqual(result.manualPlan.changes.filter(c => c.manual).map(c => c.key), [key(a.id, date)]);
  assert.equal(context.draft.cells[key(a.id, date)], 'OFF');
  const historic = optimizeAdjustments(context, { today: '2027-01-06' });
  assert.ok(!historic.manualPlan || historic.manualPlan.cells[key(a.id, date)] === 'OFF');
});

test('weekly proof separates a date-only OFF-cap exception from mandatory coverage', async () => {
  const { optimizeAdjustments, provenOffCapConflicts } = await optimizeModule;
  const { context, group } = await fixture('Affiliate');
  context.draft.coverage = {};
  for (const date of context.dates.filter(d => d >= '2027-01-04' && d <= '2027-01-10')) context.draft.demand[`${group}|${date}`] = { maxOff: 0 };
  assert.ok(provenOffCapConflicts(context).some(proof => proof.date === '2027-01-04'));
  const result = optimizeAdjustments(context);
  assert.equal(result.plan?.errors.length, 0);
  assert.equal(result.plan.exceptions.reduce((n, change) => n + change.code - change.old, 0), 4);
  assert.ok(result.plan.exceptions.every(change => change.date >= '2027-01-04' && change.date <= '2027-01-10'));
  assert.equal(context.draft.demand[`${group}|2027-01-04`].maxOff, 0);
});

test('diagnostic replay preserves an existing historical exception anonymously', async () => {
  const { createDiagnosticBundle, readDiagnosticBundle } = await import('../js/roster-diagnostic-bundle.js');
  const { context, a } = await fixture('Affiliate');
  context.draft.rules.approvedOpeningOff = { [a.id]: '2027-01-01' };
  const text = createDiagnosticBundle(context, { strategy: 'balanced' });
  assert.ok(!text.includes(a.id));
  assert.deepEqual(readDiagnosticBundle(text).context.draft.rules.approvedOpeningOff, { 'Staff-01': '2027-01-01' });
});
