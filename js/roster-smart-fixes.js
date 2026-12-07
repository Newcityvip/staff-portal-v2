import { importedLeave, isLocked, key, protectedNonWork } from './roster-model.js';
import { coverageReport, coverageRule } from './roster-policy.js';
import { allPairs, boundary, calendarWeeks, demandRule, offCapacity, pairedPolicy, phaseIndices, phasesFor, weekMasks } from './roster-weekly.js';
import { candidateMetrics, generateCandidates, validate } from './roster-generator.js';

const operational = issue => ['coverage', 'demand'].includes(issue.type);
const signature = issue => JSON.stringify([issue.type, issue.cell, issue.coverage, issue.label]);
const rank = plan => [plan.metrics.staffBlockers, plan.metrics.blockers,
  plan.metrics.shortfall + plan.metrics.excess, plan.exceptions.length,
  plan.metrics.shortfall, plan.changes.length, plan.warnings.length];
const compare = (a, b) => rank(a).map((v, i) => v - rank(b)[i]).find(Boolean) || 0;
function groupGaps({ shortages, overflow }) {
  const totals = new Map();
  for (const row of shortages) totals.set(row.group, (totals.get(row.group) || 0) + row.required - row.actual);
  for (const row of overflow) totals.set(row.group, (totals.get(row.group) || 0) + row.actual - row.maximum);
  return totals;
}

export function adjustmentPlan(context, cells, { demand = context.draft.demand, exceptions = [], today = '' } = {}) {
  const people = context.people.map(p => p.id);
  const groups = [...new Set([...context.groups.map(g => g.id), ...context.people.map(p => p.group)])];
  const changes = [];
  let protectedCount = 0;
  const work = new Set(context.catalog.filter(s => s.kind === 'work').map(s => s.id));
  const off = context.catalog.find(s => s.kind === 'off')?.id;
  for (const person of context.people) for (const date of context.dates) {
    const k = key(person.id, date), old = context.draft.cells[k], code = cells[k];
    const protectedCell = date < today || isLocked(context, person.id, date) || protectedNonWork(context, k);
    if (old && (protectedCell || old === code && context.draft.sources?.[k] === 'manual')) protectedCount++;
    if (old === code) continue;
    if (protectedCell || importedLeave(context, k) || work.has(code) && !coverageRule(context, person.group, date, code).enabled) return null;
    changes.push({ key: k, staff: person.name, date, old, code, manual: context.draft.sources?.[k] === 'manual', off: old === off || code === off });
  }
  const sources = { ...context.draft.sources };
  for (const change of changes.filter(c => c.manual)) delete sources[change.key];
  const proposed = { ...context, draft: { ...context.draft, demand, sources } };
  const checked = validate(proposed, cells);
  const metrics = candidateMetrics(proposed, cells, people, groups, checked);
  const { report, people: staffMetrics, ...summary } = metrics;
  return { ...checked, cells, demand, exceptions, changes, protectedCount, metrics: summary };
}

function searchContext(context, today, mayMoveManual) {
  const locks = { ...context.draft.locks }, sources = { ...context.draft.sources };
  for (const { id } of context.people) for (const date of context.dates) {
    const k = key(id, date);
    if (date < today && context.draft.cells[k] || protectedNonWork(context, k) ||
        context.draft.rules.approvedOpeningOff?.[id] === context.dates[0] && context.dates.indexOf(date) < 3 && context.draft.cells[k]) locks[k] = true;
    if (mayMoveManual && !locks[k] && sources[k] === 'manual') delete sources[k];
  }
  return { ...context, draft: { ...context.draft, locks, sources } };
}

// Exhaust a small weekly OFF-pair capacity problem. Running out of search
// budget is unknown; only an exhausted proof can justify proposing cap relief.
export function provenOffCapConflicts(context) {
  if (Object.keys(context.draft.relief || {}).length) return [];
  const daily = coverageReport(context, context.draft.cells).daily;
  const out = [];
  for (const group of context.groups) {
    const people = context.people.filter(p => p.group === group.id);
    if (!people.length) continue;
    const masks = people.map(p => weekMasks(context, p, boundary(context, p.id)));
    for (const [week, dates] of calendarWeeks(context.dates)) {
      const settings = dates.map(date => daily.find(d => d.group === group.id && d.date === date));
      if (settings.some(d => !d) || settings.every(d => d.demand.maxOff === null)) continue;
      const choices = masks.map(m => phaseIndices(m.get(week) ?? allPairs).map(i =>
        dates.flatMap((date, n) => phasesFor(date, true) & (1 << i) ? [n] : []))).sort((a, b) => a.length - b.length);
      if (choices.some(c => !c.length)) continue;
      const caps = settings.map(d => offCapacity({ ...d.demand, maxOff: null },
        people.filter(p => !protectedNonWork(context, key(p.id, d.date))).length, d.shifts.reduce((n, s) => n + s.min, 0)));
      const capped = caps.map((max, i) => Math.min(max, settings[i].demand.maxOff ?? max));
      if (caps.every((v, i) => v === capped[i])) continue;
      const fits = limits => {
        const seen = new Set();
        let steps = 0;
        const walk = (n, left) => {
          if (n === choices.length) return true;
          if (++steps > 6000) return null;
          const state = n + '|' + left.join(',');
          if (seen.has(state)) return false;
          for (const choice of choices[n]) {
            if (choice.some(i => left[i] < 1)) continue;
            const next = left.slice();
            for (const i of choice) next[i]--;
            const result = walk(n + 1, next);
            if (result !== false) return result;
          }
          seen.add(state);
          return false;
        };
        return walk(0, limits);
      };
      if (fits(capped) === false && fits(caps) === true) out.push({ group: group.id, date: dates[0], end: dates.at(-1),
        code: 'proven-off-caps', certainty: 'Confirmed', reason: 'No combination of legal weekly OFF pairs fits the daily OFF caps',
        current: settings.map(d => `${d.date}: ${d.demand.maxOff ?? 'unlimited'}`).join(', '),
        action: 'Allow more OFF slots on specific dates or change staffing availability. The working minimums stay in force.' });
    }
  }
  return out;
}

