const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { startPreview } = require('../scripts/roster-preview.cjs');
const { fixtureRows } = require('../scripts/roster-fixture.cjs');

const artifacts = process.env.ROSTER_ARTIFACTS;
let browser;
before(async () => {
  browser = await chromium.launch({ headless: true, channel: process.env.PORTAL_TEST_BROWSER || 'chrome' });
  if (artifacts) await fs.mkdir(artifacts, { recursive: true });
});
after(async () => { await browser?.close(); });

async function setup(t, options, width) {
  const server = await startPreview(0, '127.0.0.1', { fixture: true, ...options });
  const base = 'http://127.0.0.1:' + server.address().port + '/';
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  t.after(async () => { await context.close(); server.closeAllConnections(); server.close(); });
  const page = await context.newPage(), external = [], errors = [], reads = [];
  context.on('request', req => { if (req.url().includes('/roster-fixture/snapshot')) reads.push(req.url()); });
  page.on('pageerror', err => errors.push(err.message));
  await context.route('**/*', route => {
    if (route.request().url().startsWith(base)) return route.continue();
    external.push(route.request().url()); return route.abort();
  });
  return { page, base, external, errors, reads };
}

test('live editor exports zero or 50+ warnings without Smart Adjustments and blocks invalid CSV data', async t => {
  const { page, base, external, errors } = await setup(t, {}, 1280);
  const { seed, contextFor, datesFor, draftFor, key, weekday } = await import('../js/roster-model.js');
  const model = seed(), team = 'Affiliate', month = '2027-01';
  model.people = model.people.filter(person => person.team === team).slice(0, 1);
  model.leave = {};
  model.leaveOrigin = 'published';
  const current = contextFor(model, team, month), id = current.people[0].id;
  for (const period of ['2026-12', month, '2027-02']) for (const date of datesFor(period)) {
    draftFor(model, team, period).cells[key(id, date)] = [0, 6].includes(weekday(date)) ? 'OFF' : 'AM';
  }
  current.draft.cells[key(id, '2027-01-08')] = 'AL';
  const start = async variant => {
    const draft = structuredClone(model);
    const data = contextFor(draft, team, month).draft;
    if (variant === 'missing') delete data.cells[key(id, '2027-01-07')];
    if (variant === 'duplicate') data.cells[key(id, '2027-01-07')] = ['AM', 'PM'];
    if (variant === 'many') {
      data.coverage['old|*|AM1'] = 1;
      data.coverage['old|*|PM'] = 1;
      data.cells[key(id, '2027-01-04')] = 'PM';
    }
    await page.unroute(base + 'csv-test-host');
    await page.route(base + 'csv-test-host', route => route.fulfill({ contentType: 'text/html', body: `<script>
      window.addEventListener('message', event => {
        if (event.origin === location.origin && event.data.type === 'roster-editor-ready') {
          event.source.postMessage({ type: 'roster-editor-model', handoff: ${JSON.stringify({ model: draft, month, team })} }, location.origin);
        }
      });</script><iframe src="admin-roster.html?source=live"></iframe>` }));
    await page.goto(base + 'csv-test-host');
    const frame = page.frameLocator('iframe');
    await frame.locator('#roster-mode').getByText(/Live source \/ Schedule CSV/).waitFor();
    await frame.locator('#csv').click();
    return frame.getByRole('dialog', { name: 'Final Roster Confirmation' });
  };
  const approve = 'I have reviewed the remaining roster warnings and approve the current roster.';
  const dialog = await start('valid');
  const button = dialog.getByRole('button', { name: 'Download Schedule CSV' });
  assert.equal(await dialog.getByRole('button', { name: /publish|simulated snapshot/i }).count(), 0);
  await dialog.getByText(/Total staff: 1.*Total roster entries: 31/).waitFor();
  await dialog.getByText('Unmet operational requirements: 0 · Total roster warnings: 0').waitFor();
  assert.equal(await button.isDisabled(), true);
  await dialog.getByLabel('I acknowledge the reminder').check();
  assert.equal(await button.isDisabled(), true);
  await dialog.getByLabel(approve, { exact: true }).check();
  assert.equal(await button.isEnabled(), true);
  const [file] = await Promise.all([page.waitForEvent('download'), button.click()]);
  assert.equal(file.suggestedFilename(), 'Affiliate_Roster_2027-01.csv');
  const bytes = await fs.readFile(await file.path(), 'utf8');
  assert.match(bytes, /"2027-01-08".*"AL","","","AL"/);
  assert.doesNotMatch(bytes, /SYNTHETIC PROTOTYPE/);
  await dialog.getByText(/Schedule CSV downloaded successfully/).waitFor();
  assert.equal(await dialog.getByRole('link', { name: 'Open Admin Dashboard' }).getAttribute('href'), 'admin.html');

  const many = await start('many');
  const warnings = await many.getByText(/Total roster warnings:/).textContent();
  assert.ok(Number(warnings.match(/Total roster warnings: (\d+)/)[1]) >= 50);
  assert.ok(await many.locator('details[open]').getByText('Insufficient rest between shifts', { exact: false }).isVisible());
  await many.getByLabel(approve, { exact: true }).check();
  assert.equal(await many.getByRole('button', { name: 'Download Schedule CSV' }).isDisabled(), true);
  await many.getByLabel('I acknowledge the reminder').check();
  await Promise.all([page.waitForEvent('download'), many.getByRole('button', { name: 'Download Schedule CSV' }).click()]);
  for (const issue of ['missing', 'duplicate']) {
    const blocked = await start(issue);
    await blocked.getByLabel('I acknowledge the reminder').check();
    await blocked.getByLabel(approve, { exact: true }).check();
    await blocked.getByText(/CSV data integrity: Export blocked/).waitFor();
    assert.equal(await blocked.getByRole('button', { name: 'Download Schedule CSV' }).isDisabled(), true);
  }
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
});

