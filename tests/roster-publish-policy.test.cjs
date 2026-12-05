const { test } = require('node:test');
const assert = require('node:assert/strict');

test('January opening-week exception is specific to the authorized staff, history and exact assignments', async () => {
  const { prepare } = await import('../backend/roster-publish-validator.js');
  const { validate } = await import('../js/roster-generator.js');
  const { prepareRosterSource, sourceDraft, publicationConfiguration } = await import('../js/roster-source.js');
  const { contextFor, weekday } = await import('../js/roster-model.js');
  const team = 'Affiliate', month = '2027-01', id = 'STAFF-TEST';
  const shifts = [['PM1', '12:30:00', '21:30:00'], ['PM', '14:30:00', '23:30:00'], ['OFF', '', '']];
  const schedule = ['OFF', 'PM1', 'PM', 'PM'].map((shift, i) => ({
    staff_id: id, team, schedule_month: '2026-12', schedule_date: '2026-12-' + (28 + i),
    shift_code: shift, start_time: shifts.find(s => s[0] === shift)[1], end_time: shifts.find(s => s[0] === shift)[2],
    status: shift === 'OFF' ? 'OFF' : 'WORKING'
  }));
  const source = { ok: true, team, month, timeZone: 'Asia/Colombo', principal: 'server', teams: [team],
    staff: [{ staff_id: id, full_name: 'Sabbir Hossain', login_id: 'fixture', team, status: 'ACTIVE', joining_date: '2025-01-01' }],
    shifts: shifts.map(([shift_code, start_time, end_time]) => ({ team, shift_code, start_time, end_time, active: 'YES' })),
    schedule, revision: 'fixture' };
  const ctx = contextFor(sourceDraft(prepareRosterSource(source, team, month), [id]), team, month);
  const records = ctx.dates.map(date => ({ staffId: id, date, shift: date === '2027-01-02' ? 'PM' :
    [0, 6].includes(weekday(date)) ? 'OFF' : 'PM' }));
  assert.ok(prepare(source, team, month, publicationConfiguration(ctx), publicationConfiguration(ctx), records).counts.conflicting);
  ctx.draft.rules.approvedOpeningOff = { [id]: '2027-01-01' };
  const approved = publicationConfiguration(ctx);
  const result = prepare(source, team, month, approved, approved, records);
  const asCells = rows => Object.fromEntries(rows.map(r => [r.staffId + '|' + r.date, r.shift]));
  assert.equal(result.counts.conflicting, 0, result.conflicts.join('\n'));
  assert.deepEqual(result.conflicts, validate(ctx, asCells(records)).errors.map(e => e.label));
  assert.deepEqual(result.exceptions.opening, [{ staffId: id, weekStart: '2026-12-28', weekEnd: '2027-01-03' }]);
  assert.ok(result.changed.every(r => r.date.startsWith(month)));
  const wrongPerson = structuredClone(source);
  wrongPerson.staff[0].full_name = 'Another Person';
  assert.throws(() => prepare(wrongPerson, team, month, approved, approved, records), /outside the approved staff/);
  const changed = records.map(row => row.date === '2027-01-02' ? { ...row, shift: 'OFF' } : row);
  assert.throws(() => prepare(source, team, month, approved, approved, changed), /history changed/);
  const later = records.map(row => row.date === '2027-01-10' ? { ...row, shift: 'PM' } : row);
  const conflicts = prepare(source, team, month, approved, approved, later).conflicts;
  assert.ok(conflicts.length);
  assert.deepEqual(conflicts, validate(ctx, asCells(later)).errors.slice(0, 15).map(e => e.label));
});
