const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const m = import('../js/roster-model.js');
const g = import('../js/roster-generator.js');
const b = import('../js/roster-diagnostic-bundle.js');
const oldOptions = { strategy: 'balanced', group: 'old', keepAssigned: true };
const oldFixture = [
  'CCCOODDDDDOODDDDDOODDDDDOODDDDD', 'DDOOCCCCCOOBBBBBOOBBBBBOOBBBBBO',
  'AAAAAOOCLCCCOOCCCCCOOCCCCCOOCCC', 'BBBBOOCCCCCOOBBBBBOOBBBBBOOBBBB',
  'OODDDDDOOAAAAAOOAAAAAOOAAAAAOOA', 'AAAAOOAAAAAOOAAAAAOOAAAAAOOAAAA',
  'BBBBBOOBBBBBOOBBBBBOOBBBBBOOBBB', 'CCCOOBBBBBOOCCCCCOOCCCCCOOCCCCC',
  'OCCCCCOODDDDDOODDDDDOODDDDDOODD', 'DDOOAAAAAOOAAAAAOOAAAAAOOAAAAAO'
];

async function december() {
  const { seed, contextFor } = await m;
  const context = contextFor(seed(), 'Affiliate', '2026-12');
  for (const [i, day] of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].entries()) {
    context.draft.demand['old|' + day] = { workload: ['Normal', 'Busy', 'Very Busy', 'Busy', 'Normal', 'Quiet', 'Quiet'][i] };
  }
  return context;
}

