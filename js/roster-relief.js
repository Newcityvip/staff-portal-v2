import { isManualLock, key } from "./roster-model.js";
import { coverageGroup, coverageReport, validCoverage, validRelief } from "./roster-policy.js";
import { validDemand } from "./roster-weekly.js";
import { validate } from "./roster-generator.js";

const shortage = (count, min) => Math.max(0, min - count);
const excess = (count, max) => Math.max(0, count - (max ?? Infinity));
const dayKey = row => row.date + "|" + row.group;
const gaps = row => shortage(row.working, row.demand.minWork) +
  row.shifts.reduce((sum, shift) => sum + shortage(shift.count, shift.min), 0);

// Compare each rule separately; an improvement elsewhere cannot offset donor damage.
export function reliefImpact(before, after, protectedGroups = new Set()) {
  const rows = new Map(after.daily.map(row => [dayKey(row), row]));
  const changed = [], violations = [];
  for (const old of before.daily) {
    const next = rows.get(dayKey(old)), keep = protectedGroups.has(old.group);
    if (!next) continue;
    const metrics = [{ shift: "Working staff", count: old.working, next: next.working, min: old.demand.minWork, max: null },
      ...old.shifts.map((s, i) => ({ ...s, shift: s.id, next: next.shifts[i].count }))];
    for (const r of metrics) if (r.count !== r.next) {
      const detail = { group: old.group, date: old.date, shift: r.shift, before: r.count, after: r.next, minimum: r.min, maximum: r.max };
      changed.push(detail);
      if (r.next < (keep ? r.count : Math.min(r.count, r.min)) || excess(r.next, r.max) > excess(r.count, r.max)) violations.push(detail);
    }
  }
  return { changed, violations };
}

export function reliefTrial(context, moves, cells = context.draft.cells, protectedGroups = new Set()) {
  const people = new Map(context.people.map(p => [p.id, p]));
  const relief = { ...context.draft.relief }, seen = new Set(), incoming = new Set();
  for (const { person: id, date, to } of moves) {
    const k = key(id, date), person = people.get(id);
    if (!person || person.team !== context.team || !context.dates.includes(date) ||
        seen.has(k) || isManualLock(context, id, date)) return { error: "Relief requires distinct, unlocked staff dates in this team." };
    seen.add(k);
    if (!to) {
      if (!relief[k]) return { error: "There is no relief assignment to remove on this date." };
      delete relief[k];
      continue;
    }
    const entry = { from: person.group, to, shift: cells[k] };
    if (!validRelief(context, person, date, entry, cells[k])) {
      return { error: "Relief requires an eligible working shift in a different group in this team. OFF and protected leave cannot be moved." };
    }
    relief[k] = entry;
    incoming.add(id);
  }
  const scheduleErrors = incoming.size ? validate(context, cells, { people: incoming, groups: [] }).errors : [];
  if (scheduleErrors.some(issue => issue.type !== "missing")) {
    return { error: "Resolve the affected staff members' scheduling conflicts before assigning relief." };
  }
  const trial = { ...context, draft: { ...context.draft, relief } };
  const before = coverageReport(context, cells), after = coverageReport(trial, cells);
  return { context: trial, before, after, ...reliefImpact(before, after, protectedGroups) };
}

// Every worker supplies one unit to one group/shift. Group and shift arcs reward
// mandatory coverage and cap assignments; reverse arcs permit coordinated swaps.
function allocationForDate(context, date, cells, rows, protectedGroups) {
  const workers = context.people.filter(p => context.catalog.some(s => s.kind === "work" && s.id === cells[key(p.id, date)]));
  const graph = [], node = () => graph.push([]) - 1;
  const arc = (a, b, cap, cost) => {
    const edge = { to: b, cap, cost, reverse: graph[b].length };
    graph[b].push({ to: a, cap: 0, cost: -cost, reverse: graph[a].length });
    graph[a].push(edge);
    return edge;
  };
  const source = node(), sink = node(), slots = new Map();
  const bonus = workers.length + 1, preserve = bonus * (2 * bonus + 1);
  const capacity = (a, b, count, min, max, keep) => {
    const limit = Math.min(workers.length, Math.max(count, max ?? workers.length));
    const floor = keep ? count : Math.min(count, min);
    const required = Math.max(floor, Math.min(min, limit));
    arc(a, b, floor, -preserve);
    arc(a, b, required - floor, -bonus);
    arc(a, b, limit - required, 0);
  };
  for (const row of rows) {
    const group = node(), keep = protectedGroups.has(row.group);
    capacity(group, sink, row.working, row.demand.minWork, null, keep);
    for (const s of row.shifts) {
      const slot = node();
      slots.set(row.group + "|" + s.id, slot);
      capacity(slot, group, s.count, s.min, s.max, keep);
    }
  }
  const choices = workers.map(person => {
    const k = key(person.id, date), shift = cells[k], current = coverageGroup(context, person, date, cells), a = node();
    arc(source, a, 1, 0);
    return rows.flatMap(row => {
      const group = row.group, move = group !== current;
      if (move && (protectedGroups.has(current) || protectedGroups.has(group) || context.draft.relief?.[k] ||
          isManualLock(context, person.id, date) || !validRelief(context, person, date, { from: person.group, to: group, shift }, shift))) return [];
      return [{ edge: arc(a, slots.get(group + "|" + shift), 1, move ? 1 : 0),
        move: move ? { person: person.id, date, to: group } : null }];
    });
  });
  for (let flow = 0; flow < workers.length; flow++) {
    const dist = Array(graph.length).fill(Infinity), prev = [], queue = [source], queued = new Set(queue);
    dist[source] = 0;
    for (let i = 0; i < queue.length; i++) {
      const a = queue[i];
      queued.delete(a);
      graph[a].forEach((edge, index) => {
        if (!edge.cap || dist[edge.to] <= dist[a] + edge.cost) return;
        dist[edge.to] = dist[a] + edge.cost;
        prev[edge.to] = [a, index];
        if (!queued.has(edge.to)) { queue.push(edge.to); queued.add(edge.to); }
      });
    }
    if (!prev[sink]) return [];
    for (let b = sink; b !== source;) {
      const [a, index] = prev[b], edge = graph[a][index];
      edge.cap--;
      graph[b][edge.reverse].cap++;
      b = a;
    }
  }
  return choices.flatMap(edges => edges.filter(({ edge, move }) => move && !edge.cap).map(({ move }) => move));
}

export function recommendRelief(context, cells, { protectedGroups = [] } = {}) {
  const before = coverageReport(context, cells), keep = new Set(protectedGroups);
  const moves = context.dates.flatMap(date => {
    const rows = before.daily.filter(row => row.date === date);
    if (!rows.some(row => gaps(row)) || !rows.every(row => validDemand(row.demand) && row.shifts.every(validCoverage))) return [];
    return allocationForDate(context, date, cells, rows, keep);
  });
  if (!moves.length) return null;
  const trial = reliefTrial(context, moves, cells, keep);
  if (trial.error || trial.violations.length ||
      trial.after.daily.reduce((sum, row) => sum + gaps(row), 0) >= before.daily.reduce((sum, row) => sum + gaps(row), 0)) return null;
  return { ...trial, moves };
}
