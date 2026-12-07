import { coverage, datesFor, importedLeave, key, totals, weekday, weekdays } from "./roster-model.js";
import { coverageReport } from "./roster-policy.js";

export function exportName(snapshot, ext, group = "") {
  const title = snapshot.groups.find(item => item.id === group)?.name || "Unassigned";
  const suffix = group ? "-" + (title.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || group) : "";
  return "SYNTHETIC-" + snapshot.team + "-" + snapshot.month + "-r" + snapshot.revision + suffix + "." + ext;
}
const formulaPrefix = /^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/;
const safeCsv = value => {
  let text = String(value ?? "");
  if (formulaPrefix.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
};
const scheduleHeader = ["schedule_month", "schedule_date", "staff_id", "login_id", "full_name", "team",
  "shift_code", "start_time", "end_time", "status", "notes"];
const csvBytes = rows => rows.map(row => row.map(safeCsv).join(",")).join("\r\n") + "\r\n";
const scheduleTime = value => /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(value || "") ?
  (value.length === 5 ? value + ":00" : value) : "";

export function scheduleCsv(context) {
  const { team, month, people, catalog, draft } = context;
  const dates = datesFor(month);
  if (!["Affiliate", "CSP"].includes(team) || !dates.length || !people.length) throw Error("Select staff and a valid team and month.");
  const ids = new Set(), logins = new Set(), shifts = new Map(catalog.map(shift => [shift.id, shift]));
  const rows = [scheduleHeader];
  for (const person of people) {
    const { id, login, name } = person;
    if (person.team !== team || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(id || "") ||
        typeof login !== "string" || !login || login.trim() !== login || formulaPrefix.test(login)) {
      throw Error("A staff member is missing a usable upload identity.");
    }
    if (ids.has(id.toLowerCase()) || logins.has(login.toLowerCase())) throw Error("Duplicate staff ID or login ID in this roster.");
    ids.add(id.toLowerCase()); logins.add(login.toLowerCase());
    for (const date of dates) {
      const k = key(id, date), shift = shifts.get(draft.cells[k]), leave = importedLeave(context, k);
      if (!shift) throw Error(`Missing or invalid assignment on ${date}.`);
      if (leave && shift.id !== leave) throw Error(`Restore protected leave on ${date} before export.`);
      const working = shift.kind === "work";
      const start = working ? scheduleTime(shift.start) : "", end = working ? scheduleTime(shift.end) : "";
      if (working ? !start || !end || start === end : !["OFF", "AL", "SL", "UL"].includes(shift.id)) {
        throw Error(`Unsupported shift or working times on ${date}.`);
      }
      rows.push([month, date, id, login, formulaPrefix.test(name || "") ? "" : name,
        team, shift.id, start, end, working ? "WORKING" : shift.id, "Monthly roster export"]);
    }
  }
  return { bytes: csvBytes(rows), count: rows.length - 1, filename: `${team}_Roster_${month}.csv` };
}

export function downloadScheduleCsv(file) {
  downloadFile(file.bytes, "text/csv;charset=utf-8", file.filename);
}

export function rosterCsv(snapshot, group = "") {
  const rows = [scheduleHeader];
  const names = new Map(snapshot.groups.map(g => [g.id, g.name]));
  for (const person of snapshot.people.filter(p => !group || p.group === group)) {
    for (const date of snapshot.dates) {
      const k = key(person.id, date), shift = snapshot.catalog.find(s => s.id === snapshot.cells[k]);
      if (!shift) continue;
      const leave = snapshot.planning?.leaveOverrides?.[k] ? " / APPROVED LEAVE OVERRIDE" : "";
      const relief = snapshot.planning?.relief?.[k], destination = relief && names.get(relief.to);
      const note = leave + (destination ? " / Planning relief: " + destination : "");
      rows.push([snapshot.month, date, person.id, person.login, person.name, snapshot.team, shift.id,
        shift.start, shift.end, shift.kind === "work" ? "WORKING" : shift.id, "SYNTHETIC PROTOTYPE - DO NOT UPLOAD" + note]);
    }
  }
  return csvBytes(rows);
}

const auditHeader = ["Staff", "Staff ID", "Date", "Original approved leave", "Previous assignment", "Replacement", "Reason", "Recorded at"];
function auditRows(snapshot, group) {
  const people = new Map(snapshot.people.filter(p => !group || p.group === group).map(p => [p.id, p]));
  return (snapshot.planning?.leaveAudit || []).flatMap(entry => {
    const [id, date] = entry.k.split("|"), person = people.get(id);
    return person && snapshot.dates.includes(date) ?
      [[person.name, id, date, entry.original, entry.previous || "Unassigned", entry.replacement || "Unassigned", entry.reason, entry.at]] : [];
  });
}
export const leaveAuditCsv = (snapshot, group = "") => [auditHeader, ...auditRows(snapshot, group)]
  .map(values => values.map(safeCsv).join(",")).join("\r\n") + "\r\n";

export async function workbookBytes(ExcelJS, snapshot, group = "") {
  const book = new ExcelJS.Workbook();
  book.title = "Synthetic roster prototype";
  book.creator = "Staff Portal V2";
  const fill = argb => ({ type: "pattern", pattern: "solid", fgColor: { argb } });
  const used = new Set(["legend", "planning summary", "leave audit", "date-specific relief"]);
  const planning = snapshot.planning;
  const report = planning && coverageReport({ ...snapshot, draft: planning, leave: planning.leave }, snapshot.cells);
  function sheetName(name) {
    const base = name.replace(/[\\/*?:[\]]/g, " ").replace(/^'+|'+$/g, "").trim().slice(0, 25) || "Roster";
    let title = base, n = 2;
    while (used.has(title.toLowerCase())) title = base + " " + n++;
    used.add(title.toLowerCase());
    return title;
  }
  function addSheet(name, people, groupId = "") {
    const sheet = book.addWorksheet(sheetName(name), { views: [{ state: "frozen", xSplit: 3, ySplit: 3 }] });
    sheet.addRow(["SYNTHETIC PROTOTYPE - DO NOT UPLOAD", snapshot.month, "Draft revision " + snapshot.revision]);
    sheet.addRow(["Staff", "Staff ID", "Group", ...snapshot.dates.map(date => new Date(date + "T00:00:00Z")), "Working", "OFF", "Leave"]);
    sheet.addRow(["", "", "Weekday", ...snapshot.dates.map(date => weekdays[weekday(date)])]);
    sheet.getColumn(1).width = 26;
    sheet.getColumn(2).width = 14;
    sheet.getColumn(3).width = 20;
    snapshot.dates.forEach((_, i) => {
      sheet.getColumn(i + 4).width = 8;
      sheet.getRow(2).getCell(i + 4).numFmt = "mmm d";
    });
    for (const rowNumber of [1, 2, 3]) {
      sheet.getRow(rowNumber).eachCell(cell => { cell.font = { bold: true, color: { argb: "FFE5F4FF" } }; cell.fill = fill("FF19304A"); });
    }
    const groupNames = new Map(snapshot.groups.map(item => [item.id, item.name]));
    for (const person of people) {
      const values = snapshot.dates.map(date => snapshot.cells[key(person.id, date)] || "");
      const count = totals(snapshot.catalog, values);
      const row = sheet.addRow([person.name, person.id, groupNames.get(person.group) || "Unassigned", ...values, count.work, count.off, count.leave]);
      values.forEach((value, i) => {
        const shift = snapshot.catalog.find(item => item.id === value);
        if (shift) row.getCell(i + 4).fill = fill("FF" + shift.color.slice(1).toUpperCase());
      });
    }
    sheet.addRow(["Daily coverage"]);
    const counts = report && groupId ? report.daily.filter(d => d.group === groupId).map(d => d.counts) :
      coverage(people, snapshot.dates, snapshot.cells);
    for (const shift of snapshot.catalog) sheet.addRow([shift.id, "", "", ...counts.map(count => count[shift.id] || 0)]);
  }
  if (!group) addSheet("Combined roster", snapshot.people);
  for (const g of [...snapshot.groups, { id: "unassigned", name: "Unassigned" }]) {
    if (!group || group === g.id) addSheet(g.name, snapshot.people.filter(p => p.group === g.id), g.id);
  }
  const legend = book.addWorksheet("Legend");
  legend.columns = [{ width: 44 }, { width: 14 }, { width: 14 }, { width: 14 }];
  legend.addRow(["SYNTHETIC PROTOTYPE DATA", snapshot.team, snapshot.month, "r" + snapshot.revision]);
  legend.addRow(["Shift", "Kind", "Start", "End"]);
  for (const shift of snapshot.catalog) {
    const row = legend.addRow([shift.id, shift.kind, shift.start, shift.end]);
    row.getCell(1).fill = fill("FF" + shift.color.slice(1).toUpperCase());
  }
  if (planning) {
    const sheet = book.addWorksheet("Planning summary", { views: [{ state: "frozen", ySplit: 2 }] });
    const working = snapshot.catalog.filter(shift => shift.kind === "work");
    sheet.addRow(["SYNTHETIC PROTOTYPE DATA", snapshot.month, "Draft revision " + snapshot.revision]);
    sheet.addRow(["Group", "Date", ...working.map(s => s.id), "Work", "OFF", "AL", "SL", "UL", "OFF capacity", "Shortfall"]);
    sheet.columns.forEach((column, i) => { column.width = i === 0 ? 27 : i === 1 ? 16 : 13; });
    const daily = report.daily.filter(row => !group || row.group === group);
    if (!group) {
      for (const date of snapshot.dates) {
        const rows = daily.filter(row => row.date === date);
        const sum = field => rows.reduce((n, row) => n + row[field], 0);
        daily.push({ name: "Combined", date, working: sum("working"), off: sum("off"), cap: sum("cap"), shortfall: sum("shortfall"),
          counts: Object.fromEntries(snapshot.catalog.map(s => [s.id, rows.reduce((n, row) => n + (row.counts[s.id] || 0), 0)])) });
      }
    }
    for (const row of daily) sheet.addRow([row.name, row.date, ...working.map(s => row.counts[s.id] || 0),
      row.working, row.off, row.counts.AL || 0, row.counts.SL || 0, row.counts.UL || 0, row.cap, row.shortfall]);
    sheet.addRow([]);
    sheet.addRow(["Staff", "Staff ID", "Work", "OFF", "AL", "SL", "UL", "Paired weeks", "Max work streak", "Transitions", "Preferences"]);
    for (const person of report.staff.filter(p => !group || p.group === group)) sheet.addRow([person.name, person.id, person.work,
      person.off, person.mix.AL || 0, person.mix.SL || 0, person.mix.UL || 0, person.compliant + "/" + person.weeks,
      person.maxStreak, person.transitions, person.preferred + "/" + person.opportunities]);
  }
  const relief = Object.entries(planning?.relief || {}).filter(([, item]) => !group || [item.from, item.to].includes(group));
  if (relief.length) {
    const names = new Map(snapshot.groups.map(g => [g.id, g.name]));
    const people = new Map(snapshot.people.map(p => [p.id, p.name]));
    const sheet = book.addWorksheet("Date-specific relief");
    sheet.addRow(["Planning only - schedule upload does not store group relief"]);
    sheet.addRow(["Staff", "Date", "Original group", "Temporary group", "Shift"]);
    for (const [k, entry] of relief) {
      const [id, date] = k.split("|");
      sheet.addRow([people.get(id) || id, date, names.get(entry.from), names.get(entry.to), entry.shift]);
    }
    [31, 14, 24, 24, 12].forEach((width, i) => { sheet.getColumn(i + 1).width = width; });
  }
  const audit = auditRows(snapshot, group);
  if (audit.length) {
    const sheet = book.addWorksheet("Leave audit", { views: [{ state: "frozen", ySplit: 2 }] });
    sheet.addRow(["SYNTHETIC OVERRIDE HISTORY - DO NOT UPLOAD"]);
    sheet.addRow(auditHeader);
    [26, 14, 14, 24, 23, 16, 50, 27].forEach((width, i) => { sheet.getColumn(i + 1).width = width; });
    audit.forEach(values => sheet.addRow(values));
  }
  return book.xlsx.writeBuffer();
}

let excel;
const loadExcel = () => excel ||= new Promise((resolve, reject) => {
  const script = document.createElement("script");
  script.src = new URL("../vendor/exceljs-4.4.0/dist/exceljs.min.js", import.meta.url);
  script.onload = () => globalThis.ExcelJS ? resolve(globalThis.ExcelJS) : reject(new Error("Excel library did not initialize"));
  script.onerror = () => reject(new Error("Excel library could not load"));
  document.head.append(script);
}).catch(error => { excel = null; throw error; });

export async function downloadRoster(snapshot, format, group = "") {
  const bytes = format === "audit-csv" ? leaveAuditCsv(snapshot, group) :
    format === "csv" ? rosterCsv(snapshot, group) : await workbookBytes(await loadExcel(), snapshot, group);
  const mime = format !== "xlsx" ? "text/csv;charset=utf-8" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  downloadFile(bytes, mime, format === "audit-csv" ? exportName(snapshot, "csv", group).replace(/\.csv$/, "-leave-audit.csv") :
    exportName(snapshot, format, group));
}

function downloadFile(bytes, mime, filename) {
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
