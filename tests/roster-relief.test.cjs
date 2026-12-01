const test = require('node:test');
const assert = require('node:assert/strict');
const model = import('../js/roster-model.js');
const generator = import('../js/roster-generator.js');
const relief = import('../js/roster-relief.js');
const bundles = import('../js/roster-diagnostic-bundle.js');
const date = '2026-12-01', a = 'SYN-001', b = 'SYN-011';
const move = (person, to, day = date) => ({ person, to, date: day });
const oldKey = a + '|' + date, newKey = b + '|' + date;

async function fixture() {
  const { seed, contextFor, weekday, key } = await model;
  const state = seed();
  state.people = state.people.filter(p => [a, b, 'SYN-019'].includes(p.id));
  state.groups.push({ id: 'pkr', team: 'Affiliate', name: 'PKR' });
  const ctx = contextFor(state, 'Affiliate', '2026-12');
  for (const p of ctx.people) for (const d of ctx.dates) {
    ctx.draft.cells[key(p.id, d)] = [0, 6].includes(weekday(d)) ? 'OFF' : p.id === a ? 'AM' : 'AM1';
  }
  ctx.draft.demand['new|' + date] = { minWork: 1 };
  ctx.draft.coverage['pkr|' + date + '|AM'] = { enabled: false };
  ctx.draft.coverage['pkr|' + date + '|AM1'] = { min: 1, target: 1, max: 1 };
  return { ctx, state };
}

test('coordinated date-specific relief finds a swap, never double-counts, and leaves monthly groups unchanged', async () => {
  const { ctx, state } = await fixture();
  const { reliefTrial, recommendRelief } = await relief;
  const { validate, generateCandidates, generate, staffingPreflight } = await generator;
  assert.equal(validate(ctx).errors.length, 1);
  assert.match(validate(ctx).errors[0].label, /PKR.*AM1.*0\/1/);
  const initial = structuredClone(state);
  assert.ok(reliefTrial(ctx, [move(b, 'pkr')]).violations.some(r => r.group === 'new' && r.shift === 'Working staff'));
  const plan = recommendRelief(ctx, ctx.draft.cells);
  assert.deepEqual(plan.moves, [move(a, 'new'), move(b, 'pkr')]);
  assert.deepEqual(state, initial);
  assert.equal(recommendRelief(ctx, ctx.draft.cells, { protectedGroups: ['new'] }), null);
  const counts = Object.fromEntries(plan.after.daily.filter(d => d.date === date).map(d => [d.group, d.working]));
  assert.deepEqual(counts, { old: 0, new: 1, pkr: 1, unassigned: 0 });
  assert.equal(validate(plan.context).errors.length, 0);
  assert.deepEqual(staffingPreflight(plan.context).empty, []);
  const generated = generateCandidates(plan.context, { strategy: 'balanced' });
  assert.equal(generated.status, 'feasible');
  assert.equal(generated.candidates[0].cells[oldKey], 'AM');
  assert.equal(generated.candidates[0].cells[newKey], 'AM1');
  const fallback = generate(plan.context, { keepAssigned: true });
  assert.equal(fallback.status, 'feasible');
  assert.equal(fallback.cells[oldKey], 'AM');
  assert.deepEqual(plan.context.people.map(p => p.group), ['old', 'new']);
  assert.ok(reliefTrial(plan.context, [move(b, '')]).violations.some(r => r.group === 'pkr'));
});

test('relief rejects unsafe dates, leave, shifts, locks, duplicates and out-of-team moves', async () => {
  const { ctx } = await fixture();
  const { reliefTrial } = await relief;
  const probe = (edit, moves = [move(a, 'new')]) => {
    const changed = structuredClone(ctx);
    edit(changed);
    return reliefTrial(changed, moves);
  };
  assert.ok(probe(() => {}, [move(a, 'csp')]).error);
  assert.ok(probe(() => {}, [move('SYN-019', 'old')]).error);
  assert.ok(probe(() => {}, [move(a, 'new'), move(a, 'pkr')]).error);
  assert.ok(probe(() => {}, [move(a, 'new', '2026-12-05')]).error); // OFF
  for (const leave of ['AL', 'UL', 'SL']) assert.ok(probe(c => { c.draft.cells[oldKey] = leave; }).error);
  assert.ok(probe(c => { c.leave[oldKey] = 'UL'; }).error);
  assert.ok(probe(c => { c.draft.locks[oldKey] = true; }).error);
  assert.ok(probe(c => { c.draft.staffLocks[a] = true; }).error);
  assert.ok(probe(c => { c.draft.leaveOverrides[oldKey] = { original: 'UL', replacement: 'AM' }; }).error);
  assert.ok(probe(c => { c.draft.preferences[a] = { fixed: 'PM' }; }).error);
  assert.ok(probe(c => { c.draft.preferences[a] = { allowed: ['PM'] }; }).error);
  assert.ok(probe(c => { c.draft.coverage['new|' + date + '|AM'] = { enabled: false }; }).error);
  assert.ok(probe(c => { c.draft.coverage['old|' + date + '|AM'] = { enabled: false }; }).error);
  assert.match(probe(c => { c.previous[a + '|2026-11-30'] = 'PM'; }).error, /scheduling conflicts/);
  assert.match(probe(c => {
    for (const day of ['05', '06', '07']) c.draft.cells[a + '|2026-12-' + day] = 'AM';
  }).error, /scheduling conflicts/);
  assert.ok(probe(c => { c.draft.coverage['new|' + date + '|AM'] = { max: 0 }; }).violations.length);
  assert.ok(probe(c => { c.draft.coverage['old|' + date + '|AM'] = { min: 1, target: 1 }; }).violations.length);
});

test('relief round-trips through draft restoration, snapshot and diagnostic replay without rewriting memberships', async () => {
  const { ctx, state } = await fixture();
  const { recommendRelief } = await relief;
  const { save, restore, snapshot, contextFor, transfer } = await model;
  const { createDiagnosticBundle, readDiagnosticBundle } = await bundles;
  const { validate } = await generator;
  const storage = { setItem(k, v) { this[k] = v; }, getItem(k) { return this[k]; } };
  const plan = recommendRelief(ctx, ctx.draft.cells);
  ctx.draft.relief = plan.context.draft.relief;
  save(storage, state, ctx.team, ctx.month);
  const restored = restore(storage).model, next = contextFor(restored, ctx.team, ctx.month);
  assert.deepEqual(next.draft.relief, ctx.draft.relief);
  assert.deepEqual(restored.memberships, state.memberships);
  assert.deepEqual(snapshot(next).planning.relief, ctx.draft.relief);
  const bundle = createDiagnosticBundle(next, { strategy: "balanced" }), replay = readDiagnosticBundle(bundle);
  assert.doesNotMatch(bundle, /SYN-001|Avery Vale/);
  assert.equal(validate(replay.context).errors.length, 0);
  assert.deepEqual(replay.context.draft.relief['Staff-01|' + date], { from: 'old', to: 'new', shift: 'AM' });
  transfer(restored, a, 'pkr', ctx.month);
  const changed = contextFor(restored, ctx.team, ctx.month);
  assert.ok(validate(changed).errors.some(e => e.type === 'relief' && e.cell === oldKey));
  delete ctx.draft.relief;
  save(storage, state, ctx.team, ctx.month);
  assert.deepEqual(restore(storage).model.drafts['Affiliate|2026-12'].relief, {});
});
