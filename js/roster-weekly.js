import { dateAt, dayIndex, heldBlank, isLocked, key, operationalLimit, optionalLimit, weekday, weekdays } from "./roster-model.js";

export const pairedPolicy = context => context.draft.rules.offPolicy === "paired";
// Keep the saved preference indices. Index 0 was the old Sun/Mon pair.
export const pairNames = weekdays.map((day, i) => i ? day + " / " + weekdays[(i + 1) % 7] : "");
export const allPairs = 126;
export const weekOffset = date => (weekday(date) + 6) % 7;
export const weekOf = date => Math.floor((dayIndex(date) + 3) / 7);
export const monday = week => dateAt(week * 7 - 3);
export function calendarWeeks(dates) {
  const weeks = new Map();
  for (const date of dates) {
    const week = weekOf(date);
    if (!weeks.has(week)) weeks.set(week, []);
    weeks.get(week).push(date);
  }
  return weeks;
}
export function phasesFor(date, off) {
  const day = weekOffset(date);
  const mask = ((1 << (day + 1)) | (1 << day)) & allPairs;
  return off ? mask : allPairs ^ mask;
}
export const endingPhase = date => (1 << (weekOffset(date) + 2)) & allPairs;
export const phaseIndices = mask => pairNames.map((_, i) => i).filter(i => i && mask & (1 << i));

export function boundary(context, id) {
  const start = dayIndex(context.dates[0]), end = dayIndex(context.dates.at(-1));
  const read = (index, source, catalog) => {
    const date = dateAt(index);
    const code = source?.[key(id, date)] || context.leave[key(id, date)];
    return { date, shift: catalog?.find(item => item.id === code) };
  };
  return {
    previous: Array.from({ length: 7 }, (_, i) => read(start - 7 + i, context.previous, context.previousCatalog)),
    next: Array.from({ length: 7 }, (_, i) => read(end + 1 + i, context.next || {}, context.nextCatalog || context.catalog))
  };
}

export function weekMasks(context, person, edges, keepAssigned = false, cells = context.draft.cells) {
  const masks = new Map();
  const fit = (date, off) => {
    const week = weekOf(date);
    masks.set(week, (masks.get(week) ?? allPairs) & phasesFor(date, off));
  };
  const first = weekOf(context.dates[0]), last = weekOf(context.dates.at(-1));
  for (const { date, shift } of [...edges.previous, ...edges.next]) {
    const week = weekOf(date);
    if (shift && week >= first && week <= last) fit(date, shift.kind === "off");
  }
  for (const date of context.dates) {
    const cell = key(person.id, date), saved = cells[cell];
    if (context.leave[cell] || heldBlank(context, cell)) fit(date, false);
    else if ((keepAssigned || context.draft.sources?.[cell] === "manual" || isLocked(context, person.id, date)) && context.catalog.some(s => s.id === saved)) {
      fit(date, saved === "OFF");
    }
  }
  return masks;
}

export function offRange(dates, mask = allPairs) {
  const counts = phaseIndices(mask).map(i => dates.filter(date => phasesFor(date, true) & (1 << i)).length);
  return counts.length ? [Math.min(...counts), Math.max(...counts)] : null;
}

export const workloads = ["Very Busy", "Busy", "Normal", "Quiet"];
export const defaultDemand = { workload: "Normal", maxOff: null, preferredOff: null, minWork: 0 };
export const demandKey = (group, period) => group + "|" + period;
export function demandRule(context, group, date) {
  const stored = context.draft.demand || {};
  const rule = { ...defaultDemand, ...(stored[demandKey(group, date)] ?? stored[demandKey(group, weekdays[weekday(date)])]) };
  const normalized = { ...rule, maxOff: optionalLimit(rule.maxOff), preferredOff: optionalLimit(rule.preferredOff) };
  if (!validDemand(normalized)) return normalized;
  return { ...normalized, minWork: operationalLimit(context, group, date, "WORKING", "minWork", normalized.minWork),
    maxOff: operationalLimit(context, group, date, "OFF", "maxOff", normalized.maxOff) };
}
export function validDemand({ workload, maxOff, preferredOff, minWork }) {
  const count = n => Number.isInteger(n) && n >= 0;
  return workloads.includes(workload) && count(minWork) && (maxOff === null || count(maxOff)) &&
    (preferredOff === null || count(preferredOff) && (maxOff === null || preferredOff <= maxOff));
}
export function offCapacity(rule, available, shiftMinimum) {
  return Math.min(rule.maxOff ?? available, Math.max(0, available - Math.max(rule.minWork, shiftMinimum)));
}
export function desiredOff(rule, available) {
  if (rule.preferredOff !== null) return rule.preferredOff;
  return Math.round(available * [0.12, 0.21, 2 / 7, 0.43][workloads.indexOf(rule.workload)]);
}
export function alignment(rule, available, off) {
  const weight = [3, 2, 1, 1][workloads.indexOf(rule.workload)] ?? 1;
  const delta = off - desiredOff(rule, available);
  return (delta > 0 ? weight : 1) * delta ** 2;
}