test('fixture browser generates, reviews, acknowledges and verifies a simulated monthly publish', async t => {
  const { page, base, external, errors } = await setup(t, { publishing: true }, 1280);
  await page.goto(base + 'admin-roster-source.html');
  await page.getByText('Simulated publishing / No live writes', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Open Published Copy' }).click();
  await page.getByText(/Fixture source \/ Simulated publishing enabled/).waitFor();
  assert.match(page.url(), /source=fixture&publish=fixture$/);
  await page.click('#generate');
  await page.getByRole('button', { name: 'Apply candidate', exact: true }).click();
  await page.click('#preview');
  await page.click('#confirm');
  await page.getByRole('button', { name: 'Review simulated publish' }).click();
  await page.getByText(/\d+ new \/ \d+ updated \/ \d+ unchanged \/ 0 conflicting/).waitFor();
  const confirm = page.getByRole('button', { name: 'Publish Final Schedule' });
  assert.equal(await confirm.isDisabled(), true);
  await page.getByLabel('I verified the leave requests').check();
  await confirm.click();
  await page.getByText('Simulated schedule write verified.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Close dialog' }).click();
  await page.getByRole('link', { name: 'Review source' }).click();
  await page.getByText(/Last refreshed/).waitFor();
  await page.getByText('Simulated publishing / No live writes', { exact: true }).waitFor();
  assert.ok(await page.locator('#source-schedule tbody tr').count() > 8);
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
});

