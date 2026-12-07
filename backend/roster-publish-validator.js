import { contextFor, draftFor, key } from "../js/roster-model.js";
import { prepareRosterSource, publicationConfiguration, sourceDraft } from "../js/roster-source.js";
import { validate } from "../js/roster-generator.js";
import { coverageRule } from "../js/roster-policy.js";
import { demandRule } from "../js/roster-weekly.js";

export function prepare(payload, team, month, approval, configuration, records) {
  const source = prepareRosterSource({ ...payload, ok: true, principal: "server", teams: [team] }, team, month);
  if (!source.usable) throw Error("The published schedule has ambiguous or conflicting rows.");
  if (!approval || !configuration || !Array.isArray(approval.memberships) || !Array.isArray(approval.groups) ||
    !approval.rules || !approval.coverage || !approval.demand || !approval.preferences || !Array.isArray(approval.transitions)) {
    throw Error("No approved publishing rules for this team and month.");
  }
  const ids = approval.memberships.map(p => p.id), selected = new Set(ids);
  const model = sourceDraft(source, ids);
  if (!ids.length || selected.size !== ids.length || model.people.length !== ids.length ||
    approval.memberships.some(p => p.group !== "unassigned" && !approval.groups.some(g => g.id === p.group))) {
    throw Error("The approved staff scope no longer matches the directory.");
  }
  model.groups = approval.groups.map(g => ({ ...g, team }));
  model.memberships = approval.memberships.map(p => ({ ...p, from: month }));
  model.transitions[team] = approval.transitions;
  const draft = draftFor(model, team, month);
  for (const field of ["rules", "coverage", "demand", "preferences"]) draft[field] = approval[field];
  const ctx = contextFor(model, team, month);
  if (canonical(publicationConfiguration(ctx)) !== canonical(configuration)) throw Error("Review the server-approved roster configuration.");
  if (ctx.draft.rules.offPolicy !== "paired") throw Error("Publishing requires the mandatory calendar-week OFF policy.");
  const opening = Object.entries(ctx.draft.rules.approvedOpeningOff || {});
  const eligible = source.staff.filter(person => person.name.trim().toLowerCase() === "sabbir hossain");
  if (opening.length && (team !== "Affiliate" || month !== "2027-01" || opening.length !== 1 || eligible.length !== 1 ||
    opening[0][0] !== eligible[0].id || opening[0][1] !== "2027-01-01" || !selected.has(eligible[0].id))) {
    throw Error("The opening-week exception is outside the approved staff and calendar week.");
  }
  if (!Array.isArray(records) || !records.length || records.length > 4000) throw Error("Invalid roster size.");
  const dates = new Set(ctx.dates), shifts = new Map(ctx.catalog.map(shift => [shift.id, shift]));
  const before = new Map(source.rows.map(row => [key(row.id, row.date), row]));
  const cells = { ...ctx.draft.cells }, seen = new Set(), changed = [];
  const counts = { new: 0, updated: 0, unchanged: 0, conflicting: 0 };
  for (const row of records) {
    if (!row || Object.keys(row).sort().join(",") !== "date,shift,staffId" || !selected.has(row.staffId) ||
      !dates.has(row.date) || !shifts.has(row.shift)) throw Error("Invalid staff, date or shift for the approved scope.");
    const k = key(row.staffId, row.date), previous = before.get(k), shift = shifts.get(row.shift);
    if (seen.has(k)) throw Error("Duplicate staff/date assignment.");
    seen.add(k);
    if (previous && ["AL", "SL", "UL"].includes(previous.code) && previous.code !== row.shift) throw Error("Published leave cannot be replaced.");
    const group = ctx.people.find(person => person.id === row.staffId).group;
    if (shift.kind === "work" && previous?.code !== row.shift && !coverageRule(ctx, group, row.date, row.shift).enabled) {
      throw Error("Disabled working shifts cannot be newly published.");
    }
    cells[k] = row.shift;
    if (previous?.code === row.shift) { counts.unchanged++; continue; }
    counts[previous ? "updated" : "new"]++;
    changed.push({ id: row.staffId, date: row.date, before: previous ? [previous.code, previous.start, previous.end, previous.status] : null,
      shift: shift.id, start: shift.start,
      end: shift.end, status: shift.kind === "work" ? "WORKING" : shift.id });
  }
  if (seen.size !== ids.length * ctx.dates.length) throw Error("Provide every staff/date assignment in the reviewed scope.");
  if (opening.length) {
    const [id] = opening[0];
    if (!["OFF", "PM1", "PM", "PM"].every((code, i) => ctx.previous[key(id, "2026-12-" + (28 + i))] === code) ||
        !["PM", "PM", "OFF"].every((code, i) => cells[key(id, "2027-01-0" + (1 + i))] === code)) {
      throw Error("The approved opening-week assignments or history changed.");
    }
  }
  const demand = { ...ctx.draft.demand };
  const inherited = { ...ctx, draft: { ...ctx.draft, demand } };
  const offCaps = [];
  for (const [scope, rule] of Object.entries(ctx.draft.demand)) {
    const [group, date, extra] = scope.split("|");
    if (extra || !dates.has(date) || !Object.hasOwn(rule, "maxOff")) continue;
    delete demand[scope];
    const before = demandRule(inherited, group, date).maxOff, after = demandRule(ctx, group, date).maxOff;
    if (before !== after) offCaps.push({ group, date, before, after });
  }
  if (offCaps.length > 90) throw Error("Too many dated OFF-cap exceptions for one approval.");
  const validation = validate(ctx, cells);
  counts.conflicting = validation.errors.length;
  return { counts, changed, exceptions: { offCaps, opening: opening.map(([staffId]) =>
    ({ staffId, weekStart: "2026-12-28", weekEnd: "2027-01-03" })) },
    conflicts: validation.errors.slice(0, 15).map(issue => issue.label) };
}

function canonical(value) {
  return JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item) ?
    Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]])) : item);
}
