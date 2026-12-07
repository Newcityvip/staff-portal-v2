import { adjustmentPlan } from "./roster-smart-fixes.js";
import { applyRequirementSelection, disabledAssignments, exceptionLabels, exceptionShifts, operationalAudit,
  reliefOptions, requirementOptions, reviewRelief } from "./roster-operational-adjustments.js";
import { assignCell, assignmentSource, assignmentsFromGeneration, clearRosterAssignments, contextFor,
  createHistory, datesFor, draftFor, groupOf, importedLeave, isLocked, isManualLock, key, overrideApprovedLeave, previousPattern,
  resetRosterScope, restore, save, snapshot, totals, transferMany, weekday, weekdays } from "./roster-model.js";
import { adjustmentTrial, candidateMetrics, recoveryValidation, reliefTargets, staffingPreflight, validate } from "./roster-generator.js";
import { recommendRelief, reliefTrial } from "./roster-relief.js";
import { downloadRoster, downloadScheduleCsv, scheduleCsv } from "./roster-export.js";
import { asCoverage, coverageGroup, coverageRule, eligible, staffRules, coverageKey, coverageReport, priorities, validCoverage, validRelief } from "./roster-policy.js";
import { boundary, calendarWeeks, defaultDemand, demandKey, offRange, pairNames, validDemand, weekMasks, workloads } from "./roster-weekly.js";
import { createDiagnosticBundle, diagnosticMaxBytes, readDiagnosticBundle } from "./roster-diagnostic-bundle.js";

const $ = id => document.getElementById(id);
const sourceMode = new URLSearchParams(location.search).get("source");
const fixtureMode = sourceMode === "fixture", liveMode = sourceMode === "live";
const loopback = location.protocol === "http:" && location.hostname === "127.0.0.1";
const fixtureTools = (fixtureMode && loopback || liveMode && window.parent !== window && (loopback || location.protocol === "https:")) ?
  await import("./roster-source.js").catch(() => null) : null;
let fixture = null;
if (fixtureTools && fixtureMode) {
  try { fixture = JSON.parse(sessionStorage.getItem(fixtureTools.fixtureHandoffKey)); } catch {}
}
if (fixtureTools && liveMode) {
  fixture = await new Promise(resolve => {
    const timer = setTimeout(() => finish(null), 5000);
    function receive(event) {
      if (event.origin === location.origin && event.source === window.parent && event.data?.type === "roster-editor-model") finish(event.data.handoff);
    }
    function finish(value) {
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      resolve(value);
    }
    window.addEventListener("message", receive);
    window.parent.postMessage({ type: "roster-editor-ready" }, location.origin);
  });
}
if ((fixtureMode || liveMode) && (!fixture || fixture.model?.leaveOrigin !== "published")) {
  if (liveMode && window.parent !== window) {
    $("roster-mode").textContent = "Live editor unavailable. Return to source review.";
  } else location.replace("admin-roster-source.html" + (liveMode ? "?source=live" : ""));
  await new Promise(() => {});
}
const initial = fixture || restore(localStorage);
const publishFixture = loopback && fixtureMode && fixture?.publishFixture && document.body.dataset.rosterPublishFixture === "enabled";
const publishLive = liveMode && fixture?.livePublishing === true && location.protocol === "https:";
const finalCsvMode = liveMode && !publishLive;
const loaded = structuredClone(initial.model);
const history = createHistory(initial.model);
let team = initial.team, month = initial.month, group = "", preview = false;
let saved = JSON.stringify(initial), current, clipboard = [], selected = new Set(), anchor = "", worker;
let teamConfig = fixture?.teamConfig, drag, suppressDragClick = false, lastQueued = "", saveSequence = 0, scrollSave, configSaving = false;
const autosave = liveMode && fixture?.autosave === true;
group = fixture?.view?.group || "";
let showReport = false;
if (fixture) {
  $("roster-mode").textContent = publishFixture ? "Fixture source / Simulated publishing enabled" :
    publishLive ? "Live source / Reviewed publishing" : finalCsvMode ? "Live source / Schedule CSV" : "Fixture source / Publishing disabled";
  $("team").disabled = $("month").disabled = true;
  $("roster-mode").append(document.createTextNode(" / "));
  const back = document.createElement("a");
  back.href = "admin-roster-source.html?" + new URLSearchParams({ team, month });
  if (publishFixture) back.href += "&publish=fixture";
  back.textContent = "Review source";
  if (liveMode) back.onclick = event => {
    event.preventDefault();
    window.parent.postMessage({ type: "roster-editor-back" }, location.origin);
  };
  $("roster-mode").append(back);
  $("override-leave").textContent = "Override Published Leave";
}
const dirty = () => JSON.stringify({ model: history.current, team, month }) !== saved;
const notify = text => { $("notice").textContent = text; };
const make = (tag, text = "", attrs = {}) => {
  const node = document.createElement(tag);
  node.textContent = text;
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  return node;
};
const button = (label, action, attrs) => {
  const result = make("button", label, { type: "button", ...attrs });
  result.addEventListener("click", action);
  return result;
};
const choose = (pairs, value) => {
  const result = make("select");
  for (const [id, name] of pairs) result.add(new Option(name, id));
  result.value = value;
  return result;
};
const input = (type, value, attrs) => make("input", "", { type, value, ...attrs });
const row = (...children) => {
  const result = make("div", "", { class: "form-row" });
  result.append(...children);
  return result;
};
const label = (name, control) => {
  const result = make("label", name);
  result.append(control);
  return result;
};
const fill = (id, pairs, value) => {
  const select = $(id);
  select.replaceChildren(...pairs.map(([key, label]) => new Option(label, key)));
  select.value = pairs.some(([id]) => id === value) ? value : pairs[0]?.[0] || "";
};
const groupPairs = context => [...context.groups.map(g => [g.id, g.name]), ["unassigned", "Unassigned"]];
const groupLabel = (context, id) => id && (groupPairs(context).find(([value]) => value === id)?.[1] || "Unknown group");
const editorValidation = context => {
  const issues = validate(context);
  if (Object.keys(context.draft.operationalExceptions || {}).length) issues.errors.push(...disabledAssignments(context)
    .map(issue => ({ ...issue, type: "disabled" })));
  return issues;
};
const csvDataIssue = issue => ["missing", "duplicate", "invalid", "leave", "lock"].includes(issue.type);
const exportRecord = () => $("source").value === "draft" ? snapshot(current) : history.current.snapshots[Number($("source").value)];
const updateExportGroups = () => {
  const source = $("source").value;
  const record = source === "draft" ? current : history.current.snapshots[Number(source)];
  fill("export-group", [["", "Combined export"], ...groupPairs(record)], $("export-group").value);
};
const workShifts = () => current.catalog.filter(s => s.kind === "work");
const timeLabel = shift => shift.kind === "work" ? shift.start + " - " + shift.end + (shift.end <= shift.start ? " (+1)" : "") : shift.kind === "off" ? "Day off" : "Leave";
const range = (value, low, high) => Number.isInteger(Number(value)) && value !== "" && +value >= low && +value <= high;

function editDraft(edit) {
  history.change(model => {
    const draft = draftFor(model, team, month);
    const before = JSON.stringify(draft);
    edit(draft);
    if (before !== JSON.stringify(draft)) draft.revision++;
  });
  render();
}
function updateSelection() {
  for (const cell of $("matrix").querySelectorAll(".cell")) cell.setAttribute("aria-pressed", selected.has(cell.dataset.key));
  $("selection").textContent = selected.size ? selected.size + " selected" : "No selection";
  for (const id of ["apply", "copy", "clear", "lock"]) $(id).disabled = preview || !selected.size;
  $("paste").disabled = preview || !selected.size || !clipboard.length;
  $("override-leave").disabled = preview || ![...selected].some(k => importedLeave(current, k));
  $("date-relief").disabled = preview || selected.size !== 1;
}
function selectionRectangle(from, to) {
  const [startId, startDate] = from.split("|"), [endId, endDate] = to.split("|");
  const people = [...$("matrix").querySelectorAll("[data-person]")].map(el => el.dataset.person);
  const [lo, hi] = [people.indexOf(startId), people.indexOf(endId)].sort((a, b) => a - b);
  return lo < 0 ? [to] : people.slice(lo, hi + 1).flatMap(id => current.dates.filter(date =>
    date >= startDate && date <= endDate || date >= endDate && date <= startDate).map(date => key(id, date)));
}
function selectCell(k, event) {
  if (suppressDragClick && event.detail) return;
  if (event.shiftKey && anchor) {
    selected = new Set(selectionRectangle(anchor, k));
  } else if ($("multi").checked || event.ctrlKey || event.metaKey) {
    if (selected.has(k)) selected.delete(k); else selected.add(k);
    anchor = k;
  } else {
    selected = new Set([k]);
    anchor = k;
  }
  updateSelection();
}

$("matrix").addEventListener("pointerdown", event => {
  const cell = event.target.closest("button.cell");
  if (!cell || event.pointerType !== "mouse" || event.button !== 0) return;
  suppressDragClick = false;
  drag = { pointer: event.pointerId, start: cell.dataset.key, base: $("multi").checked || event.ctrlKey || event.metaKey ? [...selected] : [] };
});
$("matrix").addEventListener("pointerover", event => {
  const cell = event.target.closest("button.cell");
  if (!cell || drag?.pointer !== event.pointerId || !(event.buttons & 1) ||
      !suppressDragClick && cell.dataset.key === drag.start) return;
  suppressDragClick = true;
  anchor = drag.start;
  selected = new Set([...drag.base, ...selectionRectangle(anchor, cell.dataset.key)]);
  updateSelection();
});
for (const type of ["pointerup", "pointercancel"]) addEventListener(type, event => {
  if (drag?.pointer === event.pointerId) drag = null;
});

function sendToSource(type, data = {}) {
  return new Promise(resolve => {
    const { port1, port2 } = new MessageChannel();
    const timer = setTimeout(() => { port1.close(); resolve({ ok: false }); }, 15000);
    port1.onmessage = event => { clearTimeout(timer); port1.close(); resolve(event.data); };
    window.parent.postMessage({ type, ...data }, location.origin, [port2]);
  });
}

function draftRecord() {
  const { people, groups, memberships, snapshots, transitions } = history.current;
  return { revision: fixture.revision, included: people.map(p => p.id), groups, memberships, transitions,
    snapshots: snapshots.map(record => ({ ...record, people: record.people.map(p => ({ id: p.id, group: p.group })) })),
    draft: draftFor(history.current, team, month), view: { group, top: $("scroll").scrollTop, left: $("scroll").scrollLeft } };
}
async function autoSave(force = false) {
  if (!autosave) return;
  const data = draftRecord(), serialized = JSON.stringify(data);
  if (!force && serialized === lastQueued) return;
  lastQueued = serialized;
  const attempt = ++saveSequence, indicator = $("autosave-status");
  indicator.hidden = false;
  indicator.textContent = "Saving draft...";
  const state = JSON.stringify({ model: history.current, team, month });
  const result = await sendToSource("roster-editor-save", { data });
  if (attempt !== saveSequence) return;
  if (!result.ok) lastQueued = "";
  else saved = state;
  indicator.textContent = result.ok ? "Draft saved on this device at " + new Date(result.savedAt).toLocaleTimeString() :
    "Draft not saved. Use Save draft to retry.";
  $("save").textContent = dirty() ? "Save draft" : "Saved";
}
if (autosave) {
  let lastActivity = 0;
  for (const type of ["pointerdown", "keydown", "wheel"]) addEventListener(type, event => {
    if (!event.isTrusted || Date.now() - lastActivity < 1000) return;
    lastActivity = Date.now();
    window.parent.postMessage({ type: "roster-editor-activity" }, location.origin);
  }, { passive: true });
  $("scroll").addEventListener("scroll", () => { clearTimeout(scrollSave); scrollSave = setTimeout(autoSave, 250); }, { passive: true });
}

function renderGrid(report) {
  const table = $("matrix");
  const scroll = $("scroll"), top = scroll.scrollTop, left = scroll.scrollLeft;
  table.replaceChildren();
  const head = table.createTHead().insertRow();
  head.append(make("th", "Staff member", { class: "name", scope: "col" }));
  for (const date of current.dates) {
    const day = weekday(date);
    const cell = make("th", date.slice(-2), { scope: "col", class: day === 0 || day === 6 ? "weekend" : "" });
    cell.append(make("small", weekdays[day]));
    head.append(cell);
  }
  head.append(make("th", "Work / OFF / Leave", { scope: "col", class: "totals" }));
  function addCoverage(body, prefix, groupId = "") {
    for (const shift of [...workShifts(), { id: "_working", label: "Working" }, { id: "OFF" }, { id: "AL" }, { id: "SL" }, { id: "UL" }]) {
      const tr = body.insertRow();
      tr.className = "coverage";
      tr.append(make("th", prefix + (shift.label || shift.id), { scope: "row", class: "name" }));
      current.dates.forEach(date => {
        const td = tr.insertCell();
        const stats = report.daily.filter(row => row.date === date && (groupId ? row.group === groupId : true));
        const actual = shift.id === "_working" ? stats.reduce((sum, row) => sum + row.working, 0) :
          stats.reduce((sum, row) => sum + (row.counts[shift.id] || 0), 0);
        td.textContent = actual;
        const rules = stats.flatMap(row => row.shifts.filter(s => s.id === shift.id));
        const min = rules.reduce((n, s) => n + s.min, 0), target = rules.reduce((n, s) => n + s.target, 0);
        const max = groupId ? rules[0]?.max : null;
        const dailyCap = stats.reduce((sum, row) => sum + row.cap, 0);
        const core = actual < min || max != null && actual > max;
        td.dataset.shortfall = core || shift.id === "OFF" && stats.some(row => row.off > (row.demand.maxOff ?? Infinity) || row.shortfall) ||
          shift.id === "_working" && stats.some(row => row.shortfall);
        if (groupId) td.dataset.coverage = [groupId, date, shift.id].join("|");
        td.title = date + " / " + shift.id + ": " + actual + " assigned, " + min + " minimum, " + target + " target, " +
          stats.reduce((n, s) => n + s.available, 0) + " available" + (max == null ? "" : ", " + max + " maximum");
        if (shift.id === "OFF") td.title = date + ": " + actual + "/" + dailyCap + " usable regular OFF slots";
        if (shift.id === "_working") td.title = date + ": " + actual + " working, " + stats.reduce((n, d) => n + d.shortfall, 0) + " shortfall";
      });
      tr.insertCell().textContent = shift.id === "_working"
        ? report.daily.filter(d => !groupId || d.group === groupId).reduce((sum, d) => sum + d.working, 0)
        : report.daily.filter(d => !groupId || d.group === groupId).reduce((sum, d) => sum + (d.counts[shift.id] || 0), 0);
    }
  }
  for (const [id, name] of groupPairs(current)) {
    if (!preview && group && group !== id) continue;
    const preferredOrder = ["AM", "AM1", "PM1", "PM"];
    const shiftOrder = [...preferredOrder, ...current.catalog.filter(s => s.kind === "work" && !preferredOrder.includes(s.id)).map(s => s.id)];
    const rank = person => {
      const counts = shiftOrder.map(code => current.dates.filter(date => current.draft.cells[key(person.id, date)] === code).length);
      return Math.max(...counts) ? counts.indexOf(Math.max(...counts)) : shiftOrder.length;
    };
    const people = current.people.filter(person => person.group === id);
    // Selection uses staff/date keys in both views.
    people.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    const body = table.createTBody(), heading = body.insertRow();
    heading.append(make("th", name + " / " + people.length, { class: "group-label", scope: "rowgroup" }));
    heading.append(make("td", "", { class: "group-band", colspan: current.dates.length + 1 }));
    for (const person of people) {
      const tr = body.insertRow();
      tr.dataset.person = person.id;
      const nameCell = make("th", "", { scope: "row", class: "name" });
      const locked = Boolean(current.draft.staffLocks[person.id]);
      tr.dataset.staffLocked = locked;
      if (!preview) nameCell.append(button(locked ? "Locked" : "Lock", () =>
        editDraft(d => { if (d.staffLocks[person.id]) delete d.staffLocks[person.id]; else d.staffLocks[person.id] = true; }),
      { class: "row-lock", "aria-label": "Toggle staff lock for " + person.name, "aria-pressed": locked,
        title: locked ? "Unlock staff row; approved leave stays protected" : "Lock staff row" }));
      nameCell.append(document.createTextNode(person.name), make("small", person.id));
      tr.append(nameCell);
      for (const date of current.dates) {
        const k = key(person.id, date), value = current.draft.cells[k] || "";
        const shift = current.catalog.find(s => s.id === value);
        const locked = isManualLock(current, person.id, date), source = assignmentSource(current, k);
        const origin = { approved: current.leaveOrigin === "published" ? "Published leave assignment" : "Imported approved leave",
          "manual-leave": "Manual leave", overridden: current.leaveOrigin === "published" ? "Overridden published leave" : "Overridden approved leave",
          generated: "Generated assignment", legacy: "Legacy assignment; source unknown", manual: "Manual assignment" }[source];
        const locks = [current.draft.staffLocks[person.id] && "Staff row locked", current.draft.locks[k] && "Cell locked"].filter(Boolean);
        const text = value || "-";
        const relief = current.draft.relief?.[k], destination = relief && current.groups.find(g => g.id === relief.to)?.name;
        const tip = person.name + ", " + date + ": " + (shift ? shift.id + " / " + timeLabel(shift) : value || "Unassigned") +
          (relief ? " (Relief: " + (destination || "unavailable group") + ")" : "") +
          [origin, ...locks].filter(Boolean).map(status => " (" + status + ")").join("");
        const attrs = { class: "cell", "data-key": k, "data-code": value, "data-locked": locked, "data-source": source,
          "data-relief": relief?.to || "", title: tip };
        const cell = preview ? make("span", text, attrs) : button(text, event => selectCell(k, event), { ...attrs, "aria-label": tip });
        if (shift) cell.style.setProperty("--shift", shift.color);
        tr.insertCell().append(cell);
      }
      const count = totals(current.catalog, current.dates.map(date => current.draft.cells[key(person.id, date)]));
      const cell = tr.insertCell();
      cell.className = "totals";
      cell.textContent = [count.work, count.off, count.leave].join(" / ");
    }
    if (people.length || report.daily.some(day => day.group === id && (day.working || day.demand.minWork || day.shifts.some(s => s.min || s.target)))) {
      addCoverage(body, "Coverage / ", id);
    }
  }
  addCoverage(table.createTBody(), "Combined / ");
  scroll.scrollTop = top;
  scroll.scrollLeft = left;
}

