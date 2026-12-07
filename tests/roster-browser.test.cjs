const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { startPreview } = require('../scripts/roster-preview.cjs');
let browser, server, base;
const artifacts = process.env.ROSTER_ARTIFACTS;

before(async () => {
  server = await startPreview(0);
  base = 'http://127.0.0.1:' + server.address().port + '/staff-portal-v2/';
  browser = await chromium.launch({ headless: true, channel: process.env.PORTAL_TEST_BROWSER || 'chrome' });
  if (artifacts) await fs.mkdir(artifacts, { recursive: true });
});
after(async () => { await browser?.close(); server?.close(); });

async function open(width, height = 850) {
  const context = await browser.newContext({ viewport: { width, height }, acceptDownloads: true });
  const page = await context.newPage(), external = [], errors = [], requests = [];
  context.on('request', request => requests.push(request.url()));
  page.on('pageerror', error => errors.push(error.message));
  await context.route('**/*', route => {
    if (route.request().url().startsWith(base)) return route.continue();
    external.push(route.request().url());
    return route.abort();
  });
  await page.goto(base + 'admin-roster.html');
  await page.locator('#period').getByText('December 2026', { exact: true }).waitFor();
  return { context, page, external, errors, requests };
}
const cell = (page, id, date) => page.locator('[data-key="' + id + '|' + date + '"]');
const applyGenerated = async page => {
  await page.click('#generate');
  await page.getByRole('heading', { name: 'Review generated candidates' }).waitFor();
  await page.getByRole('button', { name: 'Apply candidate' }).click();
};