function offCapTrial(context, cells, today, proven) {
  const demand = { ...context.draft.demand }, exceptions = [];
  for (const day of coverageReport(context, cells).daily) {
    if (day.date < today || day.demand.maxOff === null || day.off <= day.demand.maxOff || day.shortfall ||
        day.shifts.some(s => s.max !== null && day.counts[s.id] > s.max)) continue;
    const proof = proven.find(i => i.group === day.group && day.date >= i.date && day.date <= (i.end || i.date) &&
      ['proven-off-caps', 'off-cap'].includes(i.code));
    const fixed = context.people.filter(p => p.group === day.group &&
      (isLocked(context, p.id, day.date) || context.draft.sources?.[key(p.id, day.date)] === 'manual') &&
      context.draft.cells[key(p.id, day.date)] === 'OFF').length;
    if (!proof && fixed <= day.demand.maxOff) continue;
    demand[day.group + '|' + day.date] = { ...day.demand, maxOff: day.off };
    exceptions.push({ group: day.name, date: day.date, old: day.demand.maxOff, code: day.off,
      reason: proof?.reason || `${fixed} retained OFF assignments exceed this date's cap.` });
  }
  return { demand, exceptions };
}

export function optimizeAdjustments(context, { today = '', strategy = context.team === 'Affiliate' ? 'pm' : 'balanced' } = {}, progress) {
  const before = adjustmentPlan(context, context.draft.cells, { today });
  if (!before.errors.length || !pairedPolicy(context)) return { before, plan: null, manualPlan: null, confirmed: [] };
  const existing = new Set(before.errors.filter(e => !operational(e)).map(signature));
  const baselineGaps = groupGaps(before.metrics);
  const safe = plan => plan && !plan.errors.some(e => !operational(e) && !existing.has(signature(e))) &&
    plan.errors.length < before.errors.length && [...groupGaps(plan.metrics)].every(([group, total]) => total <= (baselineGaps.get(group) || 0));
  const search = mayMoveManual => {
    const planning = searchContext(context, today, mayMoveManual);
    const options = { strategy: strategy === 'previous' ? 'balanced' : strategy, keepAssigned: false, reviewOnly: true, retry: true };
    const solved = generateCandidates(planning, options, progress);
    const confirmed = (solved.issues || []).filter(i => i.certainty === 'Confirmed' &&
      !(i.code === 'week-off-pair' && context.draft.rules.approvedOpeningOff?.[i.cell.split('|')[0]] &&
        !before.errors.some(e => e.type === 'boundary' && e.cell === i.cell)));
    const variants = [context.draft.cells, ...(solved.candidates || []).map(item => item.cells)];
    if (!solved.candidates?.some(item => !item.errors.length)) {
      // Recombine independent brand-group plans; check the result globally, including cross-group relief.
      const groupIds = [...new Set(context.people.map(p => p.group))];
      let combined = context.draft.cells;
      for (const group of groupIds) {
        const members = new Set(context.people.filter(p => p.group === group).map(p => p.id));
        const mixes = variants.map(cells => ({ ...combined, ...Object.fromEntries(Object.entries(cells).filter(([k]) => members.has(k.split('|')[0]))) }));
        const best = mixes.map(cells => adjustmentPlan(context, cells, { today })).filter(Boolean).sort(compare)[0];
        if (best) combined = best.cells;
      }
      variants.push(combined);
    }
    const unchanged = variants.map(cells => adjustmentPlan(context, cells, { today })).filter(safe).sort(compare);
    const eligible = plan => mayMoveManual ? plan.changes.some(c => c.manual) : !plan.changes.some(c => c.manual);
    let best = unchanged.find(eligible);
    if (!best || best.errors.length) {
      const proof = provenOffCapConflicts(planning);
      confirmed.push(...proof);
      if (proof.length) {
        const demand = { ...planning.draft.demand };
        for (const { group, date, end } of proof) for (const d of context.dates.filter(d => d >= date && d <= end && d >= today)) {
          const entry = demandRule(context, group, d);
          if (entry?.maxOff != null) demand[group + '|' + d] = { ...entry, maxOff: null };
        }
        const trial = generateCandidates({ ...planning, draft: { ...planning.draft, demand } }, options, progress);
        variants.push(...(trial.candidates || []).map(c => c.cells));
      }
      const caps = variants.map(cells => adjustmentPlan(context, cells, { today, ...offCapTrial(context, cells, today, confirmed) }))
        .filter(safe).filter(eligible).filter(plan => plan.exceptions.length).sort(compare)[0];
      if (caps && (!best || compare(caps, best) < 0)) best = caps;
    }
    return { best, confirmed };
  };
  const { best: plan, confirmed } = search(false);
  let manualPlan;
  if ((!plan || plan.errors.length) && Object.values(context.draft.sources || {}).includes('manual')) {
    manualPlan = search(true).best;
    if (manualPlan && plan && compare(manualPlan, plan) >= 0) manualPlan = undefined;
  }
  return { before, plan, manualPlan, confirmed };
}