test('December Affiliate Balanced preview exposes confirmation above the fold with 15 non-blocking warnings', async t => {
  const { page, base, external, errors } = await setup(t, { publishing: true }, 1280);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(base + 'admin-roster-source.html?team=Affiliate&month=2026-12');
  await page.getByRole('button', { name: 'Open Published Copy' }).click();
  const dialog = page.getByRole('dialog');
  await page.getByRole('button', { name: 'View blocking reasons' }).click();
  await dialog.getByRole('heading', { name: 'Review confirmation' }).waitFor();
  await dialog.getByText(/Publishing is blocked/).waitFor();
  await dialog.getByText(/Roster Fixture 1.*2026-12-02/).first().waitFor();
  assert.equal(await dialog.getByRole('button', { name: /publish/i }).count(), 0);
  await dialog.getByRole('button', { name: 'Close dialog' }).click();

  await page.getByLabel('Generation strategy').selectOption({ label: 'Balanced' });
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await dialog.getByRole('button', { name: 'Apply candidate', exact: true }).click();
  assert.match(await page.locator('#validation-title').textContent(), /0 blocking \/ 0 unassigned \/ 15 warnings/);
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  const review = page.getByRole('button', { name: 'Review confirmation', exact: true });
  const withinViewport = control => control.evaluate(element => {
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.top >= 0 && box.bottom <= innerHeight;
  });
  assert.equal(await withinViewport(review), true, 'review must be visible without scrolling');
  assert.equal(await review.isEnabled(), true);
  if (artifacts) await page.screenshot({ path: path.join(artifacts, 'review-confirmation.png') });
  await review.click();
  await dialog.getByText('Review 15 non-blocking warnings', { exact: true }).click();
  await dialog.getByText('Other warnings (5)', { exact: true }).click();
  await dialog.getByText('Roster Fixture 1 is unassigned', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Review simulated publish' }).click();
  const publish = dialog.getByRole('button', { name: 'Publish Final Schedule' });
  await publish.waitFor();
  assert.equal(await withinViewport(publish), true, 'publish must be visible without scrolling the dialog');
  assert.equal(await publish.isDisabled(), true, 'manual leave acknowledgment is still mandatory');
  await dialog.getByLabel('I verified the leave requests').check();
  if (artifacts) await page.screenshot({ path: path.join(artifacts, 'publish-final-schedule.png') });
  await publish.click();
  await dialog.getByText('Simulated schedule write verified.', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Close dialog' }).click();
  await page.getByRole('link', { name: 'Review source' }).click();
  await page.getByText(/Last refreshed/).waitFor();
  const rows = page.locator('#source-schedule tbody tr');
  assert.equal(await rows.count(), 158, 'read-back includes the full eligible month and untouched rows');
  await rows.filter({ hasText: /TEST-A-2.*2026-12-06.*AL \(published leave\)/ }).waitFor();
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
});

test('Chrome recovers a lost post-write response once and hides recovery on the verified receipt', async t => {
  const { page, base, external, errors } = await setup(t, { publishing: true, fault: 'interrupt-after' }, 1280);
  const actions = [];
  let interrupted;
  await page.route(base + 'roster-fixture/publish', async route => {
    const action = route.request().postDataJSON().action;
    actions.push(action);
    if (action !== 'commit') return route.continue();
    interrupted = await (await route.fetch()).json();
    return route.abort('connectionreset');
  });
  await page.goto(base + 'admin-roster-source.html?team=Affiliate&month=2026-12');
  await page.getByRole('button', { name: 'Open Published Copy' }).click();
  await page.getByText(/Fixture source \/ Simulated publishing enabled/).waitFor();
  await page.locator('#matrix [data-person]').first().waitFor();
  await page.selectOption('#generation', 'balanced');
  await page.click('#generate');
  await page.getByRole('button', { name: 'Apply candidate', exact: true }).click();
  await page.click('#preview');
  await page.click('#confirm');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Review simulated publish' }).click();
  await dialog.getByLabel('I verified the leave requests').check();
  const publish = dialog.getByRole('button', { name: 'Publish Final Schedule' });
  const status = dialog.getByRole('button', { name: 'Check Operation Status' });
  const recovery = dialog.getByRole('button', { name: 'Reconcile Uncertain Write' });
  await publish.click();
  await dialog.getByText(/Write outcome unknown/).waitFor();
  assert.equal(interrupted.state, 'uncertain');
  assert.equal(await publish.isDisabled(), true);
  assert.equal(await recovery.count(), 0);
  await status.click();
  await dialog.getByText('Write outcome is uncertain.', { exact: true }).waitFor();
  await recovery.click();
  await dialog.getByText('No recovery is required.', { exact: true }).waitFor();
  assert.equal(await recovery.count(), 0);
  const statusReply = page.waitForResponse(r => r.url().endsWith('/publish') && r.request().postDataJSON().action === 'status');
  await status.click();
  assert.equal((await (await statusReply).json()).state, 'verified');
  assert.equal(await recovery.count(), 0);
  assert.deepEqual(actions, ['preview', 'commit', 'status', 'recover', 'status']);
  await dialog.getByRole('button', { name: 'Close dialog' }).click();
  await page.getByRole('link', { name: 'Review source' }).click();
  await page.getByText(/Last refreshed/).waitFor();
  assert.equal(await page.locator('#source-schedule tbody tr').count(), 158);
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
});

test('desktop fixture source opens a separate editable draft and retains published leave on regeneration', async t => {
  const { page, base, external, errors, reads } = await setup(t, {}, 1360);
  await page.goto(base + 'admin-roster-source.html?publish=fixture');
  await page.getByText(/Last refreshed/).waitFor();
  assert.equal(reads.length, 1);
  assert.match(await page.locator('#source-schedule').textContent(), /GY15:00:0002:00:00/);
  assert.match(await page.locator('#source-staff').textContent(), /Joined after month start/);
  if (artifacts) await page.screenshot({ path: path.join(artifacts, 'roster-source-desktop.png') });
  await page.getByRole('button', { name: 'Open Published Copy' }).click();
  await page.getByText('Fixture source / Publishing disabled', { exact: false }).waitFor();
  const leave = page.locator('[data-key="TEST-A-2|2026-12-06"]');
  assert.equal(await leave.textContent(), 'AL');
  assert.match(await leave.getAttribute('title'), /Published leave assignment/);
  assert.equal(await page.locator('[data-key^="SYN-"]').count(), 0);
  await page.locator('[data-key="TEST-A-4|2026-12-09"]').click();
  await page.selectOption('#assignment', 'SL');
  await page.click('#apply');
  await page.click('#generate');
  await page.getByRole('heading', { name: 'Review generated candidates' }).waitFor();
  await page.getByRole('button', { name: 'Apply candidate', exact: true }).click();
  await page.click('#preview');
  await page.click('#confirm');
  assert.equal(await page.getByRole('button', { name: 'Review simulated publish' }).count(), 0);
  await page.getByRole('button', { name: 'Close dialog' }).click();
  await page.click('#preview');
  assert.equal(await leave.textContent(), 'AL');
  assert.equal(await page.locator('[data-key="TEST-A-4|2026-12-09"]').textContent(), 'SL');
  await page.click('#save');
  const stored = await page.evaluate(() => Object.fromEntries(Object.keys(localStorage).map(k => [k, localStorage.getItem(k)])));
  assert.equal(Object.keys(stored).filter(k => k.startsWith('spv2.roster.fixture-draft')).length, 1);
  assert.doesNotMatch(JSON.stringify(stored), /Roster Fixture|FIXTURE[1-8]|spv2.syntheticRoster/);
  assert.equal(reads.length, 1);
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
});

test('unpublished December with historical time warnings opens a populated editor and excludes the test account by default', async t => {
  const { page, base, errors, external } = await setup(t, { readSource: (team, month) => {
    const raw = fixtureRows(team, month);
    raw.staff.push({ ...raw.staff[0], staff_id: 'M00006', full_name: 'Test account' });
    raw.schedule = raw.schedule.filter(row => row.schedule_month !== month);
    raw.schedule.find(row => row.schedule_month === '2027-01').end_time = '01:30:00';
    return raw;
  } }, 1280);
  await page.goto(base + 'admin-roster-source.html?team=Affiliate&month=2026-12');
  await page.getByText(/No schedule has been published for this month/).waitFor();
  await page.getByText(/historical shift times that differ/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Open Published Copy' }).isDisabled(), true);
  assert.equal(await page.getByLabel('Include Test account').isChecked(), false);
  await page.getByRole('button', { name: 'Open New Draft' }).click();
  await page.getByRole('heading', { name: 'December 2026' }).waitFor();
  assert.equal(await page.locator('[data-key^="M00006|"]').count(), 0);
  const cell = page.locator('[data-key="TEST-A-1|2026-12-03"]');
  await cell.click();
  await page.selectOption('#assignment', 'AM');
  await page.click('#apply');
  assert.equal(await cell.textContent(), 'AM');
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  assert.notEqual(await cell.textContent(), 'AM');
  for (const id of ['groups', 'coverage', 'demand', 'generate', 'csv', 'xlsx']) assert.equal(await page.locator('#' + id).isVisible(), true);
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
});

test('mouse-drag selects a continuous range for manual leave without applying row locks', async t => {
  const { page, base, errors, external } = await setup(t, {}, 1280);
  await page.goto(base + 'admin-roster-source.html?team=Affiliate&month=2026-12');
  await page.getByRole('button', { name: 'Open New Draft' }).click();
  const cell = day => page.locator('[data-key="TEST-A-1|2026-12-0' + day + '"]');
  await cell(5).scrollIntoViewIfNeeded();
  const point = async day => {
    const b = await cell(day).boundingBox();
    return [b.x + b.width / 2, b.y + b.height / 2];
  };
  await page.mouse.move(...await point(2));
  await page.mouse.down();
  await page.mouse.move(...await point(5), { steps: 8 });
  await page.mouse.up();
  assert.equal(await page.locator('#selection').textContent(), '4 selected');
  await page.selectOption('#assignment', 'UL');
  await page.click('#apply');
  for (const day of [2,3,4,5]) {
    assert.equal(await cell(day).textContent(), 'UL');
    assert.equal(await cell(day).getAttribute('data-locked'), 'false');
    assert.equal(await cell(day).getAttribute('data-source'), 'manual-leave');
  }
  await cell(3).click();
  await page.click('#clear');
  assert.equal(await cell(3).textContent(), '-');
  assert.equal(await cell(2).textContent(), 'UL');
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
});

test('mobile fixture CSP denies Affiliate, retries failed reads and reports stale draft without overwriting it', async t => {
  let unavailable = false, revision = 'one';
  const { page, base, errors, external } = await setup(t, { role: 'CSP_ADMIN',
    readSource: (team, month) => {
      if (unavailable) throw new Error('fixture outage');
      return { ...fixtureRows(team, month), revision };
    } }, 390);
  await page.goto(base + 'admin-roster-source.html');
  await page.getByText(/Access denied/).waitFor();
  assert.equal(await page.locator('#source-review').isVisible(), false);
  await page.selectOption('#source-team', 'CSP');
  await page.getByText(/Last refreshed/).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.equal(await page.locator('#source-team option[value="Affiliate"]').evaluate(option => option.disabled), true);
  if (artifacts) await page.screenshot({ path: path.join(artifacts, 'roster-source-mobile.png') });
  await page.getByRole('button', { name: 'Open New Draft' }).click();
  await page.getByText(/Fixture source/).waitFor();
  await page.click('#save');
  unavailable = true;
  await page.getByRole('link', { name: 'Review source' }).click();
  await page.getByText(/source unavailable/).waitFor();
  unavailable = false; revision = 'two';
  await page.getByRole('button', { name: 'Refresh Data' }).click();
  await page.getByText(/Source changed since this local draft/).waitFor();
  await page.getByRole('button', { name: 'Open Published Copy' }).click();
  await page.getByRole('heading', { name: 'Compare Local Draft' }).waitFor();
  await page.getByRole('button', { name: 'Cancel' }).click();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.startsWith('spv2.roster.fixture-draft')))));
  assert.equal(saved.revision, 'one');
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
});

