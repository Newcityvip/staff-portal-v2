import { key, isLocked, protectedNonWork } from './roster-model.js';
import { coverageRule, coverageReport, eligible, staffRules } from './roster-policy.js';
import { pairedPolicy, phasesFor, phaseIndices, allPairs } from './roster-weekly.js';
import { validate } from './roster-generator.js';

// Conservative local search: only accept a strict reduction of existing errors,
// with no new error identities. Never change rules, leave, relief or manual cells.
export function smartFixes(context, limit = 5) {
  let cells = { ...context.draft.cells };
  let checked = validate(context, cells);
  const before = checked.errors.length, steps = [];
  if (!pairedPolicy(context)) return { cells, before, after: before, steps };
  const identity = e => JSON.stringify([e.type, e.cell, e.coverage, e.label]);
  for (let round = 0; round < limit && checked.errors.length; round++) {
    const existing = new Set(checked.errors.map(identity));
    let best = null;
    for (const person of context.people) {
      if (context.conflicts?.includes(person.id)) continue;
      const rules = staffRules(context, person.id);
      for (const pair of phaseIndices(allPairs)) for (const shift of context.catalog.filter(s => s.kind === 'work' && eligible(rules, s))) {
        const trial = { ...cells }, changes = [];
        let safe = true;
        for (const date of context.dates) {
          const k = key(person.id, date), old = cells[k];
          if (protectedNonWork(context, k) || context.draft.leaveOverrides?.[k] || context.draft.relief?.[k]) continue;
          const code = phasesFor(date, true) & (1 << pair) ? 'OFF' : shift.id;
          if (old === code) continue;
          if (isLocked(context, person.id, date) || context.draft.sources?.[k] === 'manual' || code !== 'OFF' && !coverageRule(context, person.group, date, code).enabled) { safe = false; break; }
          trial[k] = code; changes.push({ date, old, code });
        }
        if (!safe || !changes.length) continue;
        const result = validate(context, trial);
        if (result.errors.length >= checked.errors.length || result.errors.some(e => !existing.has(identity(e)))) continue;
        if (!best || result.errors.length < best.result.errors.length || result.errors.length === best.result.errors.length && changes.length < best.changes.length) best = { trial, result, changes, person: person.name };
      }
    }
    if (!best) break;
    steps.push({ person: best.person, changes: best.changes, before: checked.errors.length, after: best.result.errors.length });
    cells = best.trial; checked = best.result;
  }
  return { cells, before, after: checked.errors.length, steps };
}

// Propose explicit date-only capacity exceptions; never reduce coverage floors.
export function suggestOffCapCorrections(context, cells = context.draft.cells) {
  const demand = { ...context.draft.demand }, changes = [];
  const before = validate(context, cells);
  if (!pairedPolicy(context)) return { demand, changes, before: before.errors.length, after: before.errors.length };
  for (const day of coverageReport(context, cells).daily) {
    if (day.demand.maxOff === null || day.off <= day.demand.maxOff || day.shortfall ||
        day.shifts.some(s => s.max !== null && s.max !== undefined && s.count > s.max)) continue;
    demand[day.group + "|" + day.date] = { ...day.demand, maxOff: day.off };
    changes.push({ group: day.name, date: day.date, old: day.demand.maxOff, code: day.off });
  }
  const trial = { ...context, draft: { ...context.draft, demand } };
  const after = validate(trial, cells);
  return { demand, changes, before: before.errors.length, after: after.errors.length };
}