test('candidate relief requires explicit approval and preserves the original group in the browser', async () => {
  const { context, page, external, errors } = await open(1390);
  try {
    const { seed, contextFor, key, weekday, storageKey } = await import('../js/roster-model.js');
    const model = seed(), day = '2026-12-01', old = 'SYN-001', next = 'SYN-011', third = 'SYN-012';
    model.people = model.people.filter(p => [old, next, third].includes(p.id));
    model.groups.push({ id: 'pkr', name: 'PKR', team: 'Affiliate' });
    model.memberships.find(m => m.id === third).group = 'pkr';
    const scope = contextFor(model, 'Affiliate', '2026-12');
    for (const person of scope.people) for (const date of scope.dates) {
      scope.draft.cells[key(person.id, date)] = [0, 6].includes(weekday(date)) ? 'OFF' : person.id === next ? 'AM1' : 'AM';
    }
    scope.draft.demand['new|' + day] = { minWork: 1 };
    scope.draft.coverage['pkr|' + day + '|AM1'] = { min: 1, target: 1, max: 1 };
    scope.draft.coverage['pkr|' + day + '|AM'] = { enabled: false };
    await page.evaluate(({ storageKey, model }) => localStorage.setItem(storageKey,
      JSON.stringify({ schema: 3, model, team: 'Affiliate', month: '2026-12' })), { storageKey, model });
    await page.reload();
    await page.locator('#empty-only').check();
    await page.click('#generate');
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Review monthly candidates' }).click();
    await dialog.getByRole('button', { name: 'Test Date-Specific Relief' }).click();
    await dialog.getByLabel('NEW Brands', { exact: true }).check();
    await dialog.getByRole('button', { name: 'Find Relief' }).click();
    await dialog.getByText(/No eligible date-specific moves/).waitFor();
    await dialog.getByRole('button', { name: 'Back to candidates' }).click();
    await dialog.getByRole('button', { name: 'Test Date-Specific Relief' }).click();
    await dialog.getByRole('button', { name: 'Find Relief' }).click();
    await dialog.getByRole('heading', { name: 'Review date-specific relief' }).waitFor();
    await dialog.getByRole('row', { name: /Avery Vale.*2026-12-01.*OLD Brands.*NEW Brands.*AM/ }).waitFor();
    await dialog.getByRole('row', { name: /Kit Birch.*2026-12-01.*NEW Brands.*PKR.*AM1/ }).waitFor();
    assert.equal(await cell(page, old, day).getAttribute('data-relief'), '');
    await dialog.getByRole('button', { name: 'Review Combined Candidate' }).click();
    assert.equal(await cell(page, old, day).getAttribute('data-relief'), '');
    await dialog.getByRole('button', { name: 'Approve Candidate and Relief' }).click();
    await dialog.getByRole('heading', { name: 'Date-specific relief applied' }).waitFor();
    await dialog.getByRole('button', { name: 'Continue Editing' }).click();
    const donor = cell(page, old, day), recipient = cell(page, next, day);
    assert.equal(await donor.getAttribute('data-relief'), 'new');
    assert.equal(await recipient.getAttribute('data-relief'), 'pkr');
    assert.equal(await donor.locator('xpath=ancestor::tbody').getByText(/OLD Brands \/ 1/).count(), 1);
    assert.match(await page.locator('#validation-title').textContent(), /0 blocking/);
    await page.click('#undo');
    assert.equal(await donor.getAttribute('data-relief'), '');
    assert.match(await page.locator('#validation-title').textContent(), /1 blocking/);
    await page.click('#redo');
    assert.equal(await donor.getAttribute('data-relief'), 'new');
    await donor.click();
    await page.selectOption('#assignment', 'OFF');
    await page.click('#apply');
    assert.equal(await donor.textContent(), 'AM');
    assert.equal(await donor.getAttribute('data-relief'), 'new');
    await page.getByText(/Review or remove date-specific relief before editing/).waitFor();
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('desktop editing, bulk selection, copy/paste, undo/redo, locks and draft restore', async () => {
  const { context, page, external, errors } = await open(1390);
  try {
    assert.equal(await page.locator('[data-person]').count(), 18);
    assert.equal(await page.locator('#matrix thead th').count(), 33);
    const a = cell(page, 'SYN-001', '2026-12-01'), b = cell(page, 'SYN-001', '2026-12-02');
    const c = cell(page, 'SYN-002', '2026-12-01'), leave = cell(page, 'SYN-003', '2026-12-09');
    await a.click();
    await b.click({ modifiers: ['Shift'] });
    await page.selectOption('#assignment', 'AM');
    await page.click('#apply');
    assert.equal(await a.textContent(), 'AM');
    assert.equal(await b.textContent(), 'AM');
    await page.click('#copy');
    await c.click();
    await page.click('#paste');
    assert.equal(await c.textContent(), 'AM');
    await page.click('#undo');
    assert.equal(await c.textContent(), '-');
    await page.click('#redo');
    assert.equal(await c.textContent(), 'AM');
    await page.click('#clear');
    assert.equal(await c.textContent(), '-');
    await leave.click();
    await page.click('#apply');
    assert.equal(await leave.textContent(), 'AL');
    await page.click('#save');
    await page.reload();
    assert.equal(await a.textContent(), 'AM');
    await page.locator('#month').fill('2028-02');
    await page.locator('#month').dispatchEvent('change');
    assert.equal(await page.locator('#matrix thead th').count(), 31);
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('worker generation, preview confirmation, downloads and desktop/mobile screenshots stay local', async () => {
  const f = await open(1440, 1000);
  try {
    const { page } = f;
    assert.ok(!f.requests.some(url => url.includes('exceljs')));
    await applyGenerated(page);
    await page.getByRole('status').getByText(/Generated 18 staff/).waitFor();
    assert.match(await page.locator('#validation-title').textContent(), /0 blocking/);
    assert.equal(await cell(page, 'SYN-003', '2026-12-09').textContent(), 'AL');
    if (artifacts) await page.screenshot({ path: path.join(artifacts, 'roster-desktop.png'), fullPage: true });
    await page.click('#preview');
    assert.equal(await page.locator('button.cell').count(), 0);
    await page.click('#confirm');
    await page.getByText(/Production publishing is unavailable/).waitFor();
    await page.getByText(/Please check the Future_Leave_Requests tab/).waitFor();
    const accept = page.getByRole('button', { name: 'Save simulated snapshot' });
    assert.equal(await accept.isDisabled(), true);
    await page.getByLabel('I acknowledge the reminder').check();
    await accept.click();
    await page.selectOption('#source', '0');
    for (const format of ['csv', 'xlsx']) {
      const pending = page.waitForEvent('download');
      await page.click('#' + format);
      const download = await pending;
      assert.match(download.suggestedFilename(), /^SYNTHETIC-Affiliate-2026-12-r\d+\./);
      if (artifacts) await download.saveAs(path.join(artifacts, download.suggestedFilename()));
    }
    assert.ok(f.requests.some(url => url.includes('exceljs.min.js')));
    assert.deepEqual(f.external, []);
    assert.deepEqual(f.errors, []);
  } finally { await f.context.close(); }
  const mobile = await open(390);
  try {
    const { page } = mobile;
    await page.selectOption('#team', 'CSP');
    await applyGenerated(page);
    await page.getByRole('status').getByText(/Generated 6 staff/).waitFor();
    assert.match(await page.locator('#legend').textContent(), /22:00 - 07:00 \(\+1\)/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const sticky = await page.locator('#scroll').evaluate(scroll => {
      const name = scroll.querySelector('thead .name');
      const before = name.getBoundingClientRect().left;
      scroll.scrollLeft = 400;
      const after = name.getBoundingClientRect().left;
      return { moved: scroll.scrollLeft > 0, pinned: Math.abs(before - after) < 2 };
    });
    assert.deepEqual(sticky, { moved: true, pinned: true });
    await page.locator('#scroll').evaluate(scroll => { scroll.scrollLeft = 0; });
    if (artifacts) await page.screenshot({ path: path.join(artifacts, 'roster-mobile.png'), fullPage: true });
    assert.deepEqual(mobile.external, []);
    assert.deepEqual(mobile.errors, []);
  } finally { await mobile.context.close(); }
});

test('candidate comparison and cancellation do not change the draft; required leave acknowledgment resets after editing', async () => {
  const { context, page, external, errors } = await open(1200);
  try {
    const first = cell(page, 'SYN-001', '2026-12-01');
    await page.evaluate(() => {
      document.getElementById('generate').click();
      document.getElementById('cancel-generation').click();
    });
    assert.match(await page.locator('#notice').textContent(), /cancelled/);
    assert.equal(await first.textContent(), '-');
    await page.click('#generate');
    const dialog = page.locator('#dialog');
    await dialog.getByRole('heading', { name: 'Review generated candidates' }).waitFor();
    assert.equal(await first.textContent(), '-');
    assert.ok(await dialog.getByLabel('Preview').locator('option').count() > 1);
    await dialog.getByLabel('Preview').selectOption('1');
    await page.getByRole('button', { name: 'Apply candidate' }).click();
    await page.click('#preview');
    await page.click('#confirm');
    await page.getByLabel('I acknowledge the reminder').check();
    await page.keyboard.press('Escape');
    await page.click('#preview');
    await first.click();
    await page.click('#lock');
    await page.click('#preview');
    await page.click('#confirm');
    assert.equal(await page.getByLabel('I acknowledge the reminder').isChecked(), false);
    assert.equal(await page.getByRole('button', { name: 'Save simulated snapshot' }).isDisabled(), true);
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('coverage matrix validates independent configurations and jumps to an under-covered shift', async () => {
  const { context, page } = await open(390);
  try {
    await page.click('#coverage');
    const dialog = page.locator('#dialog');
    await dialog.getByLabel('Rule period').selectOption('2026-12-01');
    await dialog.getByLabel('AM minimum', { exact: true }).fill('2');
    await dialog.getByRole('button', { name: 'Save coverage' }).click();
    await dialog.getByText(/require minimum/).waitFor();
    await dialog.getByLabel('AM target', { exact: true }).fill('3');
    await dialog.getByLabel('AM maximum', { exact: true }).fill('4');
    await dialog.getByLabel('AM priority', { exact: true }).selectOption('3');
    await dialog.getByRole('button', { name: 'Save coverage' }).click();
    await dialog.getByText('Coverage saved.').waitFor();
    await page.keyboard.press('Escape');
    await page.click('#validation-title');
    await page.getByRole('button', { name: /OLD Brands 2026-12-01 AM: 0\/2 minimum/ }).click();
    assert.equal(await page.evaluate(() => document.activeElement.dataset.coverage), 'old|2026-12-01|AM');
    assert.equal(await page.locator('[data-coverage="old|2026-12-01|AM"]').getAttribute('data-shortfall'), 'true');
    assert.equal(await page.locator('[data-coverage="new|2026-12-01|AM"]').getAttribute('data-shortfall'), 'false');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  } finally { await context.close(); }
});

test('weekly demand panel saves scoped weekday and date limits and shows capacity on mobile', async () => {
  const { context, page, errors, external } = await open(390);
  try {
    await page.click('#demand');
    const dialog = page.locator('#dialog');
    await dialog.getByRole('heading', { name: 'Weekly Demand & OFF Planning' }).waitFor();
    await dialog.getByLabel('Fri workload').selectOption('Very Busy');
    await dialog.getByLabel('Fri OFF maximum').fill('1');
    await dialog.getByLabel('Fri OFF preferred').fill('2');
    await dialog.getByRole('button', { name: 'Save demand' }).click();
    await dialog.getByText(/do not set preferred OFF above/).waitFor();
    await dialog.getByLabel('Fri OFF preferred').fill('1');
    await dialog.getByRole('button', { name: 'Save demand' }).click();
    await dialog.getByText('Demand saved.').waitFor();
    await dialog.getByLabel('Rule period').selectOption('2026-12-04');
    assert.equal(await dialog.getByLabel('2026-12-04 OFF maximum').inputValue(), '1');
    await dialog.getByLabel('2026-12-04 OFF maximum').fill('0');
    await dialog.getByLabel('2026-12-04 OFF preferred').fill('0');
    await dialog.getByRole('button', { name: 'Save demand' }).click();
    await dialog.getByText(/not proof of feasible OFF pairs/).waitFor();
    await dialog.getByLabel('Demand group', { exact: true }).selectOption('new');
    assert.equal(await dialog.getByLabel('2026-12-04 OFF maximum').inputValue(), '');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (artifacts) await page.screenshot({ path: path.join(artifacts, 'roster-planning-mobile.png') });
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
  } finally { await context.close(); }
});

async function setRecoveryDraft(page) {
  await page.evaluate(async () => {
    const { seed, draftFor, save } = await import(new URL('js/roster-model.js', location.href));
    const model = seed(), draft = draftFor(model, 'Affiliate', '2026-12');
    for (const date of ['2026-12-07', '2026-12-08']) {
      draft.cells['SYN-001|' + date] = 'PM';
      draft.locks['SYN-001|' + date] = true;
      draft.coverage['old|' + date + '|PM'] = { min: 0, target: 0, max: 0 };
    }
    save(localStorage, model, 'Affiliate', '2026-12');
  });
  await page.reload();
  await page.selectOption('#group', 'old');
  await page.selectOption('#scope', 'group');
  await page.selectOption('#generation', 'balanced');
  await page.check('#empty-only');
}

test('desktop recovery trial failure is atomic, a verified second trial applies, and Undo restores both settings and cells', async () => {
  const { context, page, external, errors } = await open(1440, 950);
  try {
    await setRecoveryDraft(page);
    const revision = await page.locator('#summary').textContent();
    const dialog = page.locator('#dialog');
    await page.click('#generate');
    await dialog.getByRole('heading', { name: 'Generation diagnostics' }).waitFor();
    await dialog.getByText(/Selected scope: 307 unassigned.*Full month: 554 unassigned/).waitFor();
    const first = dialog.getByLabel(/2026-12-07.*0 to 1/), second = dialog.getByLabel(/2026-12-08.*0 to 1/);
    await first.check();
    await dialog.getByRole('button', { name: 'Apply & Regenerate' }).click();
    await dialog.getByRole('heading', { name: 'Review generated candidates' }).waitFor();
    await dialog.getByText(/remaining|partial|did not qualify/i).first().waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Apply Changes & Regenerate' }).count(), 0);
    await dialog.getByRole('button', { name: 'Discard changes' }).click();
    await dialog.getByText('Review Suggestions', { exact: true }).click();
    assert.equal(await page.locator('#summary').textContent(), revision);
    if (artifacts) await page.screenshot({ path: path.join(artifacts, 'roster-recovery-failure.png') });
    await first.check();
    await second.check();
    await dialog.getByRole('button', { name: 'Test Selected Recommendations' }).click();
    await dialog.getByText(/trial produced a valid candidate/).waitFor();
    assert.equal(await page.locator('#summary').textContent(), revision);
    if (artifacts) await page.screenshot({ path: path.join(artifacts, 'roster-recovery-success.png') });
    await dialog.getByRole('button', { name: 'Apply Changes & Regenerate' }).click();
    await dialog.getByRole('button', { name: 'Continue Editing' }).click();
    assert.equal(await cell(page, 'SYN-001', '2026-12-07').textContent(), 'PM');
    assert.notEqual(await cell(page, 'SYN-002', '2026-12-07').textContent(), '-');
    await page.click('#undo');
    assert.equal(await page.locator('#summary').textContent(), revision);
    assert.equal(await cell(page, 'SYN-002', '2026-12-07').textContent(), '-');
    await page.click('#generate');
    await dialog.getByRole('heading', { name: 'Generation diagnostics' }).waitFor();
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('mobile diagnostics navigate to an effective date and do not overflow', async () => {
  const { context, page, external, errors } = await open(390);
  try {
    await setRecoveryDraft(page);
    const dialog = page.locator('#dialog');
    await page.click('#generate');
    await dialog.getByRole('heading', { name: 'Generation diagnostics' }).waitFor();
    assert.ok(await dialog.evaluate(node => node.getBoundingClientRect().right <= innerWidth));
    if (artifacts) await page.screenshot({ path: path.join(artifacts, 'roster-recovery-mobile.png') });
    await dialog.getByRole('button', { name: 'Open first affected setting or cell' }).click();
    await dialog.getByRole('heading', { name: 'Coverage matrix' }).waitFor();
    assert.equal(await dialog.getByLabel('Rule period').inputValue(), '2026-12-07');
    assert.equal(await dialog.getByLabel('PM maximum', { exact: true }).inputValue(), '0');
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('manual retry recovers after a budget-limited worker; incomplete candidate is view-only', async () => {
  const { context, page, external, errors } = await open(1180);
  try {
    await page.addInitScript(() => {
      const Original = window.Worker;
      window.Worker = class extends Original {
        postMessage(data) {
          super.postMessage(data.options.retry ? data : { ...data, options: { ...data.options, budget: 40 } });
        }
      };
    });
    await page.reload();
    await page.selectOption('#group', 'old');
    await page.selectOption('#scope', 'group');
    await page.selectOption('#generation', 'balanced');
    await page.click('#generate');
    const dialog = page.locator('#dialog');
    await dialog.getByText(/Search budget reached. Feasibility is unknown/).waitFor();
    await dialog.getByRole('button', { name: 'View Best Possible Draft' }).click();
    await dialog.getByText(/Invalid for final confirmation or publishing/).waitFor();
    assert.equal(await dialog.getByRole('button', { name: /apply|confirm|publish/i }).count(), 0);
    assert.ok(await dialog.locator('td.error').count() > 0);
    if (artifacts) await page.screenshot({ path: path.join(artifacts, 'roster-recovery-incomplete.png') });
    await dialog.getByRole('button', { name: 'Back to diagnostics' }).click();
    await dialog.getByRole('button', { name: 'Retry Generation' }).click();
    await dialog.getByRole('heading', { name: 'Review generated candidates' }).waitFor();
    assert.equal(await cell(page, 'SYN-002', '2026-12-07').textContent(), '-');
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('mobile monthly recovery shows 100 percent assignment with cap conflicts and cannot apply the provisional plan', async () => {
  const { context, page, external, errors } = await open(390);
  try {
    await setRecoveryDraft(page);
    const dialog = page.locator('#dialog');
    await page.click('#generate');
    await dialog.getByText(/Disproven under current settings/).waitFor();
    await dialog.getByText(/before: 100.0% assigned/i).first().waitFor();
    await dialog.getByRole('button', { name: 'Review monthly candidates' }).click();
    await dialog.getByRole('heading', { name: 'Best Available Monthly Roster' }).waitFor();
    await dialog.getByText(/Provisional plans cannot be applied/).waitFor();
    await dialog.getByText(/100.0% assigned/).first().waitFor();
    await dialog.getByText('Review Suggestions', { exact: true }).click();
    assert.ok(await dialog.getByRole('button', { name: 'Apply Changes & Regenerate' }).isDisabled());
    assert.equal(await dialog.getByRole('button', { name: /confirm|publish/i }).count(), 0);
    assert.ok(await dialog.evaluate(node => node.getBoundingClientRect().right <= innerWidth));
    if (artifacts) await page.screenshot({ path: path.join(artifacts, 'roster-monthly-provisional-mobile.png') });
    await dialog.getByRole('button', { name: 'Back to diagnostics' }).click();
    await dialog.getByLabel(/2026-12-07.*0 to 1/).check();
    await dialog.getByLabel(/2026-12-08.*0 to 1/).check();
    await dialog.getByRole('button', { name: 'Apply & Regenerate' }).click();
    await dialog.getByText(/Before trial:.*After trial:/).first().waitFor();
    await dialog.getByRole('button', { name: 'Discard changes' }).click();
    assert.equal(await cell(page, 'SYN-002', '2026-12-07').textContent(), '-');
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

async function setWeeklyCaps(page) {
  await page.evaluate(async () => {
    const { seed, draftFor, save } = await import(new URL('js/roster-model.js', location.href));
    const model = seed(), draft = draftFor(model, 'Affiliate', '2026-12');
    for (const [shift, min, max] of [['AM', 2, 2], ['AM1', 1, 1], ['PM1', 1, 1], ['PM', 1, 2]]) {
      draft.coverage['old|*|' + shift] = { min, target: min, max };
    }
    draft.cells['SYN-001|2026-12-07'] = 'PM'; draft.locks['SYN-001|2026-12-07'] = true;
    save(localStorage, model, 'Affiliate', '2026-12');
  });
  await page.reload();
  await page.selectOption('#group', 'old');
  await page.selectOption('#scope', 'group');
  await page.selectOption('#generation', 'pm');
  await page.check('#empty-only');
}

test('desktop coordinated coverage trial exposes exact changes, applies only after approval, then undoes settings and assignments', async () => {
  const { context, page, external, errors } = await open(1440, 980);
  try {
    await setWeeklyCaps(page);
    const dialog = page.locator('#dialog'), revision = await page.locator('#summary').textContent();
    await page.click('#generate');
    await dialog.getByRole('button', { name: 'Review monthly candidates' }).click();
    await dialog.getByText('Review Suggestions', { exact: true }).click();
    await dialog.getByRole('heading', { name: 'Recommended Adjustments' }).waitFor();
    await dialog.getByText(/40 working slots.*36 permitted/).waitFor();
    await dialog.getByRole('button', { name: 'Compare Alternatives' }).click();
    await dialog.getByText('Tested recovery alternatives', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: 'Compare Alternatives' }).click();
    if (artifacts) await page.screenshot({ path: path.join(artifacts, 'roster-coverage-recommendations-desktop.png') });
    await dialog.getByRole('button', { name: 'Auto Optimize Coverage' }).click();
    await dialog.getByRole('heading', { name: 'Review generated candidates' }).waitFor();
    await dialog.getByText(/After trial:.*155\/155 required slots.*0 over caps.*0 blockers/).first().waitFor();
    await dialog.locator('summary').filter({ hasText: /exact-date coverage changes/ }).click();
    const apply = dialog.getByRole('button', { name: 'Apply Changes & Regenerate' });
    assert.equal(await apply.isEnabled(), true);
    assert.equal(await page.locator('#summary').textContent(), revision);
    if (artifacts) await page.screenshot({ path: path.join(artifacts, 'roster-coverage-trial-desktop.png') });
    await apply.click();
    await dialog.getByRole('heading', { name: 'Coverage changes applied' }).waitFor();
    assert.equal(await cell(page, 'SYN-001', '2026-12-07').textContent(), 'PM');
    assert.equal(await cell(page, 'SYN-003', '2026-12-09').textContent(), 'AL');
    assert.notEqual(await cell(page, 'SYN-002', '2026-12-07').textContent(), '-');
    await dialog.getByRole('button', { name: 'Undo Applied Changes' }).click();
    assert.equal(await page.locator('#summary').textContent(), revision);
    assert.equal(await cell(page, 'SYN-002', '2026-12-07').textContent(), '-');
    await page.click('#coverage');
    assert.equal(await dialog.getByLabel('PM maximum', { exact: true }).inputValue(), '2');
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('mobile selects multiple recommendations and can convert selected strict caps without changing other shifts', async () => {
  const { context, page, external, errors } = await open(390);
  try {
    await setRecoveryDraft(page);
    const dialog = page.locator('#dialog');
    await page.click('#generate');
    await dialog.getByRole('button', { name: 'Review monthly candidates' }).click();
    await dialog.getByText('Review Suggestions', { exact: true }).click();
    await dialog.getByRole('heading', { name: 'Recommended Adjustments' }).waitFor();
    assert.ok(await dialog.evaluate(node => node.getBoundingClientRect().right <= innerWidth));
    if (artifacts) await page.screenshot({ path: path.join(artifacts, 'roster-coverage-recommendations-mobile.png') });
    await dialog.getByLabel(/2026-12-07.*0 to 1/).check();
    await dialog.getByLabel(/2026-12-08.*0 to 1/).check();
    await dialog.getByRole('button', { name: 'Test Selected Recommendations' }).click();
    await dialog.getByRole('button', { name: 'Apply Changes & Regenerate' }).waitFor();
    await dialog.getByRole('button', { name: 'Discard changes' }).click();
    await dialog.getByText('Review Suggestions', { exact: true }).click();
    await dialog.getByRole('button', { name: 'Edit Coverage Settings' }).click();
    await dialog.getByRole('heading', { name: 'Coverage matrix' }).waitFor();
    assert.equal(await dialog.getByLabel('PM maximum', { exact: true }).inputValue(), '0');
    await dialog.getByLabel('PM select cap to convert').check();
    await dialog.getByRole('button', { name: 'Convert selected caps to targets' }).click();
    assert.equal(await dialog.getByLabel('PM maximum', { exact: true }).inputValue(), '');
    assert.equal(await dialog.getByLabel('PM minimum', { exact: true }).inputValue(), '0');
    await dialog.getByRole('button', { name: 'Save coverage' }).click();
    await dialog.getByText('Coverage saved.', { exact: true }).waitFor();
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('Smart Adjustments previews month-only relief and added caps together before applying or undoing', async () => {
  const { context, page, external, errors } = await open(1190);
  try {
    const donorName = await page.evaluate(async () => {
      const m = await import('./js/roster-model.js'), model = m.seed();
      const ctx = m.contextFor(model, 'Affiliate', '2026-12');
      const [donor, second] = ctx.people.filter(p => p.group === 'old'), recipient = ctx.people.find(p => p.group === 'new');
      const ids = [donor.id, second.id, recipient.id];
      model.people = model.people.filter(person => ids.includes(person.id));
      model.leave = {};
      const historic = m.draftFor(model, 'Affiliate', '2026-11');
      const draft = m.draftFor(model, 'Affiliate', '2026-12');
      for (const [person, pair] of [[donor, 4], [second, 2], [recipient, 6]]) {
        draft.preferences[person.id] = { fixed: 'AM1' };
        for (let i = 1; i <= 7; i++) {
          const date = m.dateAt(m.dayIndex(ctx.dates[0]) - i);
          historic.cells[m.key(person.id, date)] = (m.weekday(date) - pair + 7) % 7 < 2 ? 'OFF' : 'AM1';
        }
      }
      draft.coverage['new|*|AM1'] = { min: 1, target: 1, max: 1 };
      m.save(localStorage, model, 'Affiliate', '2026-12');
      return donor.name;
    });
    await page.reload();
    const dialog = page.locator('#dialog'), original = await page.locator('#summary').textContent();
    await page.click('#generate');
    await dialog.getByRole('button', { name: 'Review monthly candidates' }).click();
    await dialog.getByText('Review Suggestions', { exact: true }).click();
    await dialog.getByLabel('Month-only relief: ' + donorName, { exact: true }).selectOption('new');
    await dialog.getByRole('button', { name: 'Test Selected Recommendations' }).click();
    await dialog.getByRole('button', { name: 'Test Combined Plan with Targeted Caps' }).click();
    await dialog.getByText(/Full month after:.*31\/31 required slots.*0 blockers/).waitFor();
    assert.equal(await page.locator('#summary').textContent(), original);
    await dialog.getByRole('button', { name: 'Apply Changes & Regenerate' }).click();
    await dialog.getByRole('heading', { name: 'Staff allocation applied' }).waitFor();
    await dialog.getByRole('button', { name: 'Undo Applied Changes' }).click();
    assert.equal(await page.locator('#summary').textContent(), original);
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('generated draft reviews and approves a dated OFF-cap exception before simulated confirmation', async () => {
  const { context, page, external, errors } = await open(1280);
  try {
    await page.evaluate(async () => {
      const { seed, contextFor, save, key, weekday } = await import('./js/roster-model.js');
      const model = seed();
      model.people = model.people.slice(0, 1);
      model.leave = {};
      const ctx = contextFor(model, 'Affiliate', '2026-12');
      const person = ctx.people[0];
      ctx.draft.preferences[person.id] = { fixed: 'AM', offPair: 6 };
      for (const date of ctx.dates) {
        const cell = key(person.id, date);
        ctx.draft.cells[cell] = [0, 6].includes(weekday(date)) ? 'OFF' : 'AM';
        ctx.draft.sources[cell] = 'manual';
      }
      save(localStorage, model, 'Affiliate', ctx.month);
    });
    await page.reload();
    await applyGenerated(page);
    const dialog = page.getByRole('dialog');
    await page.locator('#demand').click();
    // Use an exact date so a single waiver cannot change weekly defaults.
    await dialog.getByLabel('Rule period').selectOption('2026-12-12');
    await dialog.getByLabel('2026-12-12 OFF maximum').fill('0');
    await dialog.getByRole('button', { name: 'Save demand' }).click();
    await dialog.getByRole('button', { name: 'Close dialog' }).click();
    await page.locator('#preview').click();
    await page.locator('#confirm').click();
    await dialog.getByRole('button', { name: 'Calculate Smart Adjustments' }).click();
    await dialog.getByRole('row', { name: /OLD Brands.*2026-12-12.*0.*1/ }).waitFor();
    await dialog.getByRole('button', { name: 'Approve & Apply All' }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.locator('#undo-recovery').click();
    await page.getByText('Restored the draft before recovery.').waitFor();
    await page.locator('#preview').click();
    await page.locator('#confirm').click();
    await dialog.getByRole('button', { name: 'Calculate Smart Adjustments' }).click();
    await dialog.getByRole('button', { name: 'Approve & Apply All' }).click();
    await page.locator('#preview').click();
    await page.locator('#confirm').click();
    await dialog.getByLabel('I acknowledge the reminder').check();
    assert.equal(await dialog.getByRole('button', { name: 'Save simulated snapshot' }).isEnabled(), true);
    await dialog.getByRole('button', { name: 'Save simulated snapshot' }).click();
    assert.equal(await cell(page, 'SYN-001', '2026-12-12').textContent(), 'OFF');
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('desktop diagnostic export and isolated replay retain settings without overwriting browser storage', async () => {
  const { context, page, external, errors } = await open(1360);
  try {
    await setRecoveryDraft(page);
    const dialog = page.locator('#dialog');
    const original = await page.evaluate(() => localStorage.getItem('spv2.syntheticRoster.v1'));
    await page.click('#diagnostic-bundle');
    const downloading = page.waitForEvent('download');
    await dialog.getByRole('button', { name: 'Export anonymized diagnostic bundle' }).click();
    const file = await downloading;
    const data = await fs.readFile(await file.path());
    assert.doesNotMatch(data.toString(), /Avery Vale|SYNLOGIN|SYN-001/);
    await dialog.getByLabel('Diagnostic JSON').setInputFiles({ name: file.suggestedFilename(), mimeType: 'application/json', buffer: data });
    await dialog.getByRole('button', { name: 'Replay imported bundle' }).click();
    await dialog.getByRole('heading', { name: 'Best Available Monthly Roster' }).waitFor();
    await dialog.getByRole('cell', { name: 'Staff-01', exact: true }).waitFor();
    assert.equal(await dialog.getByRole('button', { name: /apply|confirm|publish/i }).count(), 0);
    if (artifacts) await page.screenshot({ path: path.join(artifacts, 'roster-diagnostic-replay-desktop.png') });
    assert.equal(await page.evaluate(() => localStorage.getItem('spv2.syntheticRoster.v1')), original);
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

async function overrideLeave(page, value, reason) {
  await page.selectOption('#assignment', value);
  await page.click('#override-leave');
  const dialog = page.locator('#dialog');
  await dialog.getByRole('heading', { name: 'Override approved leave', exact: true }).waitFor();
  if (reason !== undefined) {
    await dialog.getByLabel('Reason for modification').fill(reason);
    await dialog.getByRole('button', { name: 'Confirm Override' }).click();
  }
  return dialog;
}

test('desktop Cameron AL requires an explicit reason, survives generation, reload and audit CSV', async () => {
  const { context, page, external, errors } = await open(1440, 920);
  try {
    await page.selectOption('#group', 'old');
    await page.selectOption('#scope', 'group');
    const c = cell(page, 'SYN-003', '2026-12-09');
    await c.click();
    assert.equal(await c.textContent(), 'AL');
    assert.equal(await c.getAttribute('data-source'), 'approved');
    assert.equal(await c.getAttribute('data-locked'), 'false');
    await page.selectOption('#assignment', 'AL');
    await page.click('#override-leave');
    assert.equal(await page.locator('#dialog').isVisible(), false);
    if (artifacts) await page.screenshot({ path: path.join(artifacts, 'roster-approved-leave-before.png') });
    let dialog = await overrideLeave(page, 'AM');
    await dialog.getByText('Cameron Flint', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: 'Confirm Override' }).click();
    await dialog.getByText(/Enter a reason/).waitFor();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(await c.textContent(), 'AL');
    dialog = await overrideLeave(page, 'AM');
    await dialog.getByLabel('Reason for modification').fill('Synthetic morning coverage');
    if (artifacts) await page.screenshot({ path: path.join(artifacts, 'roster-approved-leave-override-desktop.png') });
    await dialog.getByRole('button', { name: 'Confirm Override' }).click();
    assert.equal(await c.textContent(), 'AM');
    assert.equal(await c.getAttribute('data-source'), 'overridden');
    await page.click('#undo'); assert.equal(await c.textContent(), 'AL');
    await page.click('#redo'); assert.equal(await c.textContent(), 'AM');
    await applyGenerated(page);
    assert.equal(await c.textContent(), 'AM');
    if (artifacts) {
      await c.click();
      await page.screenshot({ path: path.join(artifacts, 'roster-approved-leave-after.png') });
    }
    await page.click('#save');
    await page.reload();
    assert.equal(await c.textContent(), 'AM');
    assert.equal(await c.getAttribute('data-source'), 'overridden');
    const event = page.waitForEvent('download');
    await page.click('#audit-csv');
    const download = await event;
    assert.match(await fs.readFile(await download.path(), 'utf8'), /"Cameron Flint".*"AL","AL","AM","Synthetic morning coverage"/);
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('mobile bulk manual leave edits and explicit row/cell locks remain independent of approved leave', async () => {
  const { context, page, external, errors } = await open(390);
  try {
    await page.selectOption('#group', 'old');
    const c = cell(page, 'SYN-003', '2026-12-09');
    const rowLock = page.getByRole('button', { name: 'Toggle staff lock for Cameron Flint' });
    await rowLock.click();
    await c.click();
    await page.selectOption('#assignment', 'OFF');
    await page.click('#override-leave');
    await page.getByRole('status').getByText(/Unlock the manually locked/).waitFor();
    await rowLock.click();
    assert.equal(await c.getAttribute('data-source'), 'approved');
    await page.click('#lock'); assert.equal(await c.getAttribute('data-locked'), 'true');
    await page.click('#lock'); assert.equal(await c.getAttribute('data-locked'), 'false');
    const dialog = await overrideLeave(page, 'OFF');
    await dialog.getByLabel('Reason for modification').fill('Synthetic rest plan');
    assert.ok(await dialog.evaluate(node => node.getBoundingClientRect().right <= innerWidth));
    if (artifacts) await page.screenshot({ path: path.join(artifacts, 'roster-approved-leave-override-mobile.png') });
    await dialog.getByRole('button', { name: 'Confirm Override' }).click();
    assert.equal(await c.textContent(), 'OFF');
    await overrideLeave(page, 'SL', 'Synthetic alternate leave');
    assert.equal(await c.textContent(), 'SL');
    const a = cell(page, 'SYN-004', '2026-12-10'), b = cell(page, 'SYN-005', '2026-12-10');
    await page.check('#multi');
    await c.click();
    await a.click(); await b.click();
    for (const code of ['AL', 'SL', 'UL', 'PM', '']) {
      await page.selectOption('#assignment', { value: code });
      await page.click('#apply');
      assert.equal(await a.textContent(), code || '-');
      assert.equal(await b.textContent(), code || '-');
      if (['AL', 'SL', 'UL'].includes(code)) assert.equal(await a.getAttribute('data-source'), 'manual-leave');
    }
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('clear all and reset require confirmation; scoped undo restores the override and reset audit state', async () => {
  const { context, page, external, errors } = await open(1360);
  try {
    await page.selectOption('#group', 'old');
    const c = cell(page, 'SYN-003', '2026-12-09');
    await c.click();
    const dialog = page.locator('#dialog');
    const operation = async value => {
      await page.click('#clear-roster');
      await dialog.getByLabel('Operation').selectOption(value);
      await dialog.getByLabel('Roster scope').selectOption('staff');
      await dialog.getByRole('button', { name: 'Review operation' }).click();
      await dialog.getByRole('button', { name: 'Confirm roster operation' }).click();
    };
    await operation('all');
    await dialog.getByText('Unassigned', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(await c.textContent(), 'AL');
    await operation('all');
    await dialog.getByLabel('Reason for modification').fill('Synthetic staff reset');
    await dialog.getByRole('button', { name: 'Confirm Override' }).click();
    assert.equal(await c.textContent(), '-');
    assert.equal(await c.getAttribute('data-source'), 'overridden');
    await operation('reset');
    assert.equal(await c.textContent(), 'AL');
    assert.equal(await c.getAttribute('data-source'), 'approved');
    await page.click('#undo'); assert.equal(await c.textContent(), '-');
    await page.click('#redo'); assert.equal(await c.textContent(), 'AL');
    await page.selectOption('#group', 'new');
    assert.equal(await cell(page, 'SYN-015', '2026-12-17').textContent(), 'SL');
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});