for (const partial of [false, true]) {
  test('fixture staffing recovery: ' + (partial ? 'one tested allocation improves but does not unblock confirmation' :
    'coordinated allocation fully resolves coverage with approval and undo'), async t => {
    const { page, base, errors, external } = await setup(t, {}, partial ? 390 : 1360);
    await page.goto(base + 'admin-roster-source.html');
    await page.getByRole('button', { name: 'Open Published Copy' }).click();
    await page.getByText(/Fixture source/).waitFor();
    await page.evaluate(async () => {
      const { fixtureHandoffKey } = await import('./js/roster-source.js');
      const { draftFor } = await import('./js/roster-model.js');
      const handoff = JSON.parse(sessionStorage.getItem(fixtureHandoffKey));
      draftFor(handoff.model, handoff.team, handoff.month).coverage['old|*|PM'] = 1;
      sessionStorage.setItem(fixtureHandoffKey, JSON.stringify(handoff));
    });
    await page.reload();
    await page.locator('#period').getByText('December 2026', { exact: true }).waitFor();
    const dialog = page.locator('#dialog'), initial = await page.locator('#summary').textContent();
    const cell = (id, date) => page.locator('[data-key="' + id + '|' + date + '"]');
    await page.click('#generate');
    await dialog.getByRole('heading', { name: 'Staffing check before generation' }).waitFor();
    await dialog.getByText(/5 unassigned staff/).waitFor();
    await dialog.getByRole('cell', { name: 'OLD Brands', exact: true }).waitFor();
    await dialog.getByRole('button', { name: 'Generate Baseline & Review' }).click();
    await dialog.getByRole('button', { name: 'Review monthly candidates' }).click();
    await dialog.getByText('Review Suggestions', { exact: true }).click();
    assert.equal(await dialog.getByRole('button', { name: 'Test Staff Allocation' }).isDisabled(), true);
    assert.doesNotMatch(await dialog.textContent(), /Lowers the required staffing/);
    if (partial) {
      await dialog.getByRole('button', { name: 'Open Provisional in Editor' }).click();
      assert.notEqual(await cell('TEST-A-1', '2026-12-02').textContent(), '-');
      await cell('TEST-A-4', '2026-12-09').click();
      assert.equal(await page.locator('#apply').isEnabled(), true);
      await page.selectOption('#assignment', 'OFF');
      await page.click('#apply');
      assert.equal(await cell('TEST-A-4', '2026-12-09').textContent(), 'OFF');
      await page.click('#undo');
      await page.click('#undo-recovery');
      assert.equal(await page.locator('#summary').textContent(), initial);
      await page.click('#generate');
      await dialog.getByRole('button', { name: 'Generate Baseline & Review' }).click();
      await dialog.getByRole('button', { name: 'Review monthly candidates' }).click();
      await dialog.getByText('Review Suggestions', { exact: true }).click();
      await dialog.getByLabel('Roster Fixture 1 (TEST-A-1)', { exact: true }).selectOption('old');
    } else await dialog.getByRole('button', { name: 'Suggest Coordinated Allocation' }).click();
    await dialog.getByRole('button', { name: 'Test Staff Allocation' }).click();
    const projection = dialog.getByText(partial ? /31 before \/ \d+ after.*Validated partial/ : /31 before \/ 0 after.*Full resolution/);
    await projection.waitFor();
    if (partial) {
      const remaining = Number((await projection.textContent()).match(/\/ (\d+) after/)[1]);
      assert.ok(remaining >= 6 && remaining < 31, 'three full calendar weeks require at least six OFF days');
    }
    assert.equal(await page.locator('#summary').textContent(), initial);
    await dialog.getByRole('button', { name: partial ? 'Apply Partial Improvement' : 'Apply Changes & Regenerate' }).click();
    await dialog.getByRole('heading', { name: partial ? 'Partial improvement applied' : 'Staff allocation applied' }).waitFor();
    assert.equal(await cell('TEST-A-2', '2026-12-06').textContent(), 'AL');
    await dialog.getByRole('button', { name: 'Continue Editing' }).click();
    await page.selectOption('#group', 'old');
    assert.equal(await page.locator('[data-person]').count(), partial ? 1 : 5);
    await page.selectOption('#group', '');
    if (partial) {
      await page.click('#preview');
      await page.click('#confirm');
      await dialog.getByText(/Publishing is blocked/).waitFor();
      assert.equal(await dialog.getByRole('button', { name: /publish|save simulated snapshot/i }).count(), 0);
      await dialog.getByRole('button', { name: 'Close dialog' }).click();
      await page.click('#preview');
    } else {
      await page.click('#preview');
      await page.click('#confirm');
      await dialog.getByLabel('I acknowledge the reminder').check();
      assert.equal(await dialog.getByRole('button', { name: 'Save simulated snapshot' }).isEnabled(), true);
      await dialog.getByRole('button', { name: 'Close dialog' }).click();
      await page.click('#preview');
    }
    await page.click('#undo-recovery');
    assert.equal(await page.locator('#summary').textContent(), initial);
    await page.selectOption('#group', 'old');
    assert.equal(await page.locator('[data-person]').count(), 0);
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  });
}