function render() {
  current = contextFor(history.current, team, month);
  $("team").value = team;
  $("month").value = month;
  const assignment = $("assignment").value;
  fill("group", [["", "All groups"], ...groupPairs(current)], group);
  fill("assignment", [...current.catalog.map(s => [s.id, s.id + " / " + timeLabel(s)]), ["", "Unassigned / empty"]],
    assignment || ($("assignment").options.length ? "" : current.catalog[0]?.id));
  fill("source", [["draft", "Current draft"], ...history.current.snapshots.map((s, i) => [String(i), s.team + " " + s.month + " snapshot r" + s.revision])], $("source").value || "draft");
  updateExportGroups();
  $("period").textContent = new Intl.DateTimeFormat("en", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(month + "-01T00:00:00Z"));
  $("summary").textContent = current.people.length + " staff / " + current.dates.length + " days / Draft r" + current.draft.revision;
  $("save").textContent = dirty() ? "Save draft" : "Saved";
  $("preview").textContent = preview ? "Back to editor" : "Preview";
  $("preview").setAttribute("aria-pressed", preview);
  $("preview").classList.toggle("primary", !preview);
  $("confirm").hidden = !preview;
  $("generation").disabled = preview;
  $("scope").disabled = preview;
  $("empty-only").disabled = preview;
  $("generate").disabled = preview || Boolean(worker);
  $("group").disabled = preview;
  $("rules").disabled = preview;
  $("coverage").disabled = preview;
  $("demand").disabled = preview;
  $("groups").disabled = preview;
  $("undo").disabled = preview || !history.canUndo;
  $("undo-recovery").hidden = preview || history.current !== lastRecovery;
  $("redo").disabled = preview || !history.canRedo;
  $("clear-roster").disabled = preview;
  $("legend").replaceChildren(...current.catalog.map(shift => {
    const item = make("span");
    item.style.setProperty("--shift", shift.color);
    item.append(make("b", shift.id), document.createTextNode(" " + timeLabel(shift)));
    return item;
  }));
  const issues = editorValidation(current);
  const report = coverageReport(current, current.draft.cells);
  renderGrid(report);
  updateSelection();
  if (showReport) renderReport(report, issues);
  $("preview").disabled = false;
  $("preview").title = "Review the current draft; confirmation remains subject to validation";
  $("confirm").disabled = false;
  $("confirm").title = finalCsvMode ? "Review roster warnings and verify CSV data" : issues.errors.length ? "Review blocking validation issues before publishing" : "";
  $("confirmation-blockers").hidden = preview || !issues.errors.length;
  const confirmationStatus = $("confirmation-status");
  confirmationStatus.hidden = !preview && !issues.errors.length;
  const dataErrors = finalCsvMode ? issues.errors.filter(csvDataIssue).length : 0;
  const schedulingIssues = issues.errors.length - dataErrors;
  confirmationStatus.textContent = finalCsvMode ? `${dataErrors} known CSV data errors / ${schedulingIssues + issues.warnings.length} scheduling warnings to review.` :
    issues.errors.length ? "Publishing blocked: " + issues.errors.length + " validation issues." :
    issues.warnings.length ? issues.warnings.length + " warnings to review. No blocking issues." : "No blocking issues.";
  const exceptionCount = Object.keys(current.draft.operationalExceptions || {}).length;
  if (exceptionCount) confirmationStatus.textContent += ` ${exceptionCount} recorded coverage exceptions. Review in confirmation.`;
  const blanks = issues.errors.filter(item => item.type === "missing").length;
  $("validation-title").textContent = finalCsvMode ? `Monthly validation / ${dataErrors - blanks} CSV data errors / ${blanks} unassigned / ` +
    `${schedulingIssues + issues.warnings.length} scheduling warnings` : "Monthly validation / " + (issues.errors.length - blanks) + " blocking / " +
    blanks + " unassigned / " + issues.warnings.length + " warnings";
  $("issues").replaceChildren(validationSummary(issues));
  autoSave();
}

function validationSummary({ errors, warnings }, groupRepeated = true) {
  const root = make("div");
  const config = item => item.type === "group" || /: invalid (coverage|workload)/.test(item.label);
  const coverage = item => !config(item) && ["coverage", "demand"].includes(item.type);
  const sections = [["Configuration errors", errors.filter(config)], ["Unassigned roster cells", errors.filter(item => item.type === "missing")],
    ["Coverage shortfalls and limits", errors.filter(coverage)],
    ["Mandatory policy violations", errors.filter(item => !config(item) && !coverage(item) && item.type !== "missing")],
    ["Optional preference shortfalls", warnings.filter(item => item.type === "target")],
    ["Month-boundary warnings", warnings.filter(item => item.type === "boundary")],
    ["Other warnings", warnings.filter(item => !["target", "boundary"].includes(item.type))]];
  for (const [title, list] of sections) {
    if (!list.length) continue;
    const details = make("details"), items = make("ul"), grouped = new Map();
    details.open = title === "Coverage shortfalls and limits";
    details.append(make("summary", title + " (" + list.length + ")"));
    for (const item of list) {
      const signature = groupRepeated ? item.type + "|" + (item.coverage ? item.coverage[0] + "|" + item.coverage[2] : "") +
        "|" + (item.label.includes(":") ? item.label.split(":")[0] : item.type) : item;
      const batch = grouped.get(signature) || [];
      batch.push(item); grouped.set(signature, batch);
    }
    for (const batch of grouped.values()) {
      const item = batch[0], li = make("li");
      const title = item.label + (batch.length > 1 ? " (" + batch.length + " occurrences; first shown)" : "");
      if (item.cell || item.coverage) li.append(button(title, () => { $("dialog").close(); focusIssue(item); }, { class: "issue-link" }));
      else li.textContent = title;
      items.append(li);
    }
    details.append(items);
    root.append(details);
  }
  if (!root.childElementCount) root.append(make("p", "No validation issues."));
  return root;
}

function focusIssue(issue) {
  if (preview) { preview = false; selected.clear(); anchor = ""; render(); }
  const value = issue.cell || issue.coverage.join("|");
  const selector = "[" + (issue.cell ? "data-key" : "data-coverage") + '="' + CSS.escape(value) + '"]';
  let target = $("matrix").querySelector(selector);
  if (!target && group) {
    group = ""; selected.clear(); render();
    target = $("matrix").querySelector(selector);
  }
  if (target) {
    target.tabIndex = 0;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "nearest", inline: "center" });
  }
}

function bulk(values) {
  const keys = [...selected];
  const editable = keys.filter(k => !current.draft.relief[k] && !importedLeave(current, k) && !isManualLock(current, ...k.split("|")));
  const kept = [keys.some(k => importedLeave(current, k)) && (fixture ?
    "Use Override Published Leave for published leave" : "Use Override Approved Leave for imported leave"),
    keys.some(k => current.draft.relief[k]) && "Review or remove date-specific relief before editing its shift",
    keys.some(k => isManualLock(current, ...k.split("|"))) && "Unlock locked cells or rows before editing"].filter(Boolean);
  if (!editable.length) return notify(kept.join(". ") + ".");
  const allowed = new Set(editable);
  editDraft(draft => keys.forEach((k, index) => {
    if (allowed.has(k)) assignCell(draft, k, values[index % values.length]);
  }));
  notify(editable.length + " updated." + (kept.length ? " " + kept.join(". ") + "." : ""));
}

function confirmLeaveOverride(changes, apply) {
  const guard = current, before = history.current;
  const names = new Map(current.people.map(p => [p.id, p.name]));
  const reason = make("textarea", "", { maxlength: 500, rows: 3, required: "" });
  const reasonLabel = label("Reason for modification", reason);
  reasonLabel.className = "override-reason";
  const feedback = make("p", "", { role: "status" });
  const confirm = button("Confirm Override", () => {
    if (guard !== current || before !== history.current || preview) {
      $("dialog").close();
      return notify("Draft changed. Review the selected assignments again.");
    }
    const note = reason.value.trim();
    if (!note) { feedback.textContent = "Enter a reason before confirming the override."; reason.focus(); return; }
    $("dialog").close();
    apply(note, new Date().toISOString());
  }, { class: "primary" });
  openDialog(fixture ? "Override published leave" : "Override approved leave", [
    make("p", fixture ? "This changes the local draft only, not a published schedule or leave record." :
      "This changes the synthetic roster only. The original leave record and the reason are kept in the draft audit."),
    reportTable(["Staff", "Date", "Original leave", "Proposed assignment"], changes.map(([k, value]) => {
      const [id, date] = k.split("|");
      return [names.get(id), date, importedLeave(current, k), value || "Unassigned"];
    })),
    reasonLabel, feedback,
    row(button("Cancel", () => $("dialog").close()), confirm)
  ]);
}

function editApprovedLeave() {
  const proposed = $("assignment").value;
  const protectedKeys = [...selected].filter(k => importedLeave(current, k) && (current.draft.cells[k] || "") !== proposed);
  if (!protectedKeys.length) return notify("Choose a different assignment before overriding approved leave.");
  if (protectedKeys.some(k => isManualLock(current, ...k.split("|")))) {
    return notify("Unlock the manually locked cells or staff rows before overriding approved leave.");
  }
  const changes = protectedKeys.map(k => [k, proposed]);
  const context = current;
  confirmLeaveOverride(changes, (reason, at) => {
    editDraft(d => overrideApprovedLeave(context, d, changes, reason, at));
    notify(changes.length + " approved leave override(s) recorded.");
  });
}

function clearRosterDialog() {
  const operation = choose([["generated", "Clear Generated Assignments"], ["unlocked", "Clear Unlocked Assignments"],
    ["all", "Clear All Draft Assignments"], ["reset", "Reset to Original Draft"]], "generated");
  const staffIds = [...new Set([...selected].map(k => k.split("|")[0]))];
  const scope = choose([["staff", "Selected staff"], ["group", "Selected brand group"], ["team", "Entire selected team/month"]],
    staffIds.length ? "staff" : group ? "group" : "team");
  const target = choose(groupPairs(current), group || current.groups[0]?.id);
  const feedback = make("p", "", { role: "status" });
  openDialog("Clear / Reset Roster", [
    row(label("Operation", operation), label("Roster scope", scope), label("Brand group", target)),
    make("p", "Generated and unlocked clears keep protected leave and locked assignments. Clear All removes manual locks after confirmation and requires a reason for approved leave."),
    feedback, row(button("Cancel", () => $("dialog").close()), button("Review operation", () => {
      const action = operation.value, kind = scope.value, targetGroup = target.value, context = current;
      const ids = context.people.filter(p => kind === "team" || (kind === "group" ? p.group === targetGroup : staffIds.includes(p.id))).map(p => p.id);
      if (!ids.length) { feedback.textContent = "Select at least one staff member in this scope."; return; }
      const description = operation.selectedOptions[0].textContent;
      const commit = (reason = "", at = "") => {
        if (current !== context || preview) return notify("Roster changed. Review the operation again.");
        if (action === "reset") {
          const original = draftFor(loaded, team, month);
          editDraft(d => resetRosterScope(d, original, ids, context.dates, { whole: kind === "team", group: kind === "group" ? targetGroup : "" }));
        } else editDraft(d => clearRosterAssignments(context, d, ids, action, reason, at));
        notify(description + ": " + ids.length + " staff in " + team + " / " + month + ".");
      };
      openDialog(description, [make("p", description + " for " + ids.length + " staff in " + team + " / " + month +
        (kind === "group" ? " / " + new Map(groupPairs(current)).get(targetGroup) : "") + "?"),
        ...(action === "all" ? [make("p", "This also clears date-specific relief and manual leave, and removes manual cell and row locks in the selected scope. Imported leave still requires an approved leave override.")] : []),
        ...(action === "reset" ? [make("p", "Restore the draft values from when this page loaded. Other teams and months stay unchanged.")] : []),
        row(button("Cancel", () => $("dialog").close()), button("Confirm roster operation", () => {
          if (current !== context || preview) { $("dialog").close(); return notify("Roster changed. Review the operation again."); }
          const changes = ids.flatMap(id => context.dates.map(date => key(id, date)))
            .filter(k => action === "all" && importedLeave(context, k) && (context.leave[k] || context.draft.cells[k])).map(k => [k, ""]);
          if (changes.length) return confirmLeaveOverride(changes, commit);
          $("dialog").close(); commit();
        }, { class: "primary" }))]);
    }, { class: "primary" }))
  ]);
}

