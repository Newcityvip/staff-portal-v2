import { dateAt, dayIndex, heldBlank, key, operationalLimit, optionalLimit, protectedNonWork, totals, weekday, weekdays } from "./roster-model.js";
import { alignment, allPairs, boundary, calendarWeeks, demandRule, monday, offCapacity, phasesFor } from "./roster-weekly.js";

export const priorities = ["Low", "Normal", "High", "Highest"];
export const defaultCoverage = { min: 0, target: 0, max: null, priority: 1, enabled: true };
export const coverageKey = (group, period, shift) => [group, period, shift].join("|");
export function asCoverage(value) {
  return typeof value === "number" ? { ...defaultCoverage, min: value, target: value } :
    { ...defaultCoverage, ...value, max: optionalLimit(value?.max) };
}
export function validCoverage({ min, target, max, priority, enabled }) {
  return Number.isInteger(min) && min >= 0 && Number.isInteger(target) && target >= min &&
    (max === null || Number.isInteger(max) && max >= target) && Number.isInteger(priority) && priority >= 0 && priority < priorities.length &&
    typeof enabled === "boolean" && (enabled || min === 0 && target === 0);
}
export function coverageRule(context, group, date, shift) {
  const rules = context.draft.coverage;
  const rule = asCoverage(rules[coverageKey(group, date, shift)] ??
    rules[coverageKey(group, weekdays[weekday(date)], shift)] ?? rules[coverageKey(group, "*", shift)]);
  if (!rule.enabled || !validCoverage(rule)) return rule;
  return { ...rule, min: operationalLimit(context, group, date, shift, "min", rule.min),
    max: operationalLimit(context, group, date, shift, "max", rule.max) };
}

export function staffRules(context, id) {
  const defaults = context.draft.rules, p = context.draft.preferences[id] || {};
  return { ...p, weeklyOff: p.weeklyOff ?? defaults.weeklyOff, maxRun: p.maxRun ?? defaults.maxRun,
    rest: p.rest ?? defaults.rest, consecutiveOff: p.consecutiveOff || 0, fair: defaults.fair };
}
export const eligible = (pref, shift) => shift.kind !== "work" ||
  (!pref.fixed || pref.fixed === shift.id) && (!pref.allowed?.length || pref.allowed.includes(shift.id));
