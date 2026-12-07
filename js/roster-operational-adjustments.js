import { exceptionKey, key } from "./roster-model.js";
import { coverageGroup, coverageReport, coverageRule, validCoverage } from "./roster-policy.js";
import { pairedPolicy, validDemand } from "./roster-weekly.js";
import { recommendRelief, reliefTrial } from "./roster-relief.js";
import { validate } from "./roster-generator.js";

export const exceptionLabels = { min: "Minimum shift coverage", minWork: "Minimum working staff", maxOff: "Maximum OFF", max: "Maximum shift coverage" };
export const exceptionShifts = { minWork: "Working staff", maxOff: "OFF" };
const withoutExceptions = context => ({ ...context, draft: { ...context.draft, operationalExceptions: {} } });
const actual = (day, shift) => shift === "WORKING" ? day.working : shift === "OFF" ? day.off : day.shifts.find(s => s.id === shift)?.count;
const requirement = (day, shift, field) => ["minWork", "maxOff"].includes(field) ? day.demand[field] : day.shifts.find(s => s.id === shift)?.[field];
const dayKey = day => day.group + "|" + day.date;

export function reliefOptions(context, today) {
  // A manual or historic assignment may not be reallocated even if its shift stays the same.
  const locks = { ...context.draft.locks };
  for (const person of context.people) for (const date of context.dates) {
    const cell = key(person.id, date);
    if (date < today || context.draft.sources?.[cell] === "manual") locks[cell] = true;
  }
  const guarded = { ...context, draft: { ...context.draft, locks } };
  const proposal = recommendRelief(guarded, guarded.draft.cells);
  if (!proposal) return [];
  return context.dates.flatMap(date => {
    const moves = proposal.moves.filter(move => move.date === date);
    return moves.length ? [{ date, moves, impact: proposal.changed.filter(r => r.date === date) }] : [];
  });
}

export function reviewRelief(context, moves, today) {
  if (!moves.length) return context;
  if (moves.some(move => move.date < today || context.draft.sources?.[key(move.person, move.date)] === "manual" ||
      context.draft.relief?.[key(move.person, move.date)])) return null;
  const trial = reliefTrial(context, moves);
  return trial.error || trial.violations.length ? null : trial.context;
}

export function requirementOptions(context, today, confirmed = []) {
  if (!pairedPolicy(context)) return [];
  const original = new Map(coverageReport(withoutExceptions(context), context.draft.cells).daily.map(day => [dayKey(day), day]));
  const proposals = [];
  for (const day of coverageReport(context, context.draft.cells).daily) {
    if (day.date < today) continue;
    const add = (shift, field, reason) => {
      const current = requirement(day, shift, field), achieved = actual(day, shift);
      if (!Number.isInteger(current) || (field === "min" || field === "minWork" ? achieved >= current : achieved <= current)) return;
      const related = confirmed.filter(item => item.group === day.group && day.date >= item.date && day.date <= (item.end || item.date) &&
        (item.shift === shift || !item.shift) && ["eligible-coverage", "staffing", "weekly-capacity", "weekly-work-capacity",
          "weekly-minimum-capacity", "overlapping-eligibility", "proven-off-caps", "off-cap", "shift-cap", "daily-work-capacity"].includes(item.code));
      const proof = related.find(item => item.code === (field === "maxOff" ? "proven-off-caps" : "weekly-minimum-capacity")) || related[0];
      proposals.push({ id: exceptionKey(day.group, day.date, shift, field), group: day.group, date: day.date, shift, field,
        original: requirement(original.get(dayKey(day)), shift, field), current, approved: achieved, actual: achieved,
        reason: proof?.reason || reason });
    };
    if (validDemand(day.demand)) {
      add("WORKING", "minWork", "The tested roster cannot meet the working-staff minimum without further staffing changes.");
      add("OFF", "maxOff", "The tested roster needs these OFF slots to retain legal staff patterns.");
    }
    for (const shift of day.shifts.filter(s => s.enabled && validCoverage(s))) {
      add(shift.id, "min", "No safe staffing change was found for this shift under the current eligibility, rest and OFF rules.");
      add(shift.id, "max", "The tested roster exceeds this shift cap while retaining its legal assignments.");
    }
  }
  return proposals;
}

export function applyRequirementSelection(context, selected, today, confirmed, at = new Date().toISOString()) {
  const eligible = new Map(requirementOptions(context, today, confirmed).map(p => [p.id, p]));
  if (selected.some(id => !eligible.has(id)) || new Set(selected).size !== selected.length) return null;
  const operationalExceptions = { ...context.draft.operationalExceptions };
  for (const id of selected) {
    const { group, date, shift, field, original, approved, actual, reason } = eligible.get(id);
    operationalExceptions[id] = { group, date, shift, field, original, approved, actual, reason, at };
  }
  const result = { ...context, draft: { ...context.draft, operationalExceptions } };
  return { context: result, issues: validate(result) };
}

export function operationalAudit(context) {
  const effective = coverageReport(context, context.draft.cells).daily;
  const original = coverageReport(withoutExceptions(context), context.draft.cells).daily;
  const byDay = new Map(effective.map(day => [dayKey(day), day]));
  const summary = rows => rows.reduce(({ met, needed }, d) => ({
    met: met + Math.min(d.working, d.demand.minWork) + d.shifts.reduce((n, s) => n + Math.min(s.count, s.min), 0),
    needed: needed + d.demand.minWork + d.shifts.reduce((n, s) => n + s.min, 0)
  }), { met: 0, needed: 0 });
  const originalDays = new Map(original.map(day => [dayKey(day), day]));
  const reasons = Object.values(context.draft.operationalExceptions || {}).flatMap(item => {
    const day = byDay.get(dayKey(item)), nominal = originalDays.get(dayKey(item));
    return day ? [{ ...item, actualNow: actual(day, item.shift), active: requirement(nominal, item.shift, item.field) === item.original &&
      requirement(day, item.shift, item.field) === item.approved }] : [];
  });
  return { original: summary(original), effective: summary(effective), reasons };
}

export function disabledAssignments(context) {
  return context.people.flatMap(person => context.dates.flatMap(date => {
    const cell = key(person.id, date), code = context.draft.cells[cell];
    return context.catalog.some(s => s.id === code && s.kind === "work") &&
      !coverageRule(context, coverageGroup(context, person, date), date, code).enabled ?
      [{ type: "invalid", cell, label: `${person.name} on ${date}: ${code} is disabled for the assigned group` }] : [];
  }));
}