async function baseline() {
  const version = '641b46b6fb475c693f0ebf35af2709bd2eb06b21';
  const urls = new Map();
  for (const file of ['roster-model', 'roster-weekly', 'roster-policy', 'roster-generator']) {
    const source = execFileSync('git', ['show', version + ':js/' + file + '.js'], { encoding: 'utf8' })
      .replace(/"\.\/(roster-[a-z]+)\.js"/g, (_, dep) => JSON.stringify(urls.get(dep)));
    urls.set(file, 'data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  }
  return import(urls.get('roster-generator'));
}

test('dated legacy coverage cannot certify a witness with obsolete Sunday-Monday OFF pairs', async t => {
  const { generateCandidates, validate } = await g, { key } = await m;
  const ctx = await december(), old = await baseline();
  const workCodes = ['AM', 'AM1', 'PM1', 'PM'];
  for (const [i, date] of ctx.dates.entries()) if (i >= 5) {
    for (const [n, code] of workCodes.entries()) {
      const exact = oldFixture.filter(row => row[i] === 'ABCD'[n]).length;
      ctx.draft.coverage['old|' + date + '|' + code] = { min: exact, target: exact, max: exact };
    }
  }
  const run = fn => {
    const start = performance.now(), result = fn(ctx, oldOptions);
    return { result, ms: Number((performance.now() - start).toFixed(1)) };
  };
  // Drive the historical solver to its step limit independently of CPU contention.
  const before = run((context, options) => {
    const clock = t.mock.method(performance, 'now', () => 0);
    try { return old.generateCandidates(context, options); }
    finally { clock.mock.restore(); }
  });
  const after = run(generateCandidates);
  assert.equal(before.result.status, 'timeout');
  assert.equal(before.result.steps, 60001);
  const best = after.result.candidates[0], metrics = best.metrics;
  assert.equal(metrics.completion, 100);
  const scope = { people: new Set(best.scopePeople), groups: best.scopeGroups };
  const legacyWitness = Object.fromEntries(best.scopePeople.flatMap((id, i) => ctx.dates.map((date, j) =>
    [key(id, date), ({A:'AM',B:'AM1',C:'PM1',D:'PM',O:'OFF',L:'AL'})[oldFixture[i][j]]])));
  assert.ok(validate(ctx, legacyWitness, scope).errors.some(e => /Monday-Sunday/.test(e.label)));
  assert.equal(metrics.staffBlockers, 0);
  assert.equal(validate(ctx, best.cells, scope).errors.length, metrics.blockers);
  assert.equal(after.result.status, metrics.blockers ? 'timeout' : 'feasible');
  t.diagnostic(JSON.stringify({ before: { ms: before.ms, steps: before.result.steps, assigned: before.result.best.completed },
    after: { ms: after.ms, assigned: metrics.assigned, expected: metrics.expected, coverage: metrics.coverage,
      paired: metrics.paired, weeks: metrics.windows, leave: metrics.leaveMet, blockers: metrics.blockers } }));
});

test('proven impossible coverage produces a full legal provisional month and tested exact-date recovery', async t => {
  const { generateCandidates, adjustmentTrial } = await g;
  const ctx = await december();
  const lock = 'SYN-001|2026-12-07', date = '2026-12-16';
  ctx.draft.cells[lock] = 'PM'; ctx.draft.locks[lock] = true;
  ctx.draft.coverage['old|' + date + '|AM'] = 11;
  const before = structuredClone(ctx), result = generateCandidates(ctx, oldOptions);
  assert.equal(result.status, 'infeasible');
  const best = result.candidates[0], metrics = best.metrics;
  assert.equal(best.status, 'provisional');
  assert.equal(metrics.completion, 100);
  assert.equal(metrics.staffBlockers, 0);
  assert.equal(metrics.leaveMet, metrics.leaveTotal);
  assert.equal(metrics.paired, metrics.windows);
  assert.equal(best.cells[lock], 'PM');
  assert.ok(metrics.shortages.some(s => s.date === date && s.shift === 'AM'));
  const item = result.suggestions.find(s => s.field === 'min' && s.date === date);
  assert.ok(item?.impact);
  assert.equal(item.impact.outcome, 'Resolves in this trial');
  assert.equal(item.impact.before.needed, 11);
  assert.equal(item.impact.after.needed, item.proposed);
  const trial = adjustmentTrial(ctx, oldOptions, [item]);
  assert.equal(generateCandidates(trial.context, trial.options).status, 'feasible');
  assert.deepEqual(ctx, before);
  t.diagnostic(JSON.stringify({ before: item.impact.before, after: item.impact.after }));
});

test('NEW Brands, combined Affiliate, temporary transfer and CSP use the same optimizer and boundaries', async () => {
  const { seed, contextFor, transfer } = await m;
  const { generateCandidates } = await g;
  const model = seed();
  for (const [team, group, count] of [['Affiliate', 'new', 8], ['Affiliate', '', 18], ['CSP', '', 6]]) {
    const result = generateCandidates(contextFor(model, team, '2026-12'), { group, strategy: 'pm' });
    const best = result.candidates[0];
    assert.equal(best.selectedCount, count);
    assert.equal(best.metrics.completion, 100);
    assert.equal(best.metrics.blockers, 0);
    assert.ok(best.warnings.some(w => w.type === 'boundary'));
    if (team === 'Affiliate') {
      const balanced = result.candidates.find(c => c.profile === 'Best Balanced');
      assert.ok(balanced && best.metrics.pm > balanced.metrics.pm);
    }
  }
  assert.equal(transfer(model, 'SYN-001', 'new', '2026-12', true), true);
  const result = generateCandidates(contextFor(model, 'Affiliate', '2026-12'), { group: 'new' });
  assert.equal(result.candidates[0].selectedCount, 9);
  assert.ok(result.candidates[0].scopePeople.includes('SYN-001'));
  assert.ok(!result.candidates[0].scopePeople.includes('SYN-002'));
  assert.equal(contextFor(model, 'Affiliate', '2027-01').people.find(p => p.id === 'SYN-001').group, 'old');
});

test('anonymized diagnostic bundle reproduces exact cap, lock, scope and policy without storing private identity', async () => {
  const { createDiagnosticBundle, readDiagnosticBundle } = await b;
  const { generateCandidates } = await g;
  const ctx = await december();
  ctx.people[0].name = 'PRIVATE NAME'; ctx.people[0].login = 'PRIVATE LOGIN';
  ctx.draft.cells['SYN-001|2026-12-07'] = 'PM';
  ctx.draft.locks['SYN-001|2026-12-07'] = true;
  ctx.draft.coverage['old|2026-12-07|PM'] = { min: 0, max: 0 };
  const exported = createDiagnosticBundle(ctx, oldOptions);
  assert.doesNotMatch(exported, /PRIVATE|SYN-001/);
  const imported = readDiagnosticBundle(exported);
  assert.deepEqual(imported.options, oldOptions);
  assert.equal(imported.context.draft.locks['Staff-01|2026-12-07'], true);
  const result = generateCandidates(imported.context, imported.options);
  assert.equal(result.status, 'infeasible');
  assert.equal(result.candidates[0].metrics.completion, 100);
  assert.ok(result.issues.some(i => i.code === 'shift-cap' && i.date === '2026-12-07' && i.current === 0));
  const invalid = JSON.parse(exported); invalid.context.people[0].login = 'unexpected';
  assert.throws(() => readDiagnosticBundle(JSON.stringify(invalid)), /not a supported/i);
});

test('a diagnostic export can replay staff allocated to a persisted UUID brand group', async () => {
  const { createDiagnosticBundle, readDiagnosticBundle } = await b;
  const { generateCandidates } = await g;
  const ctx = await december();
  const person = ctx.people[0], group = '36f552f6-9d33-493c-a8cd-e60019ee675a';
  ctx.groups.push({ id: group, name: 'Fixture brand', team: ctx.team });
  person.group = group;
  ctx.draft.preferences[person.id] = { allowed: ['AM1'] };
  ctx.draft.coverage[group + '|*|AM1'] = { min: 0, target: 1, max: '' };
  const replay = readDiagnosticBundle(createDiagnosticBundle(ctx, { ...oldOptions, group }));
  assert.equal(replay.context.people[0].group, group);
  const result = generateCandidates(replay.context, replay.options);
  assert.equal(result.status, 'feasible');
  assert.equal(result.candidates[0].completed, 31);
  const legacy = JSON.parse(createDiagnosticBundle(ctx, { ...oldOptions, group }));
  legacy.format = 'spv2-roster-diagnostic-1';
  delete legacy.context.draft.relief;
  assert.deepEqual(readDiagnosticBundle(JSON.stringify(legacy)), replay);
  const broken = JSON.parse(createDiagnosticBundle(ctx, oldOptions));
  broken.context.people[0].group = 'unknown-group';
  assert.throws(() => readDiagnosticBundle(JSON.stringify(broken)), /not a supported/i);
});

test('disabled shifts stay out of monthly, sequential and repair plans while manual leave is retained', async () => {
  const { key } = await m;
  const { generate, generateCandidates, validate } = await g;
  const { coverageRule } = await import('../js/roster-policy.js');
  const ctx = await december(), person = ctx.people[0], id = person.id, group = person.group;
  ctx.people = [person];
  ctx.groups = ctx.groups.filter(g => g.id === group);
  ctx.previous = { [key(id, '2026-11-01')]: 'GY' };
  ctx.next = {};
  ctx.leave = {};
  ctx.catalog = ctx.catalog.filter(s => s.kind !== 'work' || s.id === 'AM1');
  ctx.catalog.push({ id: 'GY', kind: 'work', start: '15:00', end: '02:00' });
  ctx.draft.coverage[group + '|*|GY'] = { enabled: false, max: '' };
  ctx.draft.coverage[group + '|Tue|AM1'] = { min: 1, target: 1, max: 1 };
  ctx.draft.coverage[group + '|2026-12-01|AM1'] = { min: 0, target: 0, max: ' ' };
  assert.equal(coverageRule(ctx, group, '2026-12-01', 'AM1').max, null);
  assert.equal(coverageRule(ctx, group, '2026-12-08', 'AM1').max, 1);
  assert.equal(coverageRule(ctx, group, '2026-12-09', 'GY').enabled, false);
  const leaves = { [key(id, '2026-12-02')]: 'AL', [key(id, '2026-12-03')]: 'UL', [key(id, '2026-12-04')]: 'SL' };
  Object.assign(ctx.draft.cells, leaves);
  const before = structuredClone(ctx), opts = { strategy: 'pm', group };
  const baseline = generateCandidates(ctx, opts);
  assert.equal(baseline.status, 'feasible');
  const witness = Object.fromEntries(Object.entries(baseline.candidates[0].cells)
    .map(([k, code]) => [k, code === 'AM1' ? 'GY' : code]));
  // The manual-entry validator permits disabled codes: all auto-generated paths must check separately.
  for (const date of ctx.dates) delete ctx.draft.coverage[group + '|' + date + '|AM1'];
  delete ctx.draft.coverage[group + '|Tue|AM1'];
  assert.equal(validate(ctx, witness).errors.length, 0);
  const repair = generateCandidates(ctx, { ...opts, witness });
  const search = generate(ctx, { group, strategy: 'previous' });
  assert.equal(search.status, 'feasible');
  for (const { cells } of [...repair.candidates, search]) {
    assert.ok(!Object.values(cells).includes('GY'));
    for (const [k, code] of Object.entries(leaves)) assert.equal(cells[k], code);
  }
  assert.deepEqual(ctx.draft.cells, before.draft.cells);
});

test('a graphless worker still counts toward caps on preserved dates', async () => {
  const { key } = await m;
  const { generateCandidates } = await g;
  const ctx = await december();
  ctx.people = ctx.people.filter(p => p.group === 'old').slice(0, 2);
  ctx.groups = ctx.groups.filter(g => g.id === 'old');
  ctx.previous = ctx.next = ctx.leave = {};
  const id = ctx.people[0].id;
  for (const date of ['2026-12-01', '2026-12-03']) ctx.draft.cells[key(id, date)] = 'OFF';
  const cell = key(id, '2026-12-07');
  ctx.draft.cells[cell] = 'PM';
  ctx.draft.coverage['old|2026-12-07|PM'] = { min: 1, target: 1, max: 1 };
  const result = generateCandidates(ctx, { ...oldOptions, strategy: 'pm' });
  assert.equal(result.status, 'infeasible');
  assert.ok(result.issues.some(i => i.code === 'staff-pattern' && i.staff === ctx.people[0].name));
  for (const candidate of result.candidates) {
    assert.equal(candidate.cells[cell], 'PM');
    assert.equal(candidate.metrics.excess, 0);
  }
});

async function reliefFixture() {
  const { dateAt, dayIndex, key, weekday } = await m;
  const ctx = await december();
  const donor = ctx.people.find(p => p.group === 'old'), second = ctx.people.find(p => p !== donor && p.group === 'old');
  const recipient = ctx.people.find(p => p.group === 'new');
  ctx.people = [donor, second, recipient];
  ctx.leave = ctx.next = {};
  for (const [person, firstOff] of [[donor, 4], [second, 2], [recipient, 6]]) {
    ctx.draft.preferences[person.id] = { fixed: 'AM1' };
    for (let i = 1; i <= 7; i++) {
      const date = dateAt(dayIndex(ctx.dates[0]) - i);
      ctx.previous[key(person.id, date)] = (weekday(date) - firstOff + 7) % 7 < 2 ? 'OFF' : 'AM1';
    }
  }
  ctx.draft.coverage['new|*|AM1'] = { min: 1, target: 1, max: 1 };
  return { ctx, donor };
}

test('month-only relief and the resulting dated cap increases can be tested together without altering the draft', async () => {
  const { generateCandidates, adjustmentTrial, recoveryValidation, reliefTargets, validate } = await g;
  const { ctx, donor } = await reliefFixture(), opts = { strategy: 'pm', keepAssigned: true };
  const saved = structuredClone(ctx), baseline = generateCandidates(ctx, opts).candidates[0];
  assert.ok(reliefTargets(ctx, baseline, donor).some(group => group.id === 'new'));
  const move = { moves: [{ person: donor.id, from: 'old', group: 'new' }] };
  const moved = adjustmentTrial(ctx, opts, [move]);
  const partial = generateCandidates(moved.context, moved.options);
  assert.equal(partial.status, 'infeasible');
  const caps = partial.suggestions.find(item => item.id === 'optimize-caps');
  assert.ok(caps?.changes.length);
  const combined = adjustmentTrial(ctx, opts, [move, caps]);
  const verified = generateCandidates(combined.context, combined.options);
  assert.equal(verified.status, 'feasible');
  const accepted = recoveryValidation(ctx, baseline, combined.context, verified.candidates[0]);
  assert.equal(accepted.safe, true);
  assert.equal(accepted.donorSafe, true);
  assert.equal(accepted.beforeMetrics.needed, accepted.afterMetrics.needed);
  assert.equal(accepted.afterMetrics.blockers, 0);
  assert.equal(validate(combined.context, verified.candidates[0].cells).errors.length, 0);
  assert.deepEqual(ctx, saved);
});

test('a relief trial cannot compensate for losing donor-group coverage by improving the receiving group', async () => {
  const { generateCandidates, adjustmentTrial, recoveryValidation } = await g;
  const { ctx, donor } = await reliefFixture(), opts = { strategy: 'pm', keepAssigned: true };
  ctx.draft.coverage['old|*|AM1'] = { min: 1, target: 1, max: null };
  ctx.draft.coverage['new|*|AM1'].max = null;
  const baseline = generateCandidates(ctx, opts).candidates[0];
  const trial = adjustmentTrial(ctx, opts, [{ moves: [{ person: donor.id, from: 'old', group: 'new' }] }]);
  const candidate = generateCandidates(trial.context, trial.options).candidates[0];
  const review = recoveryValidation(ctx, baseline, trial.context, candidate);
  assert.equal(review.donorSafe, false);
  assert.equal(review.safe, false);
  assert.equal(review.improved, false);
});

test('only the blocked week’s editable OFF pair can be released; protected UL and later OFF remain', async () => {
  const { generateCandidates, adjustmentTrial } = await g;
  const { ctx, donor } = await reliefFixture();
  ctx.people = [donor];
  ctx.groups = ctx.groups.filter(group => group.id === 'old');
  const off = donor.id + '|2026-12-05', other = donor.id + '|2026-12-06', later = donor.id + '|2026-12-19',
    leave = donor.id + '|2026-12-17', opts = { keepAssigned: true };
  Object.assign(ctx.draft.cells, { [off]: 'OFF', [other]: 'OFF', [later]: 'OFF', [leave]: 'UL' });
  Object.assign(ctx.draft.sources, { [off]: 'manual', [other]: 'manual', [later]: 'manual', [leave]: 'manual' });
  const original = generateCandidates(ctx, opts);
  const suggestion = original.suggestions.find(item => item.releaseOff?.includes(off));
  assert.ok(suggestion);
  assert.deepEqual(suggestion.releaseOff, [off, other]);
  const trial = adjustmentTrial(ctx, opts, [suggestion]);
  assert.equal(trial.context.draft.cells[off], undefined);
  assert.equal(trial.context.draft.cells[leave], 'UL');
  assert.equal(ctx.draft.cells[off], 'OFF');
  assert.throws(() => adjustmentTrial(ctx, opts, [{ releaseOff: [leave] }]), /editable manual OFF/);
  const result = generateCandidates(trial.context, trial.options);
  assert.equal(result.status, 'feasible');
  assert.equal(result.candidates[0].cells[later], 'OFF');
  assert.equal(result.candidates[0].cells[leave], 'UL');
  ctx.draft.locks[off] = true;
  assert.throws(() => adjustmentTrial(ctx, opts, [suggestion]), /editable manual OFF/);
});
