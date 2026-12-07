const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const Excel = require('../vendor/exceljs-4.4.0/dist/exceljs.min.js');
const m = import('../js/roster-model.js');
const g = import('../js/roster-generator.js');
const p = import('../js/roster-policy.js');
const w = import('../js/roster-weekly.js');

async function single(team = 'Affiliate') {
  const { seed, contextFor } = await m;
  const context = contextFor(seed(), team, '2026-12');
  context.people = context.people.slice(0, 1);
  context.groups = context.groups.slice(0, 1);
  return context;
}

test('both optimizers can honor different consecutive pairs in consecutive calendar weeks', async () => {
  const { key } = await m, { generate, generateCandidates, validate } = await g;
  const ctx = await single(), id = ctx.people[0].id;
  ctx.previous[key(id, '2026-11-30')] = 'PM';
  const pairs = ['03','04','09','10','15','16','21','22','28','29'].map(day => '2026-12-' + day);
  for (const date of pairs) {
    ctx.draft.cells[key(id, date)] = 'OFF';
    ctx.draft.locks[key(id, date)] = true;
  }
  const leave = key(id, '2026-12-17');
  ctx.draft.cells[leave] = ctx.leave[leave] = 'AL';
  const results = [generate(ctx, { strategy: 'pm' }), generateCandidates(ctx).candidates[0]];
  for (const plan of results) {
    assert.equal(plan.status, 'feasible', plan.reason);
    assert.deepEqual(ctx.dates.filter(date => plan.cells[key(id, date)] === 'OFF'), pairs);
    assert.equal(plan.cells[leave], 'AL');
    assert.deepEqual(validate(ctx, plan.cells).errors, []);
  }
});

test('November 30 and January 2-3 count toward their split December calendar weeks', async () => {
  const { key, dayIndex, dateAt } = await m;
  const { generateCandidates, validate } = await g, { coverageReport } = await p;
  const ctx = await single(), id = ctx.people[0].id;
  const daysOff = new Set(['2026-11-28','2026-11-29','2026-12-05','2026-12-06','2026-12-12','2026-12-13',
    '2026-12-19','2026-12-20','2026-12-26','2026-12-27','2027-01-02','2027-01-03']);
  // Monday Nov 30 is a retained work date. A second check below makes it OFF and requires just one more.
  const shift = date => daysOff.has(date) ? 'OFF' : 'PM';
  const start = dayIndex(ctx.dates[0]), end = dayIndex(ctx.dates.at(-1));
  for (let i = 1; i <= 7; i++) {
    const prior = dateAt(start - i), next = dateAt(end + i);
    ctx.previous[key(id, prior)] = shift(prior);
    if (i <= 3) ctx.next[key(id, next)] = shift(next);
  }
  const cells = Object.fromEntries(ctx.dates.map(date => [key(id, date), shift(date)]));
  ctx.draft.cells = { ...cells };
  assert.equal(validate(ctx, cells).errors.length, 0);
  assert.equal(coverageReport(ctx, cells).offCompliant, 5);
  assert.equal(generateCandidates(ctx, { keepAssigned: true }).status, 'feasible');
  for (const date of ['2026-12-05', '2026-12-06']) cells[key(id, date)] = 'PM';
  // Use known Sunday leave to break the work streak into the following week.
  cells[key(id, '2026-12-06')] = 'UL';
  ctx.previous[key(id, '2026-11-30')] = cells[key(id, '2026-12-01')] = 'OFF';
  assert.equal(validate(ctx, cells).errors.length, 0);
  ctx.next = {};
  const provisional = validate(ctx, cells), report = coverageReport(ctx, cells);
  assert.equal(provisional.errors.length, 0);
  assert.ok(provisional.warnings.some(i => /Next month boundary incomplete/.test(i.label)));
  assert.equal(report.offProvisional, 1);
  ctx.next[key(id, '2027-01-02')] = 'PM';
  assert.ok(validate(ctx, cells).errors.some(i => /OFF pair|regular OFF/.test(i.label)));
});

test('a preferred pair is not a lock when it overlaps manual leave', async () => {
  const { key } = await m, { generateCandidates, validate } = await g;
  const ctx = await single(), id = ctx.people[0].id, cell = key(id, '2026-12-10');
  ctx.draft.preferences[id] = { fixed: 'PM', offPair: 4 };
  ctx.draft.cells[cell] = 'SL';
  const result = generateCandidates(ctx);
  assert.equal(result.status, 'feasible');
  assert.equal(result.candidates[0].cells[cell], 'SL');
  assert.equal(result.candidates[0].metrics.leaveMet, 1);
  assert.deepEqual(validate(ctx, result.candidates[0].cells).errors, []);
});

