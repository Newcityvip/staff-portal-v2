const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startPreview } = require('../scripts/roster-preview.cjs');

const team = 'Affiliate', month = '2027-01', today = '2026-12-07';
const npr = '514033e8-dff1-438c-804e-1974ee2385e1';
const shortageDates = [2, 3, 9, 10, 16, 17, 23, 24, 30, 31].map(day => `2027-01-${String(day).padStart(2, '0')}`);

async function fixture() {
  const { seed, contextFor, draftFor, datesFor, key, weekday } = await import('../js/roster-model.js');
  const model = seed();
  model.people = model.people.filter(p => p.team === team);
  model.people.push({ id: 'SYN-099', login: 'SYN099', name: 'Fixture NPR', team });
  model.groups.push({ id: npr, name: 'NPR', team });
  model.memberships.push({ id: 'SYN-099', group: npr, from: month });
  model.leave = {};
  model.leaveOrigin = 'published';
  for (const period of ['2026-12', month, '2027-02']) {
    const draft = draftFor(model, team, period);
    for (const person of model.people) for (const date of datesFor(period)) {
      const cell = key(person.id, date);
      draft.cells[cell] = [0, 6].includes(weekday(date)) ? 'OFF' : person.id === 'SYN-099' ? 'AM1' : 'PM';
      draft.sources[cell] = 'generated';
    }
  }
  const context = contextFor(model, team, month);
  context.draft.preferences['SYN-099'] = { fixed: 'AM1' };
  context.draft.coverage[npr + '|*|AM1'] = 1;
  const weeks = context.dates.filter(date => !shortageDates.includes(date));
  let remaining = 277;
  for (const date of weeks) for (const [group, staff] of [['old', 10], ['new', 8]]) {
    const min = Math.min(staff, remaining);
    if (min) context.draft.coverage[`${group}|${date}|PM`] = min;
    remaining -= min;
  }
  for (const date of ['2027-01-04', '2027-01-05', '2027-01-06']) context.draft.locks[key('SYN-001', date)] = true;
  return { context, model, key };
}

test('NPR fixture retains 589 entries and records 10 scoped approvals without rewriting 298/308', async () => {
  const { context } = await fixture();
  const { validate } = await import('../js/roster-generator.js');
  const { optimizeAdjustments } = await import('../js/roster-smart-fixes.js');
  const { operationalAudit, reliefOptions, requirementOptions, applyRequirementSelection } = await import('../js/roster-operational-adjustments.js');
  const { createDiagnosticBundle, readDiagnosticBundle } = await import('../js/roster-diagnostic-bundle.js');
  const before = structuredClone(context), search = optimizeAdjustments(context, { today });
  assert.equal(search.before.errors.length, 10);
  assert.equal(search.plan, undefined);
  assert.ok(search.confirmed.some(i => i.code === 'weekly-minimum-capacity' && i.group === npr));
  assert.deepEqual(reliefOptions(context, today), []);
  const proposals = requirementOptions(context, today, search.confirmed);
  assert.deepEqual(proposals.map(p => [p.group, p.date, p.shift, p.current, p.approved, p.actual]),
    shortageDates.map(date => [npr, date, 'AM1', 1, 0, 0]));
  assert.ok(proposals.some(p => p.reason.includes('Weekly minimum coverage')));
  assert.equal(applyRequirementSelection(context, proposals.slice(1).map(p => p.id), today, []).issues.errors.length, 1);
  const result = applyRequirementSelection(context, proposals.map(p => p.id), today, search.confirmed);
  assert.equal(result.issues.errors.length, 0);
  assert.deepEqual(result.context.draft.cells, before.draft.cells);
  assert.equal(Object.keys(result.context.draft.cells).length, 589);
  assert.deepEqual(result.context.draft.coverage, before.draft.coverage);
  assert.deepEqual(operationalAudit(result.context).original, { met: 298, needed: 308 });
  assert.deepEqual(operationalAudit(result.context).effective, { met: 298, needed: 298 });
  const replay = readDiagnosticBundle(createDiagnosticBundle(result.context, { strategy: 'balanced' })).context;
  assert.equal(validate(replay).errors.length, 0);
  assert.equal(operationalAudit(replay).reasons.length, 10);
  assert.deepEqual(context, before);
});