function openDialog(title, content) {
  $("dialog-title").textContent = title;
  $("dialog-content").replaceChildren(...content);
  if (!$("dialog").open) $("dialog").showModal();
}
function groupsDialog() {
  const groupList = choose([["", "New group"], ...current.groups.map(g => [g.id, g.name])], "");
  const name = input("text", "", { maxlength: 40 });
  groupList.onchange = () => { name.value = current.groups.find(g => g.id === groupList.value)?.name || ""; };
  const feedback = make("p", "", { role: "status" });
  const target = choose(groupPairs(current), group || current.people[0]?.group);
  const effective = input("month", month, { min: "2020-01", max: "2099-12" });
  const duration = choose([["permanent", "From effective month"], ["temporary", "Only this month"]], "permanent");
  const checklist = make("div", "", { class: "check-grid" });
  for (const person of current.people) checklist.append(label(person.name + " / " +
    (current.groups.find(g => g.id === person.group)?.name || "Unassigned"), input("checkbox", person.id)));
  openDialog("Brand groups", [
    ...(teamConfig ? [make("p", "Group names and staff transfers are shared team settings. Coverage, rules and roster cells belong to this draft.")] : []),
    row(label("Group", groupList), label("Name", name), button("Save group", () => {
      const value = name.value.trim();
      if (!value || current.groups.some(g => g.id !== groupList.value && g.name.toLowerCase() === value.toLowerCase())) {
        feedback.textContent = "Enter a nonempty, unique group name."; return;
      }
      if (teamConfig) return changeTeamConfig({ action: "save_group", group: groupList.value, name: value }, month, feedback);
      history.change(model => {
        const existing = model.groups.find(g => g.id === groupList.value);
        if (existing) existing.name = value;
        else model.groups.push({ id: crypto.randomUUID(), name: value, team });
      });
      render();
      groupsDialog();
      notify("Group saved in the current draft.");
    }), ...(teamConfig ? [button("Archive unused custom group", () => {
      if (!groupList.value || !confirm("Archive this unused custom group for the team?")) return;
      changeTeamConfig({ action: "archive_group", group: groupList.value }, month, feedback);
    })] : [])),
    make("h3", "Transfer staff"),
    checklist,
    row(label("To group", target), label("Effective month", effective), label("Duration", duration), button("Transfer", () => {
      const ids = [...checklist.querySelectorAll("input:checked")].map(control => control.value);
      if (!ids.length) { feedback.textContent = "Select at least one staff member."; return; }
      if (!datesFor(effective.value).length || effective.value < "2020-01" || effective.value > "2099-12") {
        feedback.textContent = "Enter a month between 2020 and 2099."; return;
      }
      if (teamConfig) return changeTeamConfig({ action: "transfer", group: target.value, ids,
        temporary: duration.value === "temporary" }, effective.value, feedback);
      history.change(model => {
        if (transferMany(model, ids, target.value, effective.value, duration.value === "temporary")) draftFor(model, team, month).revision++;
      });
      render();
      groupsDialog();
      notify(ids.length + " staff transferred. Earlier months and snapshots are unchanged.");
    })),
    feedback
  ]);
}

async function changeTeamConfig(change, effectiveMonth, feedback) {
  if (configSaving) return;
  configSaving = true;
  feedback.textContent = "Saving shared team configuration...";
  const result = await sendToSource("roster-editor-config", { revision: teamConfig.revision, change, month: effectiveMonth });
  configSaving = false;
  if (!result.ok) {
    feedback.textContent = result.status === 409 ? "Not saved: settings changed elsewhere or this group cannot be archived. Refresh the source before retrying." :
      "Not saved. Check permissions or reconnect, then retry.";
    return;
  }
  teamConfig = result.teamConfig;
  history.sync(model => {
    const shared = teamConfig.groups.filter(g => !g.archivedFrom || g.archivedFrom > month ||
      model.people.some(p => groupOf(model, p.id, month) === g.id));
    const known = new Set(teamConfig.groups.map(g => g.id));
    model.groups = [...shared.map(g => ({ ...g, team })), ...model.groups.filter(g => !known.has(g.id))];
    if (change.action === "transfer") {
      transferMany(model, change.ids, change.group, effectiveMonth, change.temporary);
      if (!change.temporary) model.memberships.push(...teamConfig.memberships.filter(m => m.temporary && m.from === effectiveMonth &&
        change.ids.includes(m.id)));
    }
  });
  if (!history.current.groups.some(g => g.id === group)) group = "";
  render();
  if ($("dialog").open) groupsDialog();
  notify("Shared team configuration saved.");
}

function coverageDialog(initialGroup = group, initialPeriod = "*") {
  const scope = choose(groupPairs(current), initialGroup || current.groups[0]?.id);
  const period = choose([["*", "Daily defaults"], ...weekdays.map(day => [day, day + " override"]),
    ...current.dates.map(date => [date, date + " override"])], initialPeriod);
  const table = make("table"), holder = make("div", "", { class: "dialog-table" });
  holder.append(table);
  const heading = table.createTHead().insertRow();
  ["Shift", "Override", "Auto", "Min", "Target", "Max", "Priority", "Flex"].forEach(text => heading.append(make("th", text)));
  const feedback = make("p", "", { role: "status" });
  const summary = make("p", "", { class: "muted" });
  const entries = [];
  const convert = button("Convert selected caps to targets", () => {
    for (const e of entries.filter(entry => entry.enabled.checked && entry.flex.checked && entry.max.value !== "")) {
      e.target.value = String(Math.max(+e.min.value, +e.target.value, +e.max.value));
      e.max.value = ""; e.override.checked = true; e.flex.checked = false;
    }
    sync();
    feedback.textContent = "Inputs updated. Review and save to change the draft.";
  });
  const sync = () => {
    const min = entries.reduce((n, e) => n + Number(e.min.value || 0), 0);
    const target = entries.reduce((n, e) => n + Number(e.target.value || 0), 0);
    const people = current.people.filter(person => person.group === scope.value);
    const available = /^\d/.test(period.value) ? people.filter(p => !current.leave[key(p.id, period.value)]).length : people.length;
    summary.textContent = "Total minimum " + min + " / target " + target + " / available " + available +
      (/^\d/.test(period.value) ? " (excluding confirmed leave)" : " before date-specific leave");
  };
  const refresh = () => {
    table.tBodies[0]?.remove();
    const body = table.createTBody();
    entries.length = 0;
    const selectedPeriod = period.value, groupId = scope.value;
    for (const shift of workShifts()) {
      const entryKey = coverageKey(groupId, selectedPeriod, shift.id);
      const exact = current.draft.coverage[entryKey];
      const weekdayKey = /^\d/.test(selectedPeriod) ? weekdays[weekday(selectedPeriod)] : "";
      const rule = asCoverage(exact ?? (weekdayKey ? current.draft.coverage[coverageKey(groupId, weekdayKey, shift.id)] : undefined) ??
        current.draft.coverage[coverageKey(groupId, "*", shift.id)]);
      const override = input("checkbox", "", { "aria-label": shift.id + " override" });
      override.checked = selectedPeriod === "*" || exact !== undefined;
      override.disabled = selectedPeriod === "*";
      const enabled = input("checkbox", "", { "aria-label": shift.id + " automatic generation" });
      enabled.checked = rule.enabled;
      const field = (value, name) => input("number", value ?? "", { min: 0, max: 99, step: 1, "aria-label": shift.id + " " + name });
      const min = field(rule.min, "minimum"), target = field(rule.target, "target"), max = field(rule.max, "maximum");
      const priority = choose(priorities.map((name, i) => [String(i), name]), String(rule.priority));
      const flex = input("checkbox", "", { "aria-label": shift.id + " select cap to convert" });
      priority.setAttribute("aria-label", shift.id + " priority");
      for (const control of [enabled, min, target, max, priority]) control.oninput = () => { override.checked = true; sync(); };
      override.onchange = sync;
      const tr = body.insertRow();
      tr.append(make("th", shift.id, { scope: "row" }));
      for (const control of [override, enabled, min, target, max, priority, flex]) tr.insertCell().append(control);
      entries.push({ entryKey, shift, min, target, max, priority, enabled, override, flex });
    }
    sync();
  };
  scope.onchange = period.onchange = refresh;
  refresh();
  openDialog("Coverage matrix", [row(label("Group", scope), label("Rule period", period)), summary,
    make("p", "Minimum is required. Target is a preference. Maximum is a strict limit; leave it blank for no cap beyond eligible staff."),
    holder, row(convert),
    row(button("Save coverage", () => {
      const updates = entries.map(e => [e, { min: e.min.value === "" ? NaN : +e.min.value,
        target: e.target.value === "" ? NaN : +e.target.value, max: e.max.value === "" ? null : +e.max.value,
        priority: +e.priority.value, enabled: e.enabled.checked }]);
      const invalid = updates.find(([e, rule]) => e.override.checked && (!validCoverage(rule) || rule.target > 99 || rule.max > 99));
      if (invalid) { feedback.textContent = invalid[0].shift.id + ": require minimum <= target <= maximum; disabled shifts need zero minimum and target."; return; }
      editDraft(d => {
        for (const [e, rule] of updates) {
          if (e.override.checked) d.coverage[e.entryKey] = rule; else delete d.coverage[e.entryKey];
        }
      });
      feedback.textContent = "Coverage saved.";
    })), feedback]);
}

function demandDialog(initialGroup = group, initialDate = "") {
  const scope = choose(groupPairs(current), initialGroup || current.groups[0]?.id);
  scope.setAttribute("aria-label", "Demand group");
  const override = choose([["", "Weekly rules"], ...current.dates.map(date => [date, date + " override"])], initialDate);
  const table = make("table"), holder = make("div", "", { class: "dialog-table" }), feedback = make("p", "", { role: "status" });
  const capacity = make("div");
  holder.append(table);
  const heading = table.createTHead().insertRow();
  ["Day", "Workload", "OFF max", "OFF preferred", "Work min"].forEach(text => heading.append(make("th", text, { scope: "col" })));
  const settings = [];
  function showCapacity() {
    const report = coverageReport(current, current.draft.cells);
    const rows = report.daily.filter(day => day.group === scope.value);
    const members = current.people.filter(person => person.group === scope.value)
      .map(person => weekMasks(current, person, boundary(current, person.id), $("empty-only").checked));
    const weeks = [];
    for (const [week, dates] of calendarWeeks(current.dates)) {
      const slots = rows.filter(day => dates.includes(day.date)).reduce((sum, day) => sum + day.cap, 0);
      const ranges = members.map(masks => offRange(dates, masks.get(week)));
      const min = ranges.reduce((sum, range) => sum + (range?.[0] ?? 0), 0), max = ranges.reduce((sum, range) => sum + (range?.[1] ?? 0), 0);
      weeks.push([dates[0] + " to " + dates.at(-1), ranges.some(range => !range) ? "No compatible pair" :
        min === max ? min : min + "-" + max, slots,
        ranges.some(range => !range) ? "Blocked" : slots < min ? "Insufficient" : "Aggregate only"]);
    }
    capacity.replaceChildren(make("h3", "Weekly OFF capacity"), reportTable(["Dates", "Required", "Available", "Capacity check"], weeks),
      make("p", "Monday-Sunday weeks. For split weeks, counts show only the days in this month, accounting for known adjacent schedules. Capacity totals are not proof of feasible OFF pairs or shift coverage."));
  }
  const refresh = () => {
    table.tBodies[0]?.remove();
    const body = table.createTBody();
    settings.length = 0;
    for (const period of override.value ? [override.value] : ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]) {
      const k = demandKey(scope.value, period);
      const rule = { ...defaultDemand, ...(current.draft.demand[k] || (override.value ? current.draft.demand[demandKey(scope.value, weekdays[weekday(period)])] : null)) };
      const tr = body.insertRow();
      tr.append(make("th", period, { scope: "row" }));
      const workload = choose(workloads.map(name => [name, name]), rule.workload);
      workload.setAttribute("aria-label", period + " workload");
      const numeric = (n, name) => input("number", n ?? "", { min: 0, max: 99, step: 1, "aria-label": period + " " + name });
      const maxOff = numeric(rule.maxOff, "OFF maximum"), preferredOff = numeric(rule.preferredOff, "OFF preferred"), minWork = numeric(rule.minWork, "working minimum");
      for (const field of [workload, maxOff, preferredOff, minWork]) tr.insertCell().append(field);
      settings.push({ k, period, workload, maxOff, preferredOff, minWork });
    }
    showCapacity();
  };
  scope.onchange = override.onchange = refresh;
  refresh();
  openDialog("Weekly Demand & OFF Planning", [row(label("Group", scope), label("Rule period", override)), holder, row(
    button("Save demand", () => {
      const nullable = field => field.value === "" ? null : +field.value;
      const entries = settings.map(item => [item.k, { workload: item.workload.value, maxOff: nullable(item.maxOff),
        preferredOff: nullable(item.preferredOff), minWork: nullable(item.minWork) ?? 0 }]);
      if (entries.some(([, rule]) => !validDemand(rule) || [rule.maxOff, rule.preferredOff, rule.minWork].some(n => n > 99))) {
        feedback.textContent = "Use whole numbers and do not set preferred OFF above its maximum."; return;
      }
      editDraft(d => { for (const [k, value] of entries) d.demand[k] = value; });
      showCapacity();
      feedback.textContent = "Demand saved.";
    }), button("Clear date override", () => {
      if (!override.value) { feedback.textContent = "Select a date override first."; return; }
      editDraft(d => { delete d.demand[demandKey(scope.value, override.value)]; }); refresh();
      feedback.textContent = "Date override cleared.";
    })), feedback, capacity]);
}

function preferencesDialog(initialStaff) {
  const person = choose(current.people.map(p => [p.id, p.name]), initialStaff || current.people[0]?.id);
  const fields = make("div");
  const feedback = make("p", "", { role: "status" });
  const refresh = () => {
    const pref = current.draft.preferences[person.value] || {};
    const shifts = workShifts().map(s => [s.id, s.id]);
    const fixed = choose([["", "No fixed shift"], ...shifts], pref.fixed || "");
    const preferred = choose([["", "No preference"], ...shifts], pref.preferred || "");
    const rotation = choose([["", "Any eligible shift"], ["rotate", "Rotate weekly"], ["restricted", "One shift for this month"]],
      pref.restrictRotation ? "restricted" : pref.rotate ? "rotate" : "");
    const choices = (pairs, values) => {
      const block = make("div", "", { class: "check-grid" });
      for (const [value, text] of pairs) {
        const checkbox = input("checkbox", value);
        checkbox.checked = values.includes(value);
        block.append(label(text, checkbox));
      }
      return block;
    };
    const selectedValues = block => [...block.querySelectorAll("input:checked")].map(c => c.value);
    const allowed = choices(shifts, pref.allowed || []);
    const offPair = choose([["", "Optimize automatically"], ...(pref.offPair === 0 ? [["0", "Legacy Sun / Mon (not a calendar-week pair)"]] : []),
      ...pairNames.flatMap((name, index) => name ? [[String(index), name]] : [])], String(pref.offPair ?? ""));
    const fieldsByRule = [["maxRun", "Max work streak", 1, 6], ["rest", "Rest (hours)", 11, 48]].map(([id, name, min, max]) =>
      ({ id, name, min, max, control: input("number", pref[id] ?? "", { min, max, step: 1, placeholder: "Default" }) }));
    const teamGroup = current.groups.find(g => g.id === current.people.find(p => p.id === person.value)?.group)?.name || "Unassigned";
    fields.replaceChildren(make("p", "Monthly group: " + teamGroup), make("h3", "Mandatory"),
      row(label("Fixed shift", fixed), label("Shift rotation", rotation)), make("p", "Allowed shifts (none selected means any eligible shift)"), allowed,
      row(...fieldsByRule.map(item => label(item.name, item.control))), make("h3", "Preferences"),
      row(label("Preferred shift", preferred), label("Preferred OFF pair", offPair)),
      row(button("Save preferences", () => {
        const allowedValues = selectedValues(allowed);
        if (fieldsByRule.some(item => item.control.value !== "" && !range(item.control.value, item.min, item.max)) ||
          fixed.value && allowedValues.length && !allowedValues.includes(fixed.value)) {
          feedback.textContent = "Check rule ranges and ensure the fixed shift is allowed."; return;
        }
        const numeric = Object.fromEntries(fieldsByRule.filter(item => item.control.value !== "").map(item => [item.id, +item.control.value]));
        editDraft(d => { d.preferences[person.value] = { ...d.preferences[person.value], ...Object.fromEntries(fieldsByRule.map(item => [item.id, numeric[item.id]])), fixed: fixed.value, preferred: preferred.value,
          allowed: allowedValues, offPair: offPair.value === "" ? null : +offPair.value,
          rotate: rotation.value === "rotate", restrictRotation: rotation.value === "restricted" }; });
        feedback.textContent = "Preferences saved.";
      }), button("Monthly group assignments", groupsDialog)));
  };
  person.onchange = refresh;
  refresh();
  openDialog("Staff scheduling preferences", [row(label("Staff", person)), fields, feedback]);
}