test('a split starting week with its OFF pair already recorded does not need extra April OFF', async () => {
  const { contextFor, seed, key } = await m, { generateCandidates, validate } = await g;
  const ctx = contextFor(seed(), 'Affiliate', '2026-04'), person = ctx.people[0];
  ctx.people = [person];
  const id = person.id;
  ctx.previous[key(id, '2026-03-30')] = ctx.previous[key(id, '2026-03-31')] = 'OFF';
  const result = generateCandidates(ctx, { group: person.group });
  assert.equal(result.status, 'feasible');
  const cells = result.candidates[0].cells;
  assert.ok(ctx.dates.slice(0, 5).every(date => cells[key(id, date)] !== 'OFF'));
  assert.ok(!Object.keys(cells).some(cell => cell.includes('2026-03')));
  assert.deepEqual(validate(ctx, cells).errors, []);
});

test('a saved weaker streak limit cannot waive six days across the November boundary', async () => {
  const { key } = await m, { generateCandidates, validate } = await g;
  const ctx = await single(), id = ctx.people[0].id;
  ctx.draft.rules.maxRun = 9;
  ctx.draft.preferences[id] = { maxRun: 9 };
  for (const date of ['2026-11-28', '2026-11-29', '2026-11-30']) ctx.previous[key(id, date)] = 'PM';
  for (const date of ['2026-12-05', '2026-12-06']) ctx.draft.cells[key(id, date)] = 'OFF';
  const result = generateCandidates(ctx, { keepAssigned: true });
  assert.equal(result.status, 'infeasible');
  assert.ok(result.issues.some(i => i.code === 'staff-pattern' && i.date === '2026-12-04'));
  for (const date of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']) ctx.draft.cells[key(id, date)] = 'PM';
  assert.ok(validate(ctx).errors.some(i => /Too many consecutive workdays.*2026-12-04/.test(i.label)));
});

test('isolated and excessive OFF, missing boundary and incompatible locks are explicit', async () => {
  const { key } = await m;
  const { generate, validate } = await g;
  const ctx = await single(), id = ctx.people[0].id;
  const result = generate(ctx);
  assert.equal(result.status, 'feasible');
  assert.match(result.warnings.map(e => e.label).join(' '), /Previous month boundary.*Next month boundary/);
  const cells = { ...result.cells };
  const workDate = ctx.dates.find(date => cells[key(id, date)] !== 'OFF');
  cells[key(id, workDate)] = 'OFF';
  assert.ok(validate(ctx, cells).errors.some(e => /Exactly two consecutive/.test(e.label)));
  for (const date of ['2026-12-01', '2026-12-03']) {
    ctx.draft.cells[key(id, date)] = 'OFF';
    ctx.draft.locks[key(id, date)] = true;
  }
  assert.equal(generate(ctx).code, 'off-pair');
});

test('Affiliate allows only configured pair-eve adjustments and CSP retains overnight rest', async () => {
  const { key, weekday } = await m;
  const { validate } = await g;
  const ctx = await single(), id = ctx.people[0].id;
  for (const date of ctx.dates) {
    const day = weekday(date);
    ctx.draft.cells[key(id, date)] = day === 4 || day === 5 ? 'OFF' : day === 3 ? 'PM1' : 'PM';
  }
  assert.equal(validate(ctx).errors.length, 0);
  ctx.draft.cells[key(id, '2026-12-08')] = 'PM1';
  assert.ok(validate(ctx).errors.some(e => /Shift transition is not allowed/.test(e.label)));
  ctx.draft.cells[key(id, '2026-12-08')] = 'PM';
  ctx.transitions = [];
  assert.ok(validate(ctx).errors.some(e => /Shift transition is not allowed/.test(e.label)));
  const csp = await single('CSP'), sid = csp.people[0].id;
  csp.transitions = [['NIGHT', 'DAY']];
  for (const date of csp.dates) {
    const day = weekday(date);
    csp.draft.cells[key(sid, date)] = day === 4 || day === 5 ? 'OFF' : day === 3 ? 'DAY' : 'NIGHT';
  }
  assert.ok(validate(csp).errors.some(e => /Insufficient rest/.test(e.label)));
});

test('a permitted Sunday shift change requires Monday and Tuesday OFF in the next calendar week', async () => {
  const { key } = await m, { validate } = await g;
  const ctx = await single(), id = ctx.people[0].id;
  const off = new Set(['03','04','07','08','12','13','19','20','26','27','30','31'].map(d => '2026-12-' + d));
  // Use only Mon/Tue OFF that week, with leave bridging the next work streak.
  off.delete('2026-12-12'); off.delete('2026-12-13');
  for (const date of ctx.dates) ctx.draft.cells[key(id, date)] =
    off.has(date) ? 'OFF' : date === '2026-12-06' ? 'PM1' : date === '2026-12-13' ? 'AL' : 'PM';
  assert.deepEqual(validate(ctx).errors, []);
  ctx.draft.cells[key(id, '2026-12-07')] = 'PM1';
  ctx.draft.cells[key(id, '2026-12-09')] = 'OFF';
  assert.ok(validate(ctx).errors.some(i => /Shift transition is not allowed.*2026-12-06/.test(i.label)));
});

test('Affiliate resumes the same monthly primary after OFF and rejects rotating it', async () => {
  const { key, weekday } = await m, { validate } = await g;
  const ctx = await single(), id = ctx.people[0].id;
  ctx.leave = {};
  for (const date of ctx.dates) {
    const day = weekday(date);
    ctx.draft.cells[key(id, date)] = day === 4 || day === 5 ? 'OFF' : day === 3 ? 'PM1' : 'PM';
  }
  assert.deepEqual(validate(ctx).errors, []);
  ctx.draft.cells[key(id, '2026-12-05')] = 'PM1'; // First work after the pair.
  assert.ok(validate(ctx).errors.some(e => e.cell === key(id, '2026-12-05') && /Shift transition/.test(e.label)));
});

test('known next-month OFF or rest conflict blocks generation', async () => {
  const { key } = await m;
  const { generate, validate } = await g;
  const ctx = await single('CSP'), id = ctx.people[0].id;
  ctx.draft.rules.rest = 0;
  ctx.draft.preferences[id] = { rest: 0 };
  ctx.draft.cells[key(id, '2026-12-31')] = 'NIGHT';
  ctx.draft.locks[key(id, '2026-12-31')] = true;
  ctx.next[key(id, '2027-01-01')] = 'DAY';
  const result = generate(ctx, { budget: 3000 });
  assert.notEqual(result.status, 'feasible');
  const errors = validate(ctx).errors.map(e => e.label);
  assert.ok(errors.some(message => /next-month date 2027-01-01.*Insufficient rest/.test(message)));
});

test('busy OFF cap, quiet workload, leave, independent group demand and scoped validation', async () => {
  const { seed, contextFor, key } = await m;
  const { generateCandidates, validate } = await g;
  const { coverageReport } = await p;
  const { demandRule } = await w;
  const model = seed();
  const ctx = contextFor(model, 'Affiliate', '2026-12');
  for (const group of ctx.groups) {
    ctx.draft.coverage[group.id + '|*|AM'] = 1;
    ctx.draft.demand[group.id + '|Fri'] = { workload: 'Very Busy', maxOff: 1, minWork: 3 };
    ctx.draft.demand[group.id + '|Sun'] = { workload: 'Quiet', preferredOff: 4 };
  }
  ctx.draft.demand['new|2026-12-04'] = { workload: 'Very Busy', maxOff: 0, minWork: 5 };
  assert.equal(demandRule(contextFor(model, 'CSP', '2026-12'), 'csp', '2026-12-04').maxOff, null);
  assert.equal(demandRule(ctx, 'old', '2026-12-04').maxOff, 1);
  const result = generateCandidates(ctx, { group: 'new' });
  assert.equal(result.status, 'feasible', result.reason);
  const selected = result.candidates[0];
  assert.deepEqual(selected.scopeGroups, ['new']);
  assert.equal(selected.cells[key('SYN-015', '2026-12-17')], 'SL');
  assert.ok(validate(ctx, selected.cells).errors.some(e => e.type === 'missing'));
  const dates = coverageReport(ctx, selected.cells).daily.filter(d => d.group === 'new');
  assert.equal(dates.find(d => d.date === '2026-12-04').off, 0);
  const fridays = dates.filter(d => d.demand.workload === 'Very Busy');
  const sundays = dates.filter(d => d.demand.workload === 'Quiet');
  assert.ok(fridays.every(d => d.off <= d.demand.maxOff && d.shortfall === 0));
  assert.ok(sundays.reduce((n, d) => n + d.off, 0) > fridays.reduce((n, d) => n + d.off, 0));
  assert.equal(selected.report.staff.filter(s => selected.scopePeople.includes(s.id)).reduce((n, s) => n + s.excess, 0), 0);
});

test('short aggregate capacity proves infeasibility; tiny search budget does not', async () => {
  const { generate, generateCandidates } = await g;
  const ctx = await single();
  assert.equal(generate(ctx, { budget: 1 }).status, 'timeout');
  assert.equal(generateCandidates(ctx, { budget: 1 }).status, 'timeout');
  for (const date of ctx.dates) ctx.draft.demand['old|' + date] = { maxOff: 0 };
  const result = generate(ctx);
  assert.equal(result.status, 'infeasible');
  assert.equal(result.code, 'off-capacity');
});

test('CSP balanced defaults stagger OFF pairs even without explicit demand caps', async () => {
  const { seed, contextFor } = await m;
  const { generateCandidates } = await g;
  const ctx = contextFor(seed(), 'CSP', '2026-12');
  const result = generateCandidates(ctx);
  assert.equal(result.status, 'feasible');
  const off = result.candidates[0].report.daily.filter(d => d.group === 'csp').map(d => d.off);
  assert.ok(Math.max(...off) < ctx.people.length, 'an unconstrained group should not all be OFF together');
});

test('saved Phase 1B drafts migrate without losing assignments, history or preferences', async () => {
  const { seed, contextFor, snapshot, restore, storageKey } = await m;
  const model = seed();
  const ctx = contextFor(model, 'Affiliate', '2026-12');
  ctx.draft.rules = { weeklyOff: 3, maxRun: 5, rest: 12, fair: true };
  delete ctx.draft.demand;
  delete model.transitions;
  ctx.draft.cells['SYN-001|2026-12-01'] = 'AM';
  ctx.draft.preferences['SYN-001'] = { weeklyOff: 1, preferred: 'PM' };
  model.snapshots.push(snapshot(ctx));
  const store = { getItem: name => name === storageKey ? JSON.stringify({ schema: 1, model, team: 'Affiliate', month: '2026-12' }) : null };
  const migrated = restore(store).model, draft = migrated.drafts['Affiliate|2026-12'];
  assert.equal(draft.rules.offPolicy, 'paired');
  assert.equal(draft.legacyOff.staff['SYN-001'].minimum, 1);
  assert.equal(draft.rules.rest, 12);
  assert.equal(draft.cells['SYN-001|2026-12-01'], 'AM');
  assert.equal(draft.preferences['SYN-001'].preferred, 'PM');
  assert.deepEqual(migrated.snapshots, model.snapshots);
  assert.deepEqual(migrated.transitions.CSP, []);
});

test('Excel includes planning summary without changing the flat CSV contract', async () => {
  const { snapshot } = await m;
  const { workbookBytes, rosterCsv } = await import('../js/roster-export.js');
  const ctx = await single();
  const { generate } = await g;
  ctx.draft.cells = generate(ctx).cells;
  const data = snapshot(ctx), book = new Excel.Workbook();
  await book.xlsx.load(await workbookBytes(Excel, data));
  const summary = book.getWorksheet('Planning summary');
  assert.ok(summary);
  assert.ok(summary.getRow(2).values.includes('OFF capacity'));
  assert.match(rosterCsv(data), /^"schedule_month","schedule_date","staff_id","login_id"/);
});

test('measures actual Phase 1B and 1C candidates on common Affiliate and CSP constraints', async t => {
  const { seed, contextFor } = await m;
  const { generateCandidates, validate } = await g;
  const { coverageReport } = await p;
  const oldFile = file => execFileSync('git', ['show', 'dfcd333e960048e6871305240a541e102fee9a6f:js/' + file], { encoding: 'utf8' });
  const url = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
  const oldModel = url(oldFile('roster-model.js'));
  const oldPolicy = url(oldFile('roster-policy.js').replace('"./roster-model.js"', JSON.stringify(oldModel)));
  const prior = await import(url(oldFile('roster-generator.js')
    .replace('"./roster-model.js"', JSON.stringify(oldModel)).replace('"./roster-policy.js"', JSON.stringify(oldPolicy))));
  for (const team of ['Affiliate', 'CSP']) {
    const ctx = contextFor(seed(), team, '2026-12');
    for (const group of ctx.groups) ctx.draft.coverage[group.id + '|*|' + (team === 'Affiliate' ? 'AM' : 'DAY')] = 1;
    const measure = (fn, priorMode) => {
      const input = structuredClone(ctx);
      if (priorMode) input.draft.rules.offPolicy = 'legacy';
      const start = performance.now();
      const output = fn(input);
      const elapsed = performance.now() - start;
      assert.equal(output.status, 'feasible', output.reason);
      const cells = output.candidates[0].cells;
      const r = coverageReport(ctx, cells);
      return { off: r.offCompliant, windows: r.offWeeks, excess: r.excessOff,
        coverage: r.daily.filter(d => !d.shortfall && ctx.groups.some(group => group.id === d.group)).length,
        pm: r.pm, work: r.working, cycleChanges: r.cycleTransitions, ms: +elapsed.toFixed(1),
        blocking: priorMode ? prior.validate(input, cells).errors.length : validate(ctx, cells).errors.length };
    };
    const before = measure(prior.generateCandidates, true), after = measure(generateCandidates, false);
    assert.equal(after.off, after.windows);
    assert.equal(after.excess, 0);
    assert.equal(before.blocking, 0);
    assert.equal(after.blocking, 0);
    assert.equal(after.coverage, before.coverage);
    t.diagnostic(JSON.stringify({ team, before, after }));
  }
});