test('exceptions cannot waive hard validation, historical dates, or changed original requirements', async () => {
  const { context, key } = await fixture();
  const { operationalAudit, requirementOptions, applyRequirementSelection } = await import('../js/roster-operational-adjustments.js');
  delete context.draft.cells[key('SYN-001', '2027-01-08')];
  const proposals = requirementOptions(context, '2027-01-04');
  assert.ok(proposals.every(p => p.date >= '2027-01-04'));
  const result = applyRequirementSelection(context, proposals.map(p => p.id), '2027-01-04', []);
  assert.ok(result.issues.errors.some(e => e.type === 'missing'));
  result.context.draft.coverage = { ...result.context.draft.coverage, [npr + '|*|AM1']: 2 };
  assert.ok(operationalAudit(result.context).reasons.filter(r => r.group === npr).every(r => !r.active));
});

test('working minima and both caps can be approved without modifying their underlying settings', async () => {
  const { context } = await fixture();
  const { requirementOptions, applyRequirementSelection } = await import('../js/roster-operational-adjustments.js');
  context.draft.demand['old|2027-01-02'] = { maxOff: 0, minWork: 1 };
  context.draft.coverage['old|2027-01-29|PM'] = { max: 9 };
  const proposal = requirementOptions(context, today).filter(p => p.group === 'old');
  assert.deepEqual(proposal.map(p => [p.field, p.current, p.approved]), [['minWork', 1, 0], ['maxOff', 0, 10], ['max', 9, 10]]);
  const result = applyRequirementSelection(context, proposal.map(p => p.id), today, []);
  assert.equal(result.issues.errors.length, 10);
  assert.deepEqual(result.context.draft.coverage, context.draft.coverage);
  assert.deepEqual(result.context.draft.demand, context.draft.demand);
});

test('relief uses eligible donor capacity without moving locked or manual assignments', async () => {
  const { context, key } = await fixture();
  const { weekday } = await import('../js/roster-model.js');
  const { reliefOptions, reviewRelief, requirementOptions } = await import('../js/roster-operational-adjustments.js');
  const id = 'SYN-011', date = '2027-01-09';
  for (const cells of [context.previous, context.draft.cells, context.next]) for (const k of Object.keys(cells)) {
    if (k.startsWith(id + '|')) cells[k] = [2, 3].includes(weekday(k.split('|')[1])) ? 'OFF' : 'AM1';
  }
  delete context.draft.coverage['new|2027-01-05|PM'];
  const move = { person: id, date, to: npr };
  assert.ok(reliefOptions(context, today).some(p => p.date === date && p.moves.some(m => m.person === id && m.to === npr)));
  const trial = reviewRelief(context, [move], today);
  assert.equal(trial.draft.relief[key(id, date)].to, npr);
  assert.ok(!requirementOptions(trial, today).some(p => p.date === date && p.group === npr));
  context.draft.sources[key(id, date)] = 'manual';
  assert.equal(reviewRelief(context, [move], today), null);
  context.draft.sources[key(id, date)] = 'generated';
  context.draft.locks[key(id, date)] = true;
  assert.equal(reviewRelief(context, [move], today), null);
});