export function validRelief(context, person, date, entry, code) {
  const shift = context.catalog.find(s => s.id === code);
  const k = person && key(person.id, date);
  return Boolean(entry && person?.team === context.team && !context.conflicts?.includes(person.id) &&
    person.group === entry.from && entry.from !== entry.to && entry.shift === code && context.dates.includes(date) &&
    context.groups.some(g => g.id === entry.from && g.team === context.team) &&
    context.groups.some(g => g.id === entry.to && g.team === context.team) && shift?.kind === "work" &&
    !context.draft.leaveOverrides?.[k] && !protectedNonWork(context, k) && eligible(staffRules(context, person.id), shift) &&
    coverageRule(context, entry.from, date, code).enabled && coverageRule(context, entry.to, date, code).enabled);
}
export function coverageGroup(context, person, date, cells = context.draft.cells) {
  const k = key(person.id, date), entry = context.draft.relief?.[k];
  return entry && validRelief(context, person, date, entry, cells[k]) ? entry.to : person.group;
}
export function coverageReport(context, cells) {
  const shifts = context.catalog.filter(s => s.kind === "work");
  const groups = [...context.groups, { id: "unassigned", name: "Unassigned" }];
  const byDate = new Map(context.dates.map(date => {
    const bucket = new Map(groups.map(g => [g.id, { counts: Object.create(null), available: 0 }]));
    for (const person of context.people) {
      const k = key(person.id, date), code = cells[k];
      const group = bucket.get(coverageGroup(context, person, date, cells));
      if (!group) continue;
      if (code) group.counts[code] = (group.counts[code] || 0) + 1;
      if (!context.leave[k] && !heldBlank(context, k) && !context.catalog.some(s => s.kind === "leave" && s.id === code)) group.available++;
    }
    return [date, bucket];
  }));
  const daily = groups.flatMap(group => {
    return context.dates.map(date => {
      const demand = demandRule(context, group.id, date);
      const { counts, available } = byDate.get(date).get(group.id);
      const shiftCounts = shifts.map(shift => ({ id: shift.id, count: counts[shift.id] || 0,
        ...coverageRule(context, group.id, date, shift.id) }));
      const working = shiftCounts.reduce((sum, shift) => sum + shift.count, 0);
      const off = counts.OFF || 0;
      const min = shiftCounts.reduce((sum, shift) => sum + shift.min, 0);
      return { group: group.id, name: group.name, date, demand, available, working, off, counts, shifts: shiftCounts,
        cap: offCapacity(demand, available, min),
        shortfall: Math.max(demand.minWork - working, shiftCounts.reduce((sum, s) => sum + Math.max(0, s.min - s.count), 0)),
        alignment: alignment(demand, available, off) };
    });
  });
  const distribution = Object.fromEntries(context.catalog.map(s => [s.id, 0]));
  const calendar = calendarWeeks(context.dates);
  let assigned = 0, preferenceHits = 0, preferenceTotal = 0;
  const staff = context.people.map(person => {
    const rules = staffRules(context, person.id);
    const values = context.dates.map(date => cells[key(person.id, date)]);
    const kind = new Map(context.catalog.map(s => [s.id, s.kind]));
    let preferred = 0, opportunities = 0;
    let transitions = 0, cycleTransitions = 0, cycleShift = "", offRun = 0;
    let last = "", maxStreak = 0, run = 0, compliant = 0, weeks = 0, excess = 0, weekendOff = 0;
    let provisional = 0, provisionalWeeks = 0;
    const mix = {};
    values.forEach((value, i) => {
      const date = context.dates[i], type = kind.get(value);
      if (type === "work") {
        if (last && last !== value) transitions++;
        if (cycleShift && cycleShift !== value) cycleTransitions++;
        cycleShift = value;
        last = value;
        maxStreak = Math.max(maxStreak, ++run);
      } else run = 0;
      offRun = type === "off" ? offRun + 1 : 0;
      if (offRun >= 2) cycleShift = "";
      if (type === "off" && [0, 6].includes(weekday(date))) weekendOff++;
      if (type) mix[value] = (mix[value] || 0) + 1;
      if (Object.hasOwn(distribution, value)) {
        distribution[value]++;
        assigned++;
      }
      if (rules.preferred && shifts.some(s => s.id === value)) {
        opportunities++;
        if (rules.preferred === value) preferred++;
      }
      if (rules.offDays?.includes(weekdays[weekday(context.dates[i])])) {
        opportunities++;
        if (context.catalog.some(s => s.id === value && s.kind === "off")) preferred++;
      }
    });
    const edges = boundary(context, person.id);
    const adjacent = new Map([...edges.previous, ...edges.next].filter(row => row.shift).map(row => [row.date, row.shift.kind]));
    for (const [week, dates] of calendar) {
      const first = dayIndex(monday(week)), inMonth = new Set(dates);
      let mask = allPairs, off = 0, unknownAdjacent = false, missing = false;
      for (let i = 0; i < 7; i++) {
        const date = dateAt(first + i), inside = inMonth.has(date);
        const type = inside ? kind.get(cells[key(person.id, date)]) : adjacent.get(date);
        if (type) mask &= phasesFor(date, type === "off");
        else if (inside) missing = true;
        else unknownAdjacent = true;
        if (type === "off") off++;
      }
      excess += Math.max(0, off - 2);
      if (unknownAdjacent) {
        provisionalWeeks++;
        if (!missing && mask) provisional++;
      } else {
        weeks++;
        if (!missing && mask) compliant++;
        if (rules.offPair > 0 && !missing && mask) {
          opportunities++;
          if (mask & (1 << rules.offPair)) preferred++;
        }
      }
    }
    preferenceHits += preferred;
    preferenceTotal += opportunities;
    return { id: person.id, name: person.name, group: person.group, ...totals(context.catalog, values), preferred, opportunities,
      mix, transitions, cycleTransitions, maxStreak, compliant, weeks, provisional, provisionalWeeks, excess, weekendOff };
  });
  const working = shifts.reduce((sum, shift) => sum + distribution[shift.id], 0);
  return { daily, distribution, staff, assigned, working, missing: context.people.length * context.dates.length - assigned,
    dates: context.dates.filter(date => context.people.some(p => cells[key(p.id, date)])).length,
    pm: distribution.PM || 0, pmPercent: working ? (distribution.PM || 0) / working * 100 : 0,
    preferenceHits, preferenceTotal, offCompliant: staff.reduce((sum, p) => sum + p.compliant, 0),
    offWeeks: staff.reduce((sum, p) => sum + p.weeks, 0), excessOff: staff.reduce((sum, p) => sum + p.excess, 0),
    offProvisional: staff.reduce((sum, p) => sum + p.provisional, 0),
    offProvisionalWeeks: staff.reduce((sum, p) => sum + p.provisionalWeeks, 0),
    transitions: staff.reduce((sum, p) => sum + p.transitions, 0),
    cycleTransitions: staff.reduce((sum, p) => sum + p.cycleTransitions, 0),
    alignment: daily.reduce((sum, d) => sum + d.alignment, 0),
    fairness: staff.length ? Math.max(...staff.map(p => p.work)) - Math.min(...staff.map(p => p.work)) : 0 };
}