function rulesDialog() {
  const rules = current.draft.rules;
  const numeric = (value, min, max) => input("number", value, { min, max, step: 1 });
  const run = numeric(Math.min(6, rules.maxRun), 1, 6), rest = numeric(Math.max(11, rules.rest), 11, 48), fair = input("checkbox", "");
  fair.checked = rules.fair;
  const catalogEntry = choose([["", "New shift"], ...current.catalog.map(s => [s.id, s.id])], "");
  const id = input("text", "", { maxlength: 8 }), start = input("time", ""), end = input("time", "");
  const kind = choose([["work", "Working"], ["off", "OFF"], ["leave", "Leave"]], "work");
  const color = input("color", "#82d9ee");
  catalogEntry.onchange = () => {
    const entry = current.catalog.find(s => s.id === catalogEntry.value);
    id.value = entry?.id || "";
    id.disabled = Boolean(entry);
    start.value = entry?.start || "";
    end.value = entry?.end || "";
    color.value = entry?.color || "#82d9ee";
    kind.value = entry?.kind || "work";
    kind.disabled = Boolean(entry);
  };
  const feedback = make("p", "", { role: "status" });
  const transitions = make("div", "", { class: "check-grid" });
  const pairs = workShifts().flatMap((shift, i, all) => all.slice(i + 1).map(other => [shift.id, other.id]));
  const transitionInputs = pairs.map(([a, b]) => {
    const check = input("checkbox", "");
    check.checked = current.transitions.some(pair => pair.includes(a) && pair.includes(b));
    transitions.append(label(a + " / " + b, check));
    return check;
  });
  openDialog("Shift rules", [
    make("p", "Weekly OFF: exactly two consecutive regular OFF days within each Monday-Sunday week. Pairs can change between weeks."),
    row(label("Max work streak", run), label("Rest (hours)", rest), label("Fair distribution", fair),
      button("Save rules", () => {
        if (!range(run.value, 1, 6) || !range(rest.value, 11, 48)) { feedback.textContent = "Check rule ranges."; return; }
        editDraft(d => { Object.assign(d.rules, { maxRun: +run.value, rest: +rest.value, fair: fair.checked }); });
        feedback.textContent = "Rules saved.";
      })),
    make("h3", "Allowed adjustments before an OFF pair"), transitions,
    row(button("Save transitions", () => {
      history.change(model => {
        model.transitions[team] = pairs.filter((_, i) => transitionInputs[i].checked);
        draftFor(model, team, month).revision++;
      });
      render();
      feedback.textContent = "Team transitions saved.";
    })),
    row(button("Coverage matrix", () => coverageDialog()), button("Staff preferences", preferencesDialog)),
    make("h3", "Team shift catalog"),
    row(label("Edit", catalogEntry), label("Code", id), label("Type", kind), label("Start", start), label("End", end), label("Color", color),
      button("Save shift", () => {
        if (fixture) return;
        const code = id.value.trim().toUpperCase(), type = kind.value;
        if (!/^[A-Z][A-Z0-9]{0,7}$/.test(code) || (!catalogEntry.value && current.catalog.some(s => s.id === code)) ||
            (type === "off" && !catalogEntry.value) || (type === "work" && (!start.value || !end.value || start.value === end.value))) {
          feedback.textContent = "Enter a unique code and distinct start/end times for working shifts."; return;
        }
        history.change(model => {
          const catalog = model.catalogs[team];
          const value = { id: code, kind: type, start: type === "work" ? start.value : "", end: type === "work" ? end.value : "", color: color.value };
          const index = catalog.findIndex(s => s.id === code);
          if (index >= 0) catalog[index] = value; else catalog.push(value);
          draftFor(model, team, month).revision++;
        });
        render();
        rulesDialog();
        notify("Shift catalog updated.");
      }, fixture ? { disabled: "", title: "The source catalog is read-only" } : undefined)),
    feedback
  ]);
}

function returnToRosterEditor() {
  $("dialog").close();
  preview = false;
  group = "";
  selected.clear();
  anchor = "";
}

let savedSmartRevision;
function applySmartAdjustments(edit) {
  returnToRosterEditor();
  editDraft(edit);
  lastRecovery = history.current;
  $("undo-recovery").hidden = false;
  if (!autosave && saveDraft(false)) savedSmartRevision = history.current;
  if (autosave || savedSmartRevision === history.current) notify("Adjustments applied. Review or edit the roster, then preview it again.");
}