test('live-shaped NPR review supports exclusion, all approvals, CSV, undo, and recovered draft', async t => {
  const { model } = await fixture();
  const server = await startPreview(0, '127.0.0.1', { fixture: true });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const browser = await chromium.launch({ channel: process.env.PORTAL_TEST_BROWSER || 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ acceptDownloads: true });
  const base = `http://127.0.0.1:${server.address().port}/`;
  await page.route('**/*', route => route.request().url().startsWith(base) ? route.continue() : route.abort());
  await page.route(base + 'exception-host', route => route.fulfill({ contentType: 'text/html', body: `<script>
    window.addEventListener('message', event => {
      if (event.origin !== location.origin) return;
      if (event.data.type === 'roster-editor-ready') {
        const model = ${JSON.stringify(model)};
        const saved = localStorage.getItem('roster-test-saved');
        if (saved) model.drafts['Affiliate|2027-01'] = JSON.parse(saved).draft;
        event.source.postMessage({type:'roster-editor-model',handoff:{model,team:'Affiliate',month:'2027-01',autosave:true}},location.origin);
      }
      if (event.data.type === 'roster-editor-save') {
        localStorage.setItem('roster-test-saved', JSON.stringify(event.data.data));
        event.ports[0].postMessage({ok:true,savedAt:Date.now()});
      }
    });</script><iframe src="admin-roster.html?source=live"></iframe>` }));
  await page.goto(base + 'exception-host');
  const editor = page.frameLocator('iframe');
  const dialog = editor.getByRole('dialog');
  const approve = 'I have reviewed the remaining roster warnings and approve the current roster.';
  const openFinal = async () => {
    await editor.locator('#preview').click();
    await editor.locator('#confirm').click();
  };
  const review = async () => {
    await openFinal();
    await dialog.getByRole('button', { name: 'Calculate Smart Adjustments' }).click();
    await dialog.getByRole('heading', { name: 'Review Proposed Adjustments' }).waitFor();
  };
  await review();
  await dialog.getByText(/Blocking issues: 10 → 0.*298\/308/).waitFor();
  assert.doesNotMatch(await dialog.innerText(), new RegExp(npr));
  await dialog.getByRole('button', { name: 'Back to Editor', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await openFinal();
  await dialog.getByText(/Unmet operational requirements: 10/).waitFor();
  await dialog.getByText('Original minimum coverage: 298/308.').waitFor();
  await dialog.getByLabel('I acknowledge the reminder').check();
  await dialog.getByLabel(approve, { exact: true }).check();
  await Promise.all([page.waitForEvent('download'), dialog.getByRole('button', { name: 'Download Schedule CSV' }).click()]);
  await dialog.getByRole('button', { name: 'Back to Editor', exact: true }).click();
  await review();
  const include = dialog.getByRole('checkbox', { name: /NPR 2027-01-02 AM1/ });
  await include.uncheck();
  await dialog.getByText(/Blocking issues: 10 → 1/).waitFor();
  await include.check();
  await dialog.getByRole('button', { name: 'Approve & Apply All Adjustments' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await editor.locator('#group').isEnabled(), true);
  await openFinal();
  await dialog.getByText(/Original minimum coverage: 298\/308.*298\/298/).waitFor();
  await dialog.getByText('Approved coverage exceptions (10)').waitFor();
  await dialog.getByRole('button', { name: 'Back to Editor' }).click();
  await editor.locator('#undo-recovery').click();
  await review();
  await dialog.getByRole('button', { name: 'Approve & Apply All Adjustments' }).click();
  await editor.locator('#autosave-status').getByText(/Draft saved on this device/).waitFor();
  await page.reload();
  await openFinal();
  await dialog.getByText('Approved coverage exceptions (10)').waitFor();
  await dialog.getByRole('button', { name: 'Back to Editor', exact: true }).click();
  await editor.locator('[data-key="SYN-001|2027-01-20"]').click();
  await editor.locator('#assignment').selectOption('AL');
  await editor.getByRole('button', { name: 'Assign', exact: true }).click();
  await openFinal();
  const download = dialog.getByRole('button', { name: 'Download Schedule CSV' });
  assert.equal(await download.isDisabled(), true);
  await dialog.getByLabel('I acknowledge the reminder').check();
  await dialog.getByLabel(approve, { exact: true }).check();
  const [file] = await Promise.all([page.waitForEvent('download'), download.click()]);
  assert.equal(file.suggestedFilename(), 'Affiliate_Roster_2027-01.csv');
  const csv = await require('node:fs/promises').readFile(await file.path(), 'utf8');
  assert.equal(csv.trimEnd().split('\r\n').length, 590);
  assert.match(csv, /"2027-01-20","SYN-001",[^\r\n]*"AL","","","AL"/);
});
