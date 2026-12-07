const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const admin = fs.readFileSync('js/admin.js', 'utf8');
const parserStart = admin.indexOf('  const parseCsvRows =');
const parserEnd = admin.indexOf('  const exportTable =', parserStart);
const parse = csv => vm.runInNewContext(admin.slice(parserStart, parserEnd) + `
  const result = parseScheduleCsv(csv);
  validateRosterTimesBeforeUpload(result.rows);
  JSON.stringify(result);
`, { csv });

async function roster(team) {
  const { seed, contextFor, key } = await import('../js/roster-model.js');
  const model = seed();
  model.people = model.people.filter(person => person.team === team).slice(0, 1);
  const current = contextFor(model, team, '2027-01'), person = model.people[0];
  person.name = 'Example, "Test"';
  current.people[0].name = person.name;
  current.catalog.push({ id: 'NIGHT', kind: 'work', start: '20:15:30', end: '04:45:10' });
  const day = (date) => key(person.id, date);
  const work = current.catalog.find(shift => shift.kind === 'work').id;
  for (const date of current.dates) current.draft.cells[day(date)] = work;
  Object.assign(current.draft.cells, {
    [day('2026-12-31')]: work, [day('2027-02-01')]: work,
    [day('2027-01-02')]: 'NIGHT', [day('2027-01-03')]: 'OFF', [day('2027-01-04')]: 'AL',
    [day('2027-01-05')]: 'UL', [day('2027-01-06')]: 'SL'
  });
  current.approvedLeave[day('2027-01-04')] = 'AL';
  return { current, person, day };
}

for (const team of ['Affiliate', 'CSP']) test(`${team}: final CSV round-trips through the existing parser and Apps Script uploader`, async () => {
  const { scheduleCsv } = await import('../js/roster-export.js');
  const { current, person } = await roster(team);
  const file = scheduleCsv(current), parsed = JSON.parse(parse(file.bytes));
  assert.equal(file.filename, `${team}_Roster_2027-01.csv`);
  assert.equal(parsed.mode, 'flat');
  assert.equal(file.count, 31);
  assert.equal(parsed.rows.length, 31);
  assert.equal(parsed.rows[0].full_name, person.name);
  assert.ok(parsed.rows.every(row => row.team === team && row.login_id === person.login && row.staff_id === person.id && row.schedule_date.startsWith('2027-01-')));
  assert.equal(new Set(parsed.rows.map(row => `${row.login_id}|${row.schedule_date}`)).size, 31);
  assert.deepEqual(parsed.rows.slice(1, 6).map(r => [r.shift_code, r.start_time, r.end_time, r.status]), [
    ['NIGHT', '20:15:30', '04:45:10', 'WORKING'], ['OFF', '', '', 'OFF'], ['AL', '', '', 'AL'], ['UL', '', '', 'UL'], ['SL', '', '', 'SL']
  ]);

  const cells = [];
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync('backend/Code.gs', 'utf8'), ctx);
  Object.assign(ctx, {
    requireAllowedIp: () => null, getAdminAccess: () => ({ allowed_team: team }),
    listStaffRows: () => [{ login_id: person.login, staff_id: person.id, full_name: person.name, team }],
    sh: () => ({
      getDataRange: () => ({ getValues: () => [[]] }), getLastRow: () => 1, getMaxRows: () => 40,
      getRange: () => ({ setNumberFormat() {}, setValues: rows => cells.push(...rows) })
    }), makeId: () => 'test-row', nowDateTime: () => '2026-12-07 10:00:00', clearSheetCache() {}, appendAudit() {}
  });
  const result = ctx.uploadScheduleCsv({ rows: parsed.rows });
  assert.equal(result.inserted, 31);
  assert.equal(result.failed, 0);
  assert.deepEqual(Array.from(cells[1].slice(2, 11)), ['2027-01-02', person.id, person.login, person.name, team, 'NIGHT', "'20:15:30", "'04:45:10", 'WORKING']);
  assert.deepEqual(Array.from(cells[3].slice(7, 11)), ['AL', '', '', 'AL']);
});

test('upload CSV rejects duplicate IDs and logins, blank assignments and changed protected leave', async () => {
  const { scheduleCsv } = await import('../js/roster-export.js');
  const { current, day } = await roster('Affiliate');
  const person = current.people[0];
  current.people.push({ ...person, login: 'OTHER' });
  assert.throws(() => scheduleCsv(current), /Duplicate/);
  current.people[1] = { ...person, id: 'OTHER', login: person.login.toLowerCase() };
  assert.throws(() => scheduleCsv(current), /Duplicate/);
  current.people.pop();
  current.draft.cells[day('2027-01-04')] = 'OFF';
  assert.throws(() => scheduleCsv(current), /Restore protected leave/);
  delete current.draft.cells[day('2027-01-03')];
  assert.throws(() => scheduleCsv(current), /Missing or invalid assignment/);
});