function smartAdjustmentsDialog() {
  if (worker) return notify("Wait for the current generation to finish.");
  const revision = history.current, scope = [team, month];
  const timeZone = team === "CSP" ? "Asia/Manila" : "Asia/Colombo";
  const stamp = new Intl.DateTimeFormat("en", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts();
  const today = liveMode ? ["year", "month", "day"].map(type => stamp.find(part => part.type === type).value).join("-") : "";
  const status = make("p", "Checking whole-month plans with current rules…", { role: "status" });
  const job = new Worker(new URL("./roster-generator.js", import.meta.url), { type: "module" });
  worker = job;
  const stop = () => { job.terminate(); if (worker === job) worker = null; };
  const active = () => revision === history.current && team === scope[0] && month === scope[1];
  $("dialog").addEventListener("close", stop, { once: true });
  openDialog("Smart Adjustments", [status, button("Cancel", () => { stop(); confirmDialog(); })]);
  job.onerror = () => { stop(); status.textContent = "Monthly optimization unavailable. Your draft was not changed."; };
  job.onmessage = ({ data }) => {
    if (worker !== job || !status.isConnected || !$("dialog").open) return stop();
    if (data.progress) { status.textContent = "Optimizing monthly patterns: " + (data.progress.profile || "checking coverage"); return; }
    stop();
    if (data.status === "error") { status.textContent = "Monthly optimization failed. Your draft was not changed."; return; }
    if (!active()) return notify("Draft changed. Recalculate adjustments.");
    const { before, plan, manualPlan, confirmed } = data;
    const reviewOperations = (candidate, back) => {
      const draft = structuredClone(current.draft);
      if (candidate) {
        if (!adjustmentPlan(current, candidate.cells, { today })) return notify("The candidate changed a protected assignment.");
        assignmentsFromGeneration(draft, candidate.cells);
        for (const change of candidate.changes.filter(c => c.manual && c.code)) draft.sources[change.key] = "manual";
      }
      const base = { ...current, draft };
      const relief = reliefOptions(base, today);
      const selectedDates = new Set(relief.map(entry => entry.date)), excluded = new Set();
      const panel = make("div"), projection = make("p", "", { role: "status" });
      const manual = candidate?.changes.filter(c => c.manual) || [];
      const manualAck = input("checkbox", "");
      let projected, required = [], selection;
      const apply = button("Approve & Apply All Adjustments", () => {
        if (!active() || !projected || apply.disabled) return;
        const verified = applyRequirementSelection(selection.trial, selection.selected, today, confirmed);
        if (!verified || editorValidation(verified.context).errors.length >= before.errors.length) return notify("Recalculate adjustments before approving.");
        const accepted = verified.context.draft;
        applySmartAdjustments(d => {
          if (candidate) {
            d.cells = accepted.cells;
            d.sources = accepted.sources;
          }
          d.relief = accepted.relief;
          d.operationalExceptions = accepted.operationalExceptions;
        });
      }, { class: "primary", disabled: "" });
      const refresh = () => {
        const moves = relief.filter(entry => selectedDates.has(entry.date)).flatMap(entry => entry.moves);
        const trial = reviewRelief(base, moves, today);
        required = trial ? requirementOptions(trial, today, confirmed) : [];
        const selected = required.filter(p => !excluded.has(p.id)).map(p => p.id);
        selection = { trial, selected };
        projected = trial && applyRequirementSelection(trial, selected, today, confirmed);
        const issues = projected && editorValidation(projected.context);
        const totals = projected && operationalAudit(projected.context);
        const bad = !projected || !active() || !selected.length && !moves.length ||
          issues.errors.length >= before.errors.length || manual.length && !manualAck.checked;
        apply.disabled = Boolean(bad);
        projection.textContent = !projected ? "This relief selection is no longer safe." :
          `Blocking issues: ${before.errors.length} → ${issues.errors.length}. Original minimum coverage: ${totals.original.met}/${totals.original.needed}. ` +
          `Coverage with selected exceptions: ${totals.effective.met}/${totals.effective.needed}.`;
        return issues;
      };
      const show = () => {
        const issues = refresh();
        const fields = required.map(p => {
          const check = input("checkbox", "");
          check.checked = !excluded.has(p.id);
          check.setAttribute("aria-label", `Include ${groupLabel(base, p.group)} ${p.date} ${p.shift} ${exceptionLabels[p.field]}`);
          check.dataset.exceptionId = p.id;
          check.onchange = () => {
            if (check.checked) excluded.delete(p.id); else excluded.add(p.id);
            show();
            panel.querySelector(`[data-exception-id="${CSS.escape(p.id)}"]`)?.focus();
          };
          return [check, groupLabel(base, p.group), p.date, exceptionShifts[p.field] || p.shift,
            exceptionLabels[p.field], p.current, p.approved, p.actual, p.reason];
        });
        panel.replaceChildren(...(fields.length ? [reportTable(["Include", "Group", "Date", "Shift", "Requirement", "Current", "Proposed", "Actual", "Reason"], fields)] :
          [make("p", "No remaining date-specific requirement exceptions to propose for this selection.")]),
          ...(issues?.errors.length ? [validationSummary(issues)] : []));
      };
      manualAck.onchange = () => refresh();
      const names = new Map(base.people.map(p => [p.id, p]));
      const reliefRows = relief.map(entry => {
        const check = input("checkbox", "");
        check.checked = true;
        check.setAttribute("aria-label", `Include coordinated relief on ${entry.date}`);
        check.onchange = () => { if (check.checked) selectedDates.add(entry.date); else selectedDates.delete(entry.date); show(); };
        return [check, entry.date, entry.moves.map(m => `${names.get(m.person).name}: ${groupLabel(base, names.get(m.person).group)} → ${groupLabel(base, m.to)} (${draft.cells[key(m.person, m.date)]})`).join("; "),
          entry.impact.map(item => `${groupLabel(base, item.group)} ${item.shift}: ${item.before} → ${item.after} (min ${item.minimum})`).join("; ")];
      });
      show();
      openDialog("Review Proposed Adjustments", [
        make("p", "Choose which date-specific adjustments to approve. Original requirements stay recorded; no scheduling rule or protected assignment is waived."),
        ...(reliefRows.length ? [make("h3", "Eligible relief staffing"), reportTable(["Include", "Date", "Staff and groups", "Actual coverage"], reliefRows)] : []),
        ...(manual.length ? [make("h3", "Manual assignment changes require separate approval"),
          reportTable(["Staff", "Date", "Before", "After"], manual.map(c => [c.staff, c.date, c.old || "—", c.code || "—"])),
          row(label("I approve these exact manual changes", manualAck))] : []),
        projection, row(apply, button("Back to Smart Adjustments", back), button("Back to Editor", () => { returnToRosterEditor(); render(); })), panel
      ]);
    };
    const explain = candidate => {
      const after = candidate || before;
      const content = [make("p", `Blocking issues: ${before.errors.length} → ${after.errors.length}. Warnings: ${before.warnings.length} → ${after.warnings.length}.`),
        make("p", `Assignments: ${after.metrics.assigned}/${after.metrics.expected}. Minimum coverage: ${before.metrics.met}/${before.metrics.needed} → ${after.metrics.met}/${after.metrics.needed}.`),
        make("p", `${new Set(after.changes.map(c => c.key.split("|")[0])).size} staff affected; ${after.changes.filter(c => !c.off).length} shift changes; ${after.changes.filter(c => c.off).length} OFF-day changes; ${after.protectedCount} protected assignments preserved.`)];
      if (!candidate) content.push(make("p", "No safe improvement found after bounded monthly search. The unchanged draft is shown below."));
      if (after.errors.length) content.push(make("p", confirmed.length ? "Confirmed conflicts are listed separately from remaining search results." :
        "Remaining blockers in the best tested plan do not prove impossibility."), validationSummary(after));
      if (confirmed.length && after.errors.length) {
        const evidence = make("details");
        evidence.append(make("summary", "Confirmed conflicts in the original settings"), ...confirmed.map(i =>
          make("p", [groupLabel(current, i.group), i.staff, i.date, i.end, i.shift, i.reason, i.current, i.available, i.action].filter(Boolean).join(" / "))));
        content.push(evidence);
      }
      if (candidate?.exceptions.length) content.push(make("h3", "Proposed date-specific OFF cap exceptions"),
        reportTable(["Group", "Date", "Current cap", "Proposed cap", "Reason"], candidate.exceptions.map(c => [c.group, c.date, c.old, c.code, c.reason])));
      if (candidate?.changes.length) {
        const changes = make("details");
        changes.append(make("summary", "Review assignment changes"), reportTable(["Staff", "Date", "Before", "After"],
          candidate.changes.filter(c => !c.manual).map(c => [c.staff, c.date, c.old || "—", c.code || "—"])));
        content.push(changes);
      }
      const actions = row();
      if (candidate && !candidate.exceptions.length) {
        const apply = button("Approve & Apply All", () => {
          if (!active()) return notify("Draft changed. Recalculate adjustments.");
          const checked = adjustmentPlan(current, candidate.cells, { today, demand: candidate.demand });
          if (!checked || checked.errors.length !== candidate.errors.length || checked.errors.length >= before.errors.length) {
            return notify("Adjustments no longer improve validation.");
          }
          applySmartAdjustments(d => {
            assignmentsFromGeneration(d, candidate.cells);
            for (const change of checked.changes.filter(c => c.manual && c.code)) d.sources[change.key] = "manual";
            d.demand = candidate.demand;
          });
        }, { class: "primary" });
        const manual = candidate.changes.filter(c => c.manual);
        if (manual.length) {
          const ack = input("checkbox", "");
          apply.disabled = true;
          ack.onchange = () => { apply.disabled = !ack.checked; };
          content.push(make("h3", "Manual assignment changes require separate approval"),
            reportTable(["Staff", "Date", "Before", "After"], manual.map(c => [c.staff, c.date, c.old || "—", c.code || "—"])),
            row(label("I approve these exact manual changes", ack)));
        }
        actions.append(apply);
      }
      if (after.errors.length || candidate?.exceptions.length) actions.append(button("Review Proposed Adjustments", () => reviewOperations(candidate, () => explain(candidate)), { class: "primary" }));
      if (manualPlan && candidate !== manualPlan) actions.append(button("Review alternative with manual changes", () => explain(manualPlan)));
      if (candidate && candidate === manualPlan) actions.append(button("Keep manual assignments", () => explain(plan)));
      actions.append(button("Back to review", confirmDialog), button("Back to Editor", () => { returnToRosterEditor(); render(); }));
      openDialog("Smart Adjustments", [...content, actions]);
    };
    if (!plan || plan.exceptions.length) reviewOperations(plan, () => explain(plan));
    else explain(plan);
  };
  job.postMessage({ mode: "smart-adjustments", context: current, options: { today, strategy: $("generation").value } });
}

const leaveReminder = "Please check the Future_Leave_Requests tab in the Staff Schedule & Leave Management spreadsheet and ensure all approved leave requests for the selected month are included in the roster.";
const finalRosterAcknowledgment = "I have reviewed the remaining roster warnings and approve the current roster.";

function advisorySection(title, items, expanded = false) {
  if (!items.length) return [];
  const details = make("details"), list = make("ul");
  details.open = expanded;
  list.append(...items.map(issue => make("li", issue.label)));
  details.append(make("summary", `${title} (${items.length})`), list);
  return [details];
}

function finalCsvDialog(issues) {
  const revision = history.current, scope = [team, month];
  const acknowledgement = input("checkbox", ""), approve = input("checkbox", ""), status = make("p", "", { role: "status" });
  const integrity = issues.errors.filter(csvDataIssue), operational = issues.errors.filter(issue => !csvDataIssue(issue));
  let file, exportError = "";
  if (!integrity.length) {
    try { file = scheduleCsv(current); }
    catch (error) { exportError = error.message; }
  }
  const unassigned = integrity.filter(issue => issue.type === "missing").length;
  const entries = current.people.length * current.dates.length;
  const serious = operational.filter(issue => /\brest\b|consecutive work|working time|work streak/i.test(issue.label));
  const advisory = operational.filter(issue => !serious.includes(issue));
  const audit = operationalAudit(current);
  const checked = () => Boolean(file && acknowledgement.checked && approve.checked);
  const dashboard = make("a", "Open Admin Dashboard", { href: "admin.html", target: "_blank", rel: "noopener" });
  dashboard.hidden = true;
  const download = button("Download Schedule CSV", () => {
    if (!checked() || revision !== history.current || team !== scope[0] || month !== scope[1]) return;
    try {
      downloadScheduleCsv(scheduleCsv(current));
      status.textContent = "Schedule CSV downloaded successfully. Go to Admin Dashboard → Upload Schedule to upload the file to the main schedule database.";
      dashboard.hidden = false;
    } catch (error) { status.textContent = "Export failed: " + error.message; }
  }, { class: "primary", disabled: "" });
  acknowledgement.onchange = approve.onchange = () => { download.disabled = !checked(); };
  const warnings = operational.length + issues.warnings.length;
  openDialog("Final Roster Confirmation", [
    make("p", `${team} · ${month} · Total staff: ${current.people.length} · Total roster entries: ${entries}`),
    make("p", `Assigned: ${entries - unassigned}/${entries} · Unassigned: ${unassigned}`),
    ...operationalAuditContent(current, audit, true),
    make("p", `Unmet operational requirements: ${operational.length} · Total roster warnings: ${warnings}`),
    make("p", file ? "CSV data integrity: Valid" : `CSV data integrity: Export blocked (${integrity.length + Number(Boolean(exportError))})`),
    ...(file ? [] : advisorySection("CSV data integrity errors", integrity, true)),
    ...(exportError ? [make("p", exportError)] : []),
    ...advisorySection("Rest and working-time warnings", serious, true),
    ...advisorySection("Other unmet scheduling requirements", advisory),
    ...advisorySection("Other roster warnings", issues.warnings),
    make("p", leaveReminder), row(label("I acknowledge the reminder", acknowledgement)),
    row(label(finalRosterAcknowledgment, approve)),
    row(download, button("Back to Editor", () => { returnToRosterEditor(); render(); })),
    status, dashboard,
    ...(!issues.errors.length ? [] : [row(button("Calculate Smart Adjustments", smartAdjustmentsDialog))]),
    ...(Object.keys(current.draft.relief || {}).length ? [make("p", "Date-specific relief stays in the draft; schedule upload stores shifts, not temporary groups.")] : [])
  ]);
}

function confirmDialog() {
  const issues = editorValidation(current);
  if (finalCsvMode) return finalCsvDialog(issues);
  if (issues.errors.length) {
    const reasons = validationSummary({ errors: issues.errors, warnings: [] }, false);
    for (const section of reasons.querySelectorAll("details")) section.open = true;
    openDialog("Review confirmation", [
      make("p", "Publishing is blocked until these mandatory issues are resolved."),
      reasons,
      ...(issues.warnings.length ? [make("h3", "Non-blocking warnings"), validationSummary({ errors: [], warnings: issues.warnings }, false)] : []),
      row(button("Calculate Smart Adjustments", smartAdjustmentsDialog, { class: "primary" }), button("Back to editor", () => { $("dialog").close(); preview = false; render(); }))
    ]);
    return;
  }
  const revision = history.current;
  const hasRelief = Object.keys(current.draft.relief || {}).length > 0;
  const acknowledgement = input("checkbox", "");
  const accept = button("Save simulated snapshot", () => {
    if (!acknowledgement.checked || issues.errors.length || revision !== history.current) return;
    const record = snapshot(current);
    history.change(model => { model.snapshots.push(record); });
    $("dialog").close();
    render();
    notify("Simulated snapshot created. Save draft to keep it in this browser.");
  }, { disabled: "" });
  acknowledgement.onchange = () => { accept.disabled = !acknowledgement.checked || Boolean(issues.errors.length); };
  openDialog(publishLive && !hasRelief ? "Final roster confirmation" : "Simulated final confirmation", [
    make("p", publishFixture ? "This can publish to the local fixture only. No production writes." :
      publishLive ? "Review the exact schedule changes before publishing." : "Production publishing is unavailable in prototype mode."),
    make("p", leaveReminder),
    ...(hasRelief ? [make("p", "Date-specific relief is draft planning only. The schedule publishing format cannot carry group relief.")] : []),
    ...(!hasRelief && (publishFixture || publishLive) ? [row(button(publishFixture ? "Review simulated publish" : "Review schedule changes",
      () => publishRosterDialog(revision), { class: "primary" }))] : []),
    row(label("I acknowledge the reminder", acknowledgement)),
    ...(issues.warnings.some(issue => issue.type === "boundary")
      ? [make("p", "Month-boundary data is incomplete. OFF is provisional where adjacent dates are unknown; no adjacent schedule will be written.", { class: "warning" })] : []),
    ...(!publishLive ? [row(accept)] : []),
    ...(issues.warnings.length ? [(() => {
      const warnings = make("details", "", { class: "diagnostic-list" });
      warnings.append(make("summary", "Review " + issues.warnings.length + " non-blocking warnings"), validationSummary(issues, false));
      return warnings;
    })()] : [])
  ]);
}

async function publishRosterDialog(revision) {
  if (!(publishFixture || publishLive) || revision !== history.current || Object.keys(current.draft.relief || {}).length) return;
  const scope = { team, month };
  const status = make("p", publishLive ? "Validating reviewed roster..." : "Validating fixture draft...", { role: "status" });
  const request = async body => {
    if (publishLive) return new Promise((resolve, reject) => {
      const channel = new MessageChannel();
      const finish = (error, data) => {
        clearTimeout(deadline);
        channel.port1.close();
        if (error) reject(error); else resolve(data);
      };
      const deadline = setTimeout(() => finish(Error("Publishing response unavailable.")), 14000);
      channel.port1.onmessage = ({ data }) => finish(data?.networkError ? Error("Publishing response unavailable.") : null, data);
      window.parent.postMessage({ type: "roster-editor-publish", body: { ...scope, ...body } }, location.origin, [channel.port2]);
    });
    const response = await fetch("./roster-fixture/publish", {
      method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin",
      signal: AbortSignal.timeout(8000), body: JSON.stringify({ ...scope, ...body })
    });
    return response.json();
  };
  const stillOpen = () => status.isConnected && $("dialog").open && revision === history.current && team === scope.team && month === scope.month;
  openDialog(publishFixture ? "Review simulated publish" : "Review schedule changes", [status]);
  const records = current.people.flatMap(person => current.dates.map(date => ({
    staffId: person.id, date, shift: current.draft.cells[key(person.id, date)]
  })));
  try {
    const reviewed = { records, sourceRevision: fixture.revision, configuration: fixtureTools.publicationConfiguration(current) };
    const result = await request({ action: "preview", ...reviewed });
    if (!stillOpen()) return;
    if (!result.ok) {
      status.textContent = result.message || "Publishing is unavailable. Check the release flags and verified write window.";
      status.after(...(result.conflicts || []).map(conflict => make("p", conflict)));
      if (publishLive && result.message?.includes("requires Super Admin approval")) {
        const start = button("Review for Super Admin Approval", async () => {
          start.disabled = true;
          try {
            const review = await request({ action: "review", ...reviewed });
            if (!stillOpen()) return;
            if (!review.ok) {
              status.textContent = review.message || "Review is unavailable.";
              status.after(...(review.conflicts || []).map(conflict => make("p", conflict)));
              return;
            }
            const { counts, exceptions } = review;
            const details = make("details");
            details.append(make("summary", "Exact configuration to approve"), make("pre", JSON.stringify(reviewed.configuration, null, 2)));
            const confirm = button("Approve Exact Roster", async () => {
              if (!stillOpen() || confirm.disabled) return;
              confirm.disabled = true;
              try {
                const approved = await request({ action: "approve", ...reviewed, id: review.id, ticket: review.ticket, acknowledged: true });
                if (!stillOpen()) return;
                if (approved.approved === true) return publishRosterDialog(revision);
                status.textContent = approved.message || "Approval could not be verified. Review again.";
              } catch { if (stillOpen()) status.textContent = "Approval outcome unknown. Reopen the review to check."; }
            }, { class: "primary" });
            openDialog("Approve exact roster", [status, make("p", counts.new + " new / " + counts.updated + " updated / " + counts.unchanged + " unchanged."),
              ...(exceptions.offCaps.length ? [reportTable(["Group", "Date", "Inherited OFF cap", "Reviewed OFF cap"],
                exceptions.offCaps.map(r => [r.group, r.date, r.before ?? "None", r.after ?? "None"]))] : []),
              ...(exceptions.opening.length ? [reportTable(["Staff ID", "Opening week start", "Opening week end"],
                exceptions.opening.map(r => [r.staffId, r.weekStart, r.weekEnd]))] : []),
              details, row(confirm, button("Back", confirmDialog))]);
          } catch { if (stillOpen()) status.textContent = "Approval review unavailable. Try again."; }
          finally { start.disabled = false; }
        });
        status.after(start);
      }
      return;
    }
    const acknowledgement = input("checkbox", "");
    const counts = result.counts;
    status.textContent = counts.new + " new / " + counts.updated + " updated / " + counts.unchanged + " unchanged / " +
      counts.conflicting + " conflicting." + (publishFixture ? " No production writes." : "");
    const receipt = make("p", "", { role: "status" });
    const guidance = make("p", "", { class: "muted" });
    const show = response => {
      receipt.textContent = response.state === "verified" ? (publishFixture ? "Simulated schedule write verified." : "Schedule write verified.") :
        response.state === "not-written" ? "Reconciled: no rows were written." :
        response.state === "uncertain" ? "Write outcome is uncertain." :
        response.message || "Write not verified. Check operation status before trying again.";
      if (typeof response.canRecover === "boolean") recovery.hidden = !response.canRecover;
      if (["verified", "not-written", "rolled-back"].includes(response.state)) {
        recovery.hidden = true;
        guidance.textContent = "No recovery is required.";
      } else if (response.canRecover === true) {
        guidance.textContent = "Reconcile the recorded operation without submitting another write.";
      } else if (response.state === "uncertain") {
        guidance.textContent = "Do not resubmit. A Super Admin must review the uncertain operation.";
      }
    };
    const inspect = async (body, fallback, progress) => {
      if (check.disabled || !stillOpen()) return;
      check.disabled = recovery.disabled = true;
      if (progress) receipt.textContent = progress;
      try {
        const response = await request({ ...body, id: result.id });
        if (stillOpen()) show(response);
      } catch { if (stillOpen()) receipt.textContent = fallback; }
      finally { check.disabled = recovery.disabled = false; }
    };
    const check = button("Check Operation Status", () => inspect({ action: "status" }, "Status unavailable. Do not resubmit."));
    const recovery = button("Reconcile Uncertain Write", () => inspect({ action: "recover" }, "Reconciliation unavailable. Keep publishing paused."));
    const confirm = button(publishLive ? "Publish Final Roster" : "Publish Final Schedule", async () => {
      if (!stillOpen() || !acknowledgement.checked || confirm.disabled) return;
      confirm.disabled = acknowledgement.disabled = true;
      check.hidden = false;
      await inspect({ action: "commit", acknowledged: true, ...(publishLive ? { ...reviewed, ticket: result.ticket } : {}) },
        "Write outcome unknown. Check operation status; do not resubmit.", publishFixture ? "Publishing to the local fixture..." : "Publishing reviewed schedule...");
    }, { disabled: "", class: "primary" });
    check.hidden = recovery.hidden = true;
    acknowledgement.onchange = () => { confirm.disabled = !acknowledgement.checked; };
    const changes = make("details");
    changes.append(make("summary", "Show changed rows"), reportTable(["Staff ID", "Date", "Before", "After"],
      result.changes.map(({ before, after }) => [after.staff_id, after.schedule_date, before?.code || "-", after.shift_code])));
    status.after(make("p", "Please check the Future_Leave_Requests tab in the Staff Schedule & Leave Management spreadsheet and ensure all approved leave requests for the selected month are included in the roster."),
      row(label("I verified the leave requests", acknowledgement), confirm), row(check, recovery), receipt, guidance,
      ...(publishLive ? [make("p", "Operation ID: " + result.id, { class: "muted" })] : []), changes);
  } catch {
    if (stillOpen()) status.textContent = "Fixture publish preview unavailable.";
  }
}

function reportTable(headers, values) {
  const table = make("table"), wrapper = make("div", "", { class: "dialog-table report-table" });
  const head = table.createTHead().insertRow();
  headers.forEach(name => head.append(make("th", name, { scope: "col" })));
  const body = table.createTBody();
  for (const valuesRow of values) {
    const tr = body.insertRow();
    for (const value of valuesRow) {
      const cell = tr.insertCell();
      if (value instanceof Node) cell.append(value);
      else cell.textContent = String(value);
    }
  }
  wrapper.append(table);
  return wrapper;
}

function operationalAuditContent(context, audit, includeOriginal = false) {
  if (!includeOriginal && !Object.keys(context.draft.operationalExceptions || {}).length) return [];
  const { original, effective, reasons } = audit || operationalAudit(context);
  if (!reasons.length) return [make("p", `Original minimum coverage: ${original.met}/${original.needed}.`)];
  const details = make("details");
  details.append(make("summary", `Approved coverage exceptions (${reasons.length})`),
    reportTable(["Group", "Date", "Shift", "Requirement", "Original", "Approved", "Actual now", "Reason", "Approved at", "Status"],
      reasons.map(item => [groupLabel(context, item.group), item.date, exceptionShifts[item.field] || item.shift,
        exceptionLabels[item.field], item.original, item.approved, item.actualNow, item.reason, item.at,
        item.active ? "Active" : "Inactive: requirement changed"])));
  return [make("p", `Original minimum coverage: ${original.met}/${original.needed}. Coverage with approved exceptions: ${effective.met}/${effective.needed}.`), details];
}
const countPass = day => day.shifts.every(s => s.count >= s.min && (s.max === null || s.count <= s.max));
const targetRatio = day => day.shifts.reduce((sum, s) => sum + Math.min(s.count, s.target), 0) + "/" +
  day.shifts.reduce((sum, s) => sum + s.target, 0);
function renderReport(report, issues) {
  $("results").hidden = false;
  const groupNames = new Map(groupPairs(current));
  const combined = current.dates.map(date => {
    const days = report.daily.filter(d => d.date === date);
    return { date, name: "Combined", available: days.reduce((n, d) => n + d.available, 0),
      shifts: days.flatMap(d => d.shifts), working: days.reduce((n, d) => n + d.working, 0), off: days.reduce((n, d) => n + d.off, 0),
      cap: days.reduce((n, d) => n + d.cap, 0), shortfall: days.reduce((n, d) => n + d.shortfall, 0),
      counts: Object.fromEntries(current.catalog.map(s => [s.id, days.reduce((sum, d) => sum + (d.counts[s.id] || 0), 0)])) };
  });
  $("result-report").replaceChildren(
    ...operationalAuditContent(current),
    make("p", report.staff.filter(p => p.work || p.off || p.leave).length + " staff / " + report.dates +
      " dates scheduled / " + report.working + " working shifts / " + report.missing + " unassigned"),
    make("p", issues.errors.length + " blocking / " + issues.warnings.length + " warnings / " +
      issues.errors.filter(e => e.type === "leave").length + " leave conflicts / " +
      issues.errors.filter(e => e.type === "lock").length + " lock conflicts"),
    make("p", "PM coverage: " + report.pmPercent.toFixed(1) + "% (" + report.pm + "/" + report.working +
      " working assignments). Preferences matched: " + report.preferenceHits + "/" + report.preferenceTotal + "."),
    make("p", "Paired OFF: " + report.offCompliant + "/" + report.offWeeks + " confirmed calendar weeks / " +
      report.offProvisional + "/" + report.offProvisionalWeeks + " provisional split weeks with possible OFF pairs / " +
      report.excessOff + " excess OFF / " + report.cycleTransitions + " in-cycle shift adjustments."),
    make("p", Object.entries(report.distribution).map(([code, n]) => code + " " + n).join(" / ")),
    reportTable(["Staff", "Group", "Work", "OFF", "AL", "SL", "UL", "Shift totals", "Paired weeks", "Max work streak", "Transitions", "Preferences"],
      report.staff.map(p => [p.name, groupNames.get(p.group), p.work, p.off, p.mix.AL || 0, p.mix.SL || 0, p.mix.UL || 0,
        workShifts().map(s => s.id + " " + (p.mix[s.id] || 0)).join(" / "), p.compliant + "/" + p.weeks,
        p.maxStreak, p.transitions, p.preferred + "/" + p.opportunities])),
    make("h3", "Daily coverage"),
    reportTable(["Group", "Date", ...workShifts().map(s => s.id), "Work", "OFF / capacity", "AL", "SL", "UL", "Shortfall", "Target met"],
      [...combined, ...report.daily].map(day => [day.name, day.date, ...workShifts().map(s => day.counts[s.id] || 0),
        day.working, day.off + "/" + day.cap, day.counts.AL || 0, day.counts.SL || 0, day.counts.UL || 0,
        day.shortfall, targetRatio(day)]))
  );
}
const percent = n => n.toFixed(1) + "%";
const metricLine = m => percent(m.completion) + " assigned / " + percent(m.coverage) + " minimum coverage / " +
  m.met + "/" + m.needed + " required slots met / " + m.shortfall + " short / " + m.excess + " over caps / " + m.blockers + " blockers";
const recoveryMetrics = m => metricLine(m) + " / OFF " + m.paired + "/" + m.windows + " confirmed, " +
  m.provisional + "/" + m.provisionalWeeks + " provisional" +
  " / Leave " + m.leaveMet + "/" + m.leaveTotal + " / PM " + m.pm + "/" + m.work;
const coverageChanges = item => (item.changes || [item]).filter(c =>
  c.rule || ["min", "max", "target"].includes(c.field)).map(c => [c.group, c.date, c.shift].join("|"));
const overlapsCoverage = (a, b) => coverageChanges(a).some(cell => coverageChanges(b).includes(cell));
function coverageChangeTable(item) {
  const changes = make("details");
  changes.append(make("summary", item.changes.length + " exact-date coverage changes"),
    reportTable(["Group", "Date", "Shift", "Previous target / cap", "Proposed target / cap"], item.changes.map(c => [
      groupLabel(current, c.group), c.date, c.shift, c.previous.target + " / " + c.previous.max,
      c.rule.target + " / " + (c.rule.max ?? "Unlimited")
    ])));
  return changes;
}
let lastRecovery;
function undoRecovery() {
  if (!lastRecovery || history.current !== lastRecovery) return notify("Use draft Undo for later changes first.");
  const persistUndo = !autosave && history.current === savedSmartRevision;
  history.undo();
  lastRecovery = null;
  render();
  $("dialog").close();
  if (persistUndo && !saveDraft(false)) return;
  notify("Restored the draft before recovery.");
}

function recommendationPanel(flow, guard) {
  const { result, options } = flow, best = result.candidates?.[0], selected = [];
  const names = new Map(groupPairs(current));
  const alternatives = make("details"), list = make("div", "", { class: "recommendation-list" });
  const stats = (item, name) => [name, item.impact?.outcome || "Not tested",
    ...(item.impact ? [recoveryMetrics(item.impact.before), recoveryMetrics(item.impact.after)] : ["-", "-"])];
  const test = (items) => {
    if (!guard()) return notify("Draft changed. Generate again.");
    if (!items.length) return;
    $("dialog").close();
    launchGeneration({ ...options, retry: true }, items, result.suggestions, best?.metrics, null, flow);
  };
  const staffing = staffingPreflight(current, options);
  const allocations = staffing.moves.length ? staffing.unassigned.filter(person => !current.conflicts.includes(person.id)).map(person => {
    const control = choose([["", "Keep unassigned"], ...staffing.empty.map(g => [g.id, g.name])], "");
    control.setAttribute("aria-label", person.name + " (" + person.id + ")");
    return { person, control };
  }) : [];
  const testAllocation = button("Test Staff Allocation", () => {
    const moves = allocations.filter(row => row.control.value).map(row => ({ person: row.person.id, group: row.control.value }));
    if (!moves.length) return;
    test([{ id: "staff-allocation", title: "Staff allocation for " + month, moves }]);
  });
  const updateAllocation = () => { testAllocation.disabled = !allocations.some(row => row.control.value); };
  allocations.forEach(row => { row.control.onchange = updateAllocation; });
  updateAllocation();
  const auto = (result.suggestions || []).find(item => item.id === "optimize-caps" && item.impact.outcome !== "No improvement alone") ||
    (result.suggestions || []).find(item => item.id === "flexible-caps" && item.impact.outcome !== "No improvement alone");
  const autoButton = button("Auto Optimize Coverage", () => test([auto]), { class: "primary" });
  const relief = best?.metrics.shortages.length && !options.group && !options.people ?
    current.people.filter(p => p.group !== "unassigned" && !current.conflicts.includes(p.id)).flatMap(person => {
      const targets = reliefTargets(current, best, person, options);
      if (!targets.length) return [];
      const control = choose([["", "Keep in " + groupLabel(current, person.group)], ...targets.map(g => [g.id, g.name])], "");
      control.setAttribute("aria-label", "Month-only relief: " + person.name);
      return [{ person, control }];
    }) : [];
  const testButton = button("Test Selected Recommendations", () => {
    const moves = relief.filter(r => r.control.value).map(r => ({ person: r.person.id, from: r.person.group, group: r.control.value }));
    const proposals = selected.filter(entry => entry.control.checked).map(entry => entry.item);
    if (moves.length) proposals.push({ id: "month-relief", title: "Month-only relief transfers", moves });
    test(proposals);
  });
  const updateTest = () => { testButton.disabled = !selected.some(entry => entry.control.checked) && !relief.some(r => r.control.value); };
  relief.forEach(r => { r.control.onchange = updateTest; });
  autoButton.disabled = !auto;
  testButton.disabled = true;
  for (const item of result.suggestions || []) {
    const control = input("checkbox", "");
    const name = item.title || [groupLabel(current, item.group), item.staff, item.date, item.shift,
      item.current + " to " + item.proposed].filter(Boolean).join(" / ");
    control.onchange = () => {
      if (control.checked) for (const entry of selected) if (entry.control !== control && overlapsCoverage(item, entry.item)) entry.control.checked = false;
      updateTest();
    };
    selected.push({ item, control, name });
    const section = make("section", "", { class: "recommendation-item" });
    section.append(row(label(name, control)), make("p", item.effect));
    if (item.impact) section.append(make("p", item.impact.outcome + ". Before: " + recoveryMetrics(item.impact.before) +
      ". After: " + recoveryMetrics(item.impact.after) + "."));
    if (item.changes) section.append(coverageChangeTable(item));
    if (item.releaseOff) section.append(make("p", "Dates: " + item.releaseOff.map(k => k.split("|")[1]).join(", ")));
    list.append(section);
  }
  alternatives.append(make("summary", "Tested recovery alternatives"),
    reportTable(["Alternative", "Outcome", "Before", "After"], selected.map(({ item, name }) => stats(item, name))));
  const edit = button("Edit Coverage Settings", () => {
    const first = best?.metrics?.overflow.find(row => row.shift !== "OFF") || best?.metrics?.shortages[0];
    coverageDialog(first?.group || options.group, first?.date || "*");
  });
  const pending = button("Apply Changes & Regenerate", () => {}, { disabled: "", title: "A verified trial is required" });
  const undo = button("Undo Applied Changes", undoRecovery);
  undo.disabled = !lastRecovery || history.current !== lastRecovery;
  const packageNote = list.childElementCount ?
    make("p", "Compatible adjustments can be tested together. Nothing is applied without approval.") : null;
  const improved = selected.some(entry => entry.item.impact && entry.item.impact.outcome !== "No improvement alone");
  const solved = selected.some(entry => entry.item.impact?.outcome === "Resolves in this trial");
  const compare = button("Compare Alternatives", () => {
    alternatives.open = !alternatives.open;
    if (alternatives.open) alternatives.scrollIntoView({ block: "nearest" });
  });
  compare.disabled = !selected.length;
  return [
    make("h3", "Main Constraint Conflicts"),
    make("p", (result.issues || []).find(i => i.code === "weekly-work-capacity")?.reason ||
      (result.issues || []).find(i => i.certainty === "Confirmed")?.reason || "No proven contradiction. The best generated plan still has blockers."),
    ...((result.issues || []).some(i => i.code === "weekly-work-capacity") ? [make("p", (() => {
      const i = result.issues.find(x => x.code === "weekly-work-capacity");
      return [names.get(i.group), i.date + " to " + i.end, i.current, i.available].join(" / ");
    })())] : []),
    make("h3", "Recommended Adjustments"),
    ...(staffing.empty.length ? [
      make("p", "Review staffing before reducing coverage. " + staffing.empty.map(g => g.name + ": 0 staff, " + g.slots + " required slots").join(" / ") +
        ". " + staffing.unassigned.length + " unassigned staff in this scope."),
      row(button("Review Brand Groups", groupsDialog), button("Review Coverage Settings", () => coverageDialog(staffing.empty[0].id))),
      ...(allocations.length ? [
        ...allocations.map(({ person, control }) => row(label(person.name + " (" + person.id + ")", control))),
        row(button("Suggest Coordinated Allocation", () => {
          for (const { person, control } of allocations) control.value = staffing.moves.find(move => move.person === person.id)?.group || "";
          updateAllocation();
        }), testAllocation),
        make("p", "Test one transfer or several together. Nothing changes until approval; transfers apply to this month only.")
      ] : [])
    ] : []),
    ...(relief.length ? [make("h3", "Test Month-only Relief"),
      make("p", "These staff are eligible for at least one shortage. The full-month trial must show that the donor group loses no required coverage. Permanent brand assignments are unchanged."),
      ...relief.map(({ person, control }) => row(label(person.name + " / " + groupLabel(current, person.group), control)))] : []),
    row(autoButton, testButton, compare, edit),
    ...(!improved && !staffing.empty.length ? [make("p", "No tested change improved this plan. Review staff eligibility, retained assignments and required coverage. Temporary transfers can be reviewed in Brand groups."),
      row(button("Review Brand Groups", groupsDialog), button("Review Staff Eligibility", () => preferencesDialog()))] : []),
    ...(improved && !solved ? [make("p", "Some trials improved coverage, but none cleared all blockers. Review the remaining conflicts before changing requirements.")] : []),
    ...(packageNote ? [packageNote, list, alternatives] : []),
    row(pending, undo)
  ];
}

function reliefTables(source, moves, plan, cells) {
  const names = new Map(groupPairs(source));
  const people = new Map(source.people.map(p => [p.id, p]));
  return [
    reportTable(["Staff", "Date", "Original group", "Temporary group", "Shift"], moves.map(({ person, date, to }) => [
      people.get(person).name, date, names.get(people.get(person).group), to ? names.get(to) : "Return to original group", cells[key(person, date)]
    ])),
    ...(plan.changed?.length ? [reportTable(["Coverage group", "Date", "Shift", "Before", "After", "Minimum", "Maximum"],
      plan.changed.map(r => [names.get(r.group), r.date, r.shift, r.before, r.after, r.minimum, r.maximum ?? "-"]))] : [])
  ];
}

function reviewDateRelief(source, moves, plan, cells, apply, back, caption = "Apply Date-Specific Relief") {
  openDialog("Review date-specific relief", [
    ...reliefTables(source, moves, plan, cells),
    ...(plan.error ? [make("p", plan.error)] : plan.violations.length ?
      [make("p", "Blocked: this change would create or worsen a coverage minimum or cap violation.")] :
      [make("p", "Monthly and permanent group assignments will not change.")]),
    row(button("Back", back), ...(!plan.error && !plan.violations.length ?
      [button(caption, apply, { class: "primary" })] : []))
  ]);
}

function editDateRelief() {
  if (preview || selected.size !== 1) return;
  const source = current, revision = history.current, k = [...selected][0], [id, date] = k.split("|");
  const person = source.people.find(p => p.id === id), code = source.draft.cells[k], entry = source.draft.relief[k];
  if (!person) return;
  const options = source.groups.filter(g => g.id !== entry?.to &&
    validRelief(source, person, date, { from: person.group, to: g.id, shift: code }, code)).map(g => [g.id, g.name]);
  if (entry) options.unshift(["", "Remove relief / return to original group"]);
  const allowed = !isManualLock(source, id, date) && options.length > 0;
  const target = choose(options, options[0]?.[0]);
  openDialog("Date-specific relief", [make("p", person.name + " / " + date + " / " + (code || "Unassigned")),
    ...(allowed ? [label("Coverage group", target)] : [make("p", "Select an unlocked, eligible working shift with an available destination group.")]),
    row(button("Cancel", () => $("dialog").close()), ...(allowed ? [button("Review relief", () => {
      const moves = [{ person: id, date, to: target.value }], plan = reliefTrial(source, moves);
      reviewDateRelief(source, moves, plan, source.draft.cells, () => {
        if (revision !== history.current || current !== source || preview) return notify("Draft changed. Review relief again.");
        editDraft(d => { d.relief = plan.context.draft.relief; });
        $("dialog").close();
        notify("Date-specific relief " + (moves[0].to ? "applied." : "removed."));
      }, editDateRelief);
    }, { class: "primary" })] : []))
  ]);
}

// A provisional draft is editable, not a confirmed schedule. Never import replay data
// or trial settings through this path; retain protected cells and other staff rows.
function provisionalCells(candidate) {
  const cells = { ...current.draft.cells };
  const scope = new Set(candidate.scopePeople || []);
  for (const person of current.people) {
    if (!scope.has(person.id)) continue;
    for (const date of current.dates) {
      const k = key(person.id, date), code = candidate.cells[k];
      if (current.leave[k]) { cells[k] = current.leave[k]; continue; }
      if (isLocked(current, person.id, date) || current.draft.sources?.[k] === "manual" || !code) continue;
      const shift = current.catalog.find(s => s.id === code);
      if (!shift || !eligible(staffRules(current, person.id), shift)) continue;
      if (shift.kind === "work" && !coverageRule(current, coverageGroup(current, person, date, candidate.cells), date, code).enabled) continue;
      cells[k] = code;
    }
  }
  return cells;
}
function applyProvisional(candidate, guard) {
  if (!guard()) return notify("Draft changed. Generate candidates again.");
  const cells = provisionalCells(candidate);
  $("dialog").close();
  showReport = true;
  editDraft(d => assignmentsFromGeneration(d, cells));
  lastRecovery = history.current;
  $("undo-recovery").hidden = false;
  $("results").open = true;
  notify("Roster applied to draft. Review remaining conflicts and edit the calendar before final confirmation.");
}

function reviewCandidates(candidates, guard, trial, detail = {}) {
  const source = trial?.context || current;
  const pick = choose(candidates.map((c, i) => [String(i), c.profile || "Candidate " + (i + 1)]), "0");
  const selectedPreview = make("div");
  const compare = reportTable(["Candidate", "Status", "Complete", "Minimum coverage", "Paired weeks", "PM share",
    "Workdays spread", "Blockers"], candidates.map((c, i) => {
    const people = c.report.staff.filter(p => c.scopePeople.includes(p.id));
    const daily = c.report.daily.filter(d => c.scopeGroups.includes(d.group));
    if (c.metrics) {
      const m = c.metrics;
      return [c.profile, c.status === "feasible" ? "Feasible" : "Provisional", percent(m.completion), percent(m.coverage),
        m.paired + "/" + m.windows, m.pm + "/" + m.work, m.fairness, m.blockers];
    }
    return [i + 1, "Feasible", "100%",
      daily.filter(d => countPass(d) && !d.shortfall && d.off <= (d.demand.maxOff ?? Infinity)).length + "/" + daily.length,
      people.reduce((n, p) => n + p.compliant, 0) + "/" + people.reduce((n, p) => n + p.weeks, 0),
      percent(c.report.pmPercent), Math.max(...people.map(p => p.work)) - Math.min(...people.map(p => p.work)), 0];
  }));
  const apply = button("", () => {
    const result = candidates[Number(pick.value)];
    const review = recoveryValidation(current, detail.baseline, source, result);
    const partial = result.status !== "feasible";
    if (detail.readOnly || !review.safe || partial && (!detail.approval || !(review.improved || trial && review.nonWorsening))) return;
    if (!guard()) { $("dialog").close(); notify("Draft changed. Generate candidates again."); return; }
    showReport = true;
    history.change(model => {
      if (trial?.allocations?.length && !trial.allocations.every(move => transferMany(model, [move.person], move.group, month, true))) {
        throw new Error("Staff allocation no longer valid.");
      }
      const d = draftFor(model, team, month);
      const before = JSON.stringify(d);
      if (trial) {
        d.coverage = trial.context.draft.coverage;
        d.demand = trial.context.draft.demand;
        d.preferences = trial.context.draft.preferences;
      }
      assignmentsFromGeneration(d, result.cells);
      if (trial?.dateRelief) d.relief = trial.context.draft.relief;
      if (trial?.allocations?.length || JSON.stringify(d) !== before) d.revision++;
    });
    $("dialog").close();
    render();
    $("results").open = true;
    notify("Generated " + result.selectedCount + " staff assignments; review " + result.warnings.length + " warnings.");
    if (detail.approval) {
      lastRecovery = history.current;
      $("undo-recovery").hidden = false;
      openDialog(partial ? "Partial improvement applied" : trial?.dateRelief ? "Date-specific relief applied" :
        trial?.allocations?.length ? "Staff allocation applied" : "Coverage changes applied", [
        make("p", "Full-month blockers: " + (review.before ?? "not measured") + " before / " + review.after + " after. " +
          (review.after ? "Final confirmation remains blocked." : "No mandatory conflicts remain.")),
        row(button("Continue Editing", () => $("dialog").close()), button("Undo Applied Changes", undoRecovery)),
        ...(review.after ? [validationSummary(validate(current))] : [])
      ]);
    }
  }, { class: "primary" });
  const openProvisional = button("Open Provisional in Editor", () => {
    const candidate = candidates[Number(pick.value)];
    if (!detail.recovery || trial || candidate.status !== "provisional") return;
    applyProvisional(candidate, guard);
  });
  const dateRelief = button("Test Date-Specific Relief", () => {
    const result = candidates[Number(pick.value)];
    const back = () => reviewCandidates(candidates, guard, trial, detail);
    if (!guard()) return notify("Draft changed. Generate candidates again.");
    const protection = source.groups.map(g => ({ ...g, control: input("checkbox", "") }));
    const test = () => {
      if (!guard()) return notify("Draft changed. Generate candidates again.");
      const protectedGroups = protection.filter(g => g.control.checked).map(g => g.id);
      const plan = recommendRelief(source, result.cells, { protectedGroups });
      if (!plan) return openDialog("Date-specific relief", [
        make("p", "No eligible date-specific moves improve mandatory coverage without creating or worsening another violation."),
        row(button("Back to candidates", back))]);
      reviewDateRelief(source, plan.moves, plan, result.cells, () => {
        if (!guard()) return notify("Draft changed. Generate candidates again.");
        const retained = Object.fromEntries(plan.moves.map(({ person, date }) => [key(person, date), result.cells[key(person, date)]]));
        const context = { ...plan.context, draft: { ...plan.context.draft, cells: { ...source.draft.cells, ...retained } } };
        const checked = validate(context, result.cells);
        const metrics = candidateMetrics(context, result.cells, result.scopePeople, result.scopeGroups, checked);
        const updated = { ...result, ...checked, metrics, report: metrics.report, status: checked.errors.length ? "provisional" : "feasible" };
        reviewCandidates([updated], guard, { ...trial, context, dateRelief: true }, {
          ...detail, readOnly: false, recovery: null, approval: true, baseline: detail.baseline || result, back,
          before: detail.before || result.metrics, tested: detail.tested || [],
          reliefReview: () => reliefTables(source, plan.moves, plan, result.cells)
        });
      }, back, "Review Combined Candidate");
    };
    const optional = make("fieldset", "", { class: "check-grid" });
    optional.append(make("legend", "Keep coverage unchanged (optional)"), ...protection.map(g => label(g.name, g.control)));
    openDialog("Test date-specific relief", [optional, row(button("Back", back), button("Find Relief", test, { class: "primary" }))]);
  });
  const renderPreview = () => {
    const candidate = candidates[Number(pick.value)];
    const review = !detail.readOnly || detail.recovery ? recoveryValidation(current, detail.baseline, source, candidate) : null;
    apply.textContent = candidate.status !== "feasible" ? (review?.improved ? "Apply Partial Improvement" : "Apply Tested Changes to Draft") : trial?.dateRelief ? "Approve Candidate and Relief" :
      detail.approval ? "Apply Changes & Regenerate" :
      trial ? "Apply tested changes and candidate" : "Apply candidate";
    apply.hidden = detail.readOnly || !review?.safe || candidate.status !== "feasible" && (!detail.approval || !(review.improved || trial && review.nonWorsening));
    openProvisional.hidden = !detail.recovery || Boolean(trial) || candidate.status !== "provisional";
    dateRelief.hidden = Boolean(trial?.dateRelief || detail.readOnly && !detail.recovery ||
      candidate.scopePeople.length !== source.people.length ||
      source.groups.some(g => !candidate.scopeGroups.includes(g.id)) ||
      !candidate.errors?.length || candidate.errors.some(e => !["coverage", "demand"].includes(e.type)));
    const metrics = candidate.metrics;
    const staff = source.people.filter(p => candidate.scopePeople.includes(p.id));
    const grid = reportTable(["Staff", ...source.dates.map(date => date.slice(-2))], staff.map(p =>
      [p.name, ...source.dates.map(date => candidate.cells[key(p.id, date)] || "-")]));
    const nodes = [];
    if (metrics) {
      nodes.push(make("p", metricLine(metrics) + ". Protected leave: " + metrics.leaveMet + "/" + metrics.leaveTotal + "."));
      if (detail.before) nodes.push(make("p", "Before trial: " + metricLine(detail.before) + ". After trial: " + metricLine(metrics) + "."));
      if (detail.approval && review) nodes.push(make("p", "Full-month blockers: " + (review.before ?? "not measured") + " before / " +
        review.after + " after. " + (candidate.status === "provisional" ? review.improved ? "Validated partial improvement; not a full resolution." :
          review.nonWorsening ? "No mandatory metric worsened. You may apply the tested settings and continue editing." : "This trial did not qualify as a safe partial improvement." : review.after ? "This scope is valid; other monthly conflicts remain." :
          "Full resolution.")));
      if (detail.approval && review?.beforeMetrics) nodes.push(make("p", "Full month before: " + metricLine(review.beforeMetrics) +
        ". Full month after: " + metricLine(review.afterMetrics) + "."));
      if (review?.donorSafe === false) nodes.push(make("p", "Relief blocked: the original group would lose required coverage or exceed a cap on one or more dates."));
      const staffTotals = make("details");
      staffTotals.append(make("summary", "Staff totals"), reportTable(["Staff", "Workdays", "OFF", "Leave", "PM", "Paired weeks"],
        metrics.people.map(p => [p.name, p.work, p.off, p.leave, p.mix.PM || 0, p.compliant + "/" + p.weeks])));
      nodes.push(staffTotals);
      if (metrics.shortages.length || metrics.overflow.length) {
        const shortages = make("details");
        shortages.append(make("summary", "Coverage shortages and caps (" + (metrics.shortages.length + metrics.overflow.length) + ")"),
          reportTable(["Group", "Date", "Shift", "Actual", "Requirement"], [
            ...metrics.shortages.map(r => [r.name, r.date, r.shift, r.actual, "Min " + r.required]),
            ...metrics.overflow.map(r => [r.name, r.date, r.shift, r.actual, "Max " + r.maximum])
          ]));
        nodes.push(shortages);
      }
      if (candidate.errors.length) nodes.push(validationSummary({ errors: candidate.errors, warnings: [] }));
    }
    selectedPreview.replaceChildren(make("p", candidate.warnings.length + " validation warnings in generation scope. " +
      staff.length + "/" + source.people.length + " staff in scope; other rows are unchanged."), grid, ...nodes);
  };
  pick.onchange = renderPreview;
  renderPreview();
  const actions = row(...(detail.readOnly ? [] : [apply]), dateRelief, ...(detail.recovery ? [openProvisional] : []),
    detail.back ? button(detail.approval ? "Discard changes" : "Back to diagnostics", detail.back) :
      button("Discard candidates", () => { $("dialog").close(); notify("Draft unchanged."); }));
  openDialog(detail.readOnly ? "Best Available Monthly Roster" : "Review generated candidates", [
    ...(detail.readOnly ? [make("p", (detail.recovery && !trial ? "Apply to the editable draft, then resolve remaining conflicts. " : "Read-only preview. ") + "Provisional plans cannot be applied as final, confirmed or published. " + (detail.feasibility || ""))] :
      trial ? [make("p", candidates.some(c => c.status === "feasible") ?
        "The trial produced a valid candidate for this scope. Review before applying the changes to the local draft." :
        "Review tested changes before approval. Applying updates the local draft only.")] : []),
    ...(detail.recovery ? [make("p", recoveryMetrics(candidates[0].metrics) + "."),
      ...(!trial ? [row(button("Apply Roster to Draft", () => applyProvisional(candidates[Number(pick.value)], guard), { class: "primary" }))] : []),
      (() => { const details = make("details"); details.append(make("summary", "Review Suggestions"), ...recommendationPanel(detail.recovery, guard)); return details; })()] : []),
    ...(detail.approval && detail.before ? [make("p", "Before trial: " + recoveryMetrics(detail.before) +
      ". After trial: " + recoveryMetrics(candidates[0].metrics) + "."), actions,
      ...(detail.extend ? [button("Test Combined Plan with Targeted Caps", detail.extend)] : []),
      ...detail.tested.flatMap(item => item.moves ? [make("p", item.title), reportTable(["Staff", "Previous group", "Proposed group"],
        item.moves.map(move => [current.people.find(p => p.id === move.person)?.name,
          current.groups.find(g => g.id === move.from)?.name || "Unassigned", current.groups.find(g => g.id === move.group)?.name]))] :
        item.changes ? [make("p", item.title), coverageChangeTable(item)] :
        item.releaseOff ? [make("p", item.title + " / " + item.releaseOff.map(k => k.split("|")[1]).join(", "))] :
        [make("p", [groupLabel(current, item.group), item.date, item.shift, item.current + " to " + item.proposed].filter(Boolean).join(" / "))])] : []),
    ...(detail.reliefReview ? detail.reliefReview() : []),
    compare, row(label("Preview", pick)),
    ...(detail.approval && detail.before ? [] : [actions]),
    selectedPreview]);
}

function openDiagnosticSetting(issue) {
  if (issue.setting === "coverage") return coverageDialog(issue.group, issue.date);
  if (issue.setting === "demand") return demandDialog(issue.group, issue.date);
  if (issue.setting === "groups") return groupsDialog();
  if (issue.setting === "staff") return preferencesDialog(issue.cell?.split("|")[0]);
  if (issue.cell) { $("dialog").close(); focusIssue(issue); }
}

function recoveryDialog(result, options, guard, trial = null, before = null) {
  const trialFailed = Boolean(trial);
  const headings = {
    timeout: "Search budget reached. Feasibility is unknown.",
    infeasible: "No valid candidate under the selected constraints.",
    "missing-boundary": "Previous-month data is unavailable.",
    error: "The generator could not complete."
  };
  const affectedGroups = options.group ? [options.group] : options.people ?
    [...new Set(current.people.filter(p => options.people.includes(p.id)).map(p => p.group))] : groupPairs(current).map(([id]) => id);
  const people = new Set(current.people.filter(p => affectedGroups.includes(p.group) && (!options.people || options.people.includes(p.id))).map(p => p.id));
  const scoped = validate(current, current.draft.cells, { groups: affectedGroups, people });
  const monthly = validate(current);
  const counts = value => value.errors.filter(i => i.type === "missing").length + " unassigned, " +
    value.errors.filter(i => i.type !== "missing").length + " other validation issues, " + value.warnings.length + " warnings";
  const grouped = new Map(), names = new Map(groupPairs(current));
  const orderedIssues = [...(result.issues || [])].sort((a, b) => Number(b.certainty === "Confirmed") - Number(a.certainty === "Confirmed"));
  for (const issue of orderedIssues) {
    const k = JSON.stringify([issue.certainty, issue.code, issue.reason, issue.group, issue.shift,
      issue.code === "boundary" ? "" : issue.staff]);
    const batch = grouped.get(k) || [];
    batch.push(issue); grouped.set(k, batch);
  }
  const details = make("div", "", { class: "diagnostic-list" });
  for (const batch of grouped.values()) {
    const item = batch[0], section = make("details");
    const dates = [...new Set(batch.filter(i => i.date).map(i => i.date + (i.end && i.end !== i.date ? " to " + i.end : "")))];
    section.append(make("summary", item.certainty + ": " + item.reason + (item.group ? " / " + groupLabel(current, item.group) : "") +
      (item.shift ? " / " + item.shift : "") + (batch.length > 1 ? " (" + batch.length + " occurrences)" : "")),
      make("p", [...new Set(batch.map(i => i.staff).filter(Boolean))].join(", ")),
      make("p", item.action + (item.certainty === "Confirmed" ? " Changes require admin approval." : "")));
    const showStaff = batch.some(i => i.affectedStaff?.length);
    if (dates.length || item.current != null) section.append(reportTable(["Affected date or window", "Current", "Required or available",
      ...(showStaff ? ["Unavailable staff"] : [])], batch.map(i => [
      i.date ? i.date + (i.end && i.end !== i.date ? " to " + i.end : "") : "-", i.current ?? "-", i.available ?? "-",
      ...(showStaff ? [i.affectedStaff?.join(", ") || "-"] : [])
    ])));
    section.open = item.certainty === "Confirmed" && details.childElementCount < 2;
    if (item.setting || item.cell) section.append(button(batch.length > 1 ? "Open first affected setting or cell" : "Open affected setting or cell",
      () => openDiagnosticSetting(item)));
    details.append(section);
  }
  const list = make("div", "", { class: "diagnostic-list" });
  const selectedItems = [];
  const restart = (proposals = []) => {
    if (!guard()) { $("dialog").close(); return notify("Draft changed. Generate again."); }
    $("dialog").close();
    // Keep the original candidate as the comparison baseline so a safe partial
    // improvement can be reviewed and explicitly committed to the draft.
    const flow = proposals.length && result.candidates?.length && !trial ? { result, options } : undefined;
    launchGeneration({ ...options, retry: true }, proposals, result.suggestions,
      before || result.candidates?.[0]?.metrics, null, flow);
  };
  const apply = button("Apply & Regenerate", () => restart(selectedItems.filter(entry => entry.control.checked).map(entry => entry.item)));
  apply.disabled = true;
  for (const item of result.suggestions || []) {
    const control = input("checkbox", "");
    control.onchange = () => { apply.disabled = !selectedItems.some(entry => entry.control.checked); };
    selectedItems.push({ item, control });
    list.append(row(label(item.title || (item.group ? [names.get(item.group), item.date, item.shift].join(" / ") + ": " : "") +
      item.current + " to " + item.proposed, control)), make("p", item.effect),
      ...(item.impact ? [make("p", item.impact.outcome + ". Before: " + metricLine(item.impact.before) +
        ". After: " + metricLine(item.impact.after) + ".")] : []));
  }
  const controls = row(button("Retry Generation", () => restart()));
  controls.append(button("Diagnostic bundle", () => diagnosticDialog(options, () => recoveryDialog(result, options, guard, trial, before))));
  if (result.candidates?.length) controls.prepend(button("Review monthly candidates", () =>
    reviewCandidates(result.candidates, guard, trial, { readOnly: true, feasibility: result.feasibility, before,
      recovery: { result, options },
      back: () => recoveryDialog(result, options, guard, trial, before) }), { class: "primary" }));
  if (result.best) controls.append(button("View Best Possible Draft", () => {
    const best = result.best;
    const checked = validate(current, best.cells, { groups: best.scopeGroups, people: new Set(best.scopePeople) });
    const unresolved = (result.issues || []).filter(item => item.certainty === "Confirmed");
    const staff = current.people.filter(p => best.scopePeople.includes(p.id));
    const invalid = new Set(checked.errors.map(issue => issue.cell).filter(Boolean));
    const grid = reportTable(["Staff", ...current.dates.map(date => date.slice(-2))],
      staff.map(p => [p.name, ...current.dates.map(date => best.cells[key(p.id, date)] || "-")]));
    [...grid.querySelectorAll("tbody tr")].forEach((tr, i) => [...tr.cells].slice(1).forEach((td, n) => {
      if (invalid.has(key(staff[i].id, current.dates[n]))) td.classList.add("error");
    }));
    openDialog("Best Possible Draft (incomplete)", [
      make("p", "Invalid for final confirmation or publishing. Read-only preview; original draft unchanged."),
      make("p", best.completed + " candidate assignments evaluated. " + counts(checked) + " in this scope."),
      ...(unresolved.length ? [make("p", unresolved.map(item => item.reason).join(" / "))] : []),
      validationSummary(checked), grid,
      row(button("Back to diagnostics", () => recoveryDialog(result, options, guard, trial, before)))
    ]);
  }));
  openDialog("Generation diagnostics", [
    make("p", result.feasibility || headings[result.status] || "No candidate was generated."),
    ...(trialFailed ? [make("p", "The proposed trial did not succeed. No settings or assignments were changed.")] : []),
    make("p", "Selected scope: " + counts(scoped) + ". Full month: " + counts(monthly) + "."),
    make("p", "Generation conflicts: " + (result.issues || []).filter(item => item.certainty === "Confirmed").length +
      " confirmed before search. Unassigned draft cells are not generation conflicts."),
    ...(result.steps ? [make("p", result.steps + " steps in the reported attempt. Observed branches do not prove the cause of failure.")] : []),
    ...(result.candidates?.length ? [make("p", metricLine(result.candidates[0].metrics) + ".")] : []),
    ...(result.candidates?.length && staffingPreflight(current, options).empty.length ? [
      make("p", "Review monthly candidates to test staff allocation or open the provisional roster for editing.")
    ] : []),
    ...(!trial && (result.candidates?.length || result.best) ? [row(button("Apply Roster to Draft", () =>
      applyProvisional(result.candidates?.[0] || result.best, guard), { class: "primary" }))] : []),
    controls,
    ...(selectedItems.length ? [make("h3", "Smart Adjustments"), make("p", "Select changes to test together before approving them."),
      list, row(apply)] : []),
    ...(details.childElementCount ? [details] : [make("p", result.reason)])
  ]);
}

function diagnosticDialog(options, back) {
  const file = input("file", "", { accept: ".json,application/json" });
  const feedback = make("p", "", { role: "status" });
  const exportOptions = options || {
    strategy: $("generation").value === "copy" ? "previous" : $("generation").value,
    group: $("scope").value === "group" ? group : "", keepAssigned: $("empty-only").checked,
    people: $("scope").value === "staff" ? [...new Set([...selected].map(k => k.split("|")[0]))] : undefined
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([createDiagnosticBundle(current, exportOptions)], { type: "application/json" }));
    const link = make("a", "", { href: url, download: "roster-diagnostic-" + current.team + "-" + month + ".json" });
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const replay = button("Replay imported bundle", async () => {
    const chosen = file.files[0];
    if (!chosen || chosen.size > diagnosticMaxBytes) { feedback.textContent = "Choose a supported JSON bundle under 512 KB."; return; }
    replay.disabled = true;
    try {
      const imported = readDiagnosticBundle(await chosen.text());
      if (!$("dialog").open || !replay.isConnected) return;
      if (worker) { feedback.textContent = "Cancel or wait for the current generation before replaying."; return; }
      $("dialog").close();
      launchGeneration(imported.options, [], [], null, imported.context);
    } catch { feedback.textContent = "This file is not a supported anonymized roster diagnostic bundle."; }
    finally { replay.disabled = false; }
  });
  openDialog("Diagnostic bundle", [
    make("p", "Export the current roster inputs with staff aliases and no login IDs. The bundle contains coverage, assignments, locks, leave and nearby roster dates. Review it before sharing."),
    row(button("Export anonymized diagnostic bundle", download)),
    row(label("Diagnostic JSON", file), replay),
    make("p", "Replay is local and read-only. It does not replace the current draft or browser storage."),
    feedback, ...(back ? [button("Back to diagnostics", back)] : [])
  ]);
}

function run() {
  const strategy = $("generation").value, scope = $("scope").value;
  if (strategy === "copy") {
    if (!Object.keys(current.previous).length) return notify("No previous-month draft or snapshot.");
    const ids = scope === "staff" ? new Set([...selected].map(k => k.split("|")[0])) : null;
    if (scope === "group" && !group) return notify("Select a group first.");
    if (ids && !ids.size) return notify("Select a cell for each staff member to include.");
    const cells = previousPattern({ ...current, people: current.people.filter(person => (!ids || ids.has(person.id)) &&
      (scope !== "group" || person.group === group)) }, $("empty-only").checked);
    editDraft(d => assignmentsFromGeneration(d, cells));
    return notify("Previous pattern copied. Review validation before continuing.");
  }
  if (scope === "group" && !group) return notify("Select a group first.");
  const ids = scope === "staff" ? [...new Set([...selected].map(k => k.split("|")[0]))] : undefined;
  if (ids && !ids.length) return notify("Select a cell for each staff member to include.");
  const options = { strategy, people: ids, group: scope === "group" ? group : "", keepAssigned: $("empty-only").checked };
  const staffing = staffingPreflight(current, options);
  if (!staffing.empty.length) return launchGeneration(options);
  openDialog("Staffing check before generation", [
    make("p", staffing.unassigned.length + " unassigned staff in this scope. Allocate staff or review group settings before reducing coverage."),
    reportTable(["Empty brand group", "Peak staff needed per day", "Required slots in month"], staffing.empty.map(g => [g.name, g.peak, g.slots])),
    row(button("Review Brand Groups", groupsDialog), button("Generate Baseline & Review", () => {
      $("dialog").close();
      launchGeneration(options);
    }))
  ]);
}

function launchGeneration(options, proposals = [], availableProposals = [], baseline, replay, flow) {
  if (worker) return;
  const before = history.current, beforeTeam = team, beforeMonth = month;
  const unchanged = () => history.current === before && team === beforeTeam && month === beforeMonth && !preview;
  let trial;
  try { trial = proposals.length ? adjustmentTrial(current, options, proposals) : null; }
  catch (error) { return notify(error.message); }
  const job = new Worker(new URL("./roster-generator.js", import.meta.url), { type: "module" });
  worker = job;
  $("generate").disabled = true;
  $("cancel-generation").hidden = false;
  notify("");
  const progress = $("generation-progress");
  progress.hidden = false;
  progress.textContent = trial ? "Testing selected adjustments..." : options.retry ?
    "Retrying with a wider search..." : "Checking constraints and generating candidates...";
  const done = result => {
    if (worker !== job) return;
    job.terminate();
    worker = null;
    $("cancel-generation").hidden = true;
    progress.hidden = true;
    render();
    if (!unchanged()) return notify("Roster changed during generation. Run it again.");
    if (result.status === "cancelled") return notify(result.reason);
    if (replay) {
      if (result.candidates?.length) {
        reviewCandidates(result.candidates, unchanged, { context: replay }, { readOnly: true, feasibility: result.feasibility ||
          "Imported replay. The saved draft is unchanged." });
      } else openDialog("Diagnostic replay result", [make("p", result.reason),
        make("p", "Read-only imported replay. The saved draft is unchanged."),
        ...result.issues?.filter(i => i.certainty === "Confirmed").slice(0, 12).map(i =>
          make("p", [groupLabel(replay, i.group), i.staff, i.date, i.shift, i.reason].filter(Boolean).join(" / "))) || []]);
      return;
    }
    if (result.status === "feasible") {
      notify(result.candidates.length + " candidate(s) ready to review. Draft unchanged.");
      reviewCandidates(result.candidates, unchanged, trial, { before: baseline, baseline: flow?.result.candidates?.[0], approval: Boolean(flow), tested: proposals,
        back: flow && (() => reviewCandidates(flow.result.candidates, unchanged, null, { readOnly: true,
          recovery: flow, feasibility: flow.result.feasibility })) });
    } else {
      notify("No candidate applied. Draft unchanged.");
      if (flow && result.candidates?.length) {
        const caps = result.suggestions?.find(item => item.id === "optimize-caps" &&
          !proposals.some(proposal => overlapsCoverage(proposal, item)));
        const extend = caps && (() => {
          if (!unchanged()) return notify("Draft changed. Generate again.");
          $("dialog").close();
          launchGeneration(options, [...proposals, caps], availableProposals, baseline, null, flow);
        });
        reviewCandidates(result.candidates, unchanged, trial, { approval: true, before: baseline, baseline: flow.result.candidates?.[0],
          tested: proposals, extend, back: () => reviewCandidates(flow.result.candidates, unchanged, null, {
            readOnly: true, recovery: flow, feasibility: flow.result.feasibility }) });
        return;
      }
      // Do not offer partial trials computed with settings that were never committed.
      if (trial) {
        result.best = undefined;
        result.suggestions = availableProposals;
      }
      recoveryDialog(result, options, unchanged, trial, baseline);
    }
  };
  $("cancel-generation").onclick = () => done({ status: "cancelled", reason: "Generation cancelled. Draft unchanged." });
  worker.onmessage = ({ data }) => {
    if (worker !== job) return;
    if (data.progress) progress.textContent = (data.progress.profile ? "Planning " + data.progress.profile : "Searching candidate " + data.progress.variant + " of 3") + (data.progress.date ?
      " / " + data.progress.date + " / " + data.progress.steps + " steps" : "");
    else done(data);
  };
  worker.onerror = () => done({ status: "error", reason: "Worker unavailable." });
  worker.postMessage(trial || { context: replay || current, options });
}

$("team").onchange = () => {
  team = $("team").value; group = ""; selected.clear(); anchor = ""; preview = false; showReport = false;
  $("results").hidden = true; $("generation").value = team === "Affiliate" ? "pm" : "balanced"; render();
};
$("month").onchange = () => {
  const value = $("month").value;
  if (!$("month").checkValidity() || !datesFor(value).length) { $("month").value = month; return; }
  month = value; selected.clear(); anchor = ""; preview = false; showReport = false; $("results").hidden = true; render();
};
$("group").onchange = () => { group = $("group").value; selected.clear(); anchor = ""; render(); };
$("apply").onclick = () => bulk([$("assignment").value]);
$("clear").onclick = () => bulk([""]);
$("override-leave").onclick = editApprovedLeave;
$("date-relief").onclick = editDateRelief;
$("clear-roster").onclick = clearRosterDialog;
$("copy").onclick = () => { clipboard = [...selected].map(k => current.draft.cells[k] || ""); updateSelection(); notify(clipboard.length + " copied."); };
$("paste").onclick = () => {
  if (clipboard.some(value => value && !current.catalog.some(s => s.id === value))) return notify("Clipboard contains a shift outside this team catalog.");
  bulk(clipboard);
};
$("lock").onclick = () => {
  const keys = [...selected].filter(k => !current.draft.staffLocks[k.split("|")[0]]);
  if (!keys.length) return notify("Unlock the staff row before changing its cell locks.");
  const allLocked = keys.every(k => current.draft.locks[k]);
  editDraft(d => {
    for (const k of keys) { if (allLocked) delete d.locks[k]; else d.locks[k] = true; }
  });
  notify(keys.length + (allLocked ? " cell lock(s) removed" : " cell(s) locked") + ". Approved leave protection is unchanged.");
};
$("undo").onclick = () => { history.undo(); render(); };
$("undo-recovery").onclick = undoRecovery;
$("redo").onclick = () => { history.redo(); render(); };
function saveDraft(announce = true) {
  try {
    if (fixture) {
      const sourceDraftKey = liveMode ? fixtureTools.liveDraftKey : fixtureTools.fixtureDraftKey;
      localStorage.setItem(sourceDraftKey(fixture.principal, team, month), JSON.stringify(draftRecord()));
    } else save(localStorage, history.current, team, month);
    saved = JSON.stringify({ model: history.current, team, month });
    render();
    if (announce) notify("Draft saved in this browser.");
    return true;
  }
  catch { notify("Draft could not be saved. Browser storage may be unavailable or full."); return false; }
}
$("save").onclick = () => autosave ? autoSave(true) : saveDraft();
$("preview").onclick = () => { preview = !preview; selected.clear(); anchor = ""; render(); };
$("confirm").onclick = confirmDialog;
$("confirmation-blockers").onclick = confirmDialog;
$("groups").onclick = groupsDialog;
$("rules").onclick = rulesDialog;
$("coverage").onclick = () => coverageDialog();
$("demand").onclick = () => demandDialog();
$("generate").onclick = run;
$("diagnostic-bundle").onclick = () => diagnosticDialog();
$("source").onchange = updateExportGroups;
for (const format of ["csv", "xlsx", "audit-csv"]) $(format).onclick = async () => {
  if (finalCsvMode && format === "csv") return confirmDialog();
  try { $(format).disabled = true; await downloadRoster(exportRecord(), format, $("export-group").value); }
  catch (error) { notify("Export failed: " + error.message); }
  finally { $(format).disabled = false; }
};
window.addEventListener("beforeunload", event => { if (dirty()) { event.preventDefault(); event.returnValue = ""; } });
$("generation").value = team === "Affiliate" ? "pm" : "balanced";
if (fixture?.view) {
  const view = fixture.view;
  requestAnimationFrame(() => {
    $("scroll").scrollTo({ top: Math.max(0, +view.top || 0), left: Math.max(0, +view.left || 0) });
    autoSave();
  });
}
render();
