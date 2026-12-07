import { datesFor, draftFor } from "./roster-model.js";
import { createSourceReader, draftComparison, fixtureDraftKey, fixtureHandoffKey, liveDraftKey, sourceDraft } from "./roster-source.js";
import * as liveConfig from "./roster-live-config.js";
import { draftVault } from "./roster-continuity.js";

const $ = id => document.getElementById(id);
const loopback = location.protocol === "http:" && location.hostname === "127.0.0.1";
const filters = new URLSearchParams(location.search);
const live = filters.get("source") === "live";
const publishFixture = loopback && !live && document.body.dataset.rosterPublishFixture === "enabled";
const enabled = live && liveConfig.rosterLiveEnabled === true && location.origin === liveConfig.rosterLiveOrigin;
const livePublishing = enabled && location.protocol === "https:" && liveConfig.rosterPublishEnabled === true;
const draftKey = live ? liveDraftKey : fixtureDraftKey;
let session, expiry, editor, handoff, reader, renewal, retryRenewalAt = 0;
const sessionKey = "spv2.roster.tab-session.v2";
const pendingDraftWrites = new Map();
const workspace = (team, month) => team + "." + month;
const post = (operation, data, signal) => fetch(liveConfig.rosterWorker + "/roster/v1/" + operation, {
  method: "POST", credentials: "omit", cache: "no-store", redirect: "error", signal,
  headers: { "Content-Type": "application/json", ...(session && operation !== "login" ? { Authorization: "Bearer " + session.token } : {}) },
  body: JSON.stringify(data)
});
const makeReader = () => createSourceReader({ readOnlyDraft: !livePublishing && !publishFixture, request: (team, month, signal) => {
  if (live) return post("snapshot", { team, month }, signal);
  const url = new URL("roster-fixture/snapshot", location.href);
  url.search = new URLSearchParams({ team, month });
  return fetch(url, { credentials: "same-origin", cache: "no-store", signal });
} });
reader = makeReader();
let source, local;
const status = (message) => { $("source-status").textContent = message; };
const element = (tag, value) => { const node = document.createElement(tag); node.textContent = value; return node; };
const table = (headers, rows) => {
  const t = element("table", ""), head = t.createTHead().insertRow(), body = t.createTBody();
  head.append(...headers.map(value => element("th", value)));
  for (const row of rows) body.insertRow().append(...row.map(value => element("td", String(value ?? ""))));
  return t;
};
async function paint(result) {
  source = result.source;
  const active = source, vault = session?.vault;
  let recovered, unreadable = false;
  try {
    if (vault && active.principal !== session.principal) throw new Error("Wrong draft principal");
    if (vault) await pendingDraftWrites.get(active.principal);
    recovered = vault ? await vault.read(workspace(active.team, active.month)) : null;
    if (!recovered) recovered = JSON.parse(localStorage.getItem(draftKey(active.principal, active.team, active.month)));
  } catch { unreadable = true; }
  if (source !== active) return false;
  local = recovered || null;
  const directory = source.staff.map(person => {
    const check = element("input", ""); check.type = "checkbox"; check.value = person.id;
    check.disabled = Boolean(person.exclusion); check.checked = !check.disabled && !person.defaultExcluded;
    check.setAttribute("aria-label", "Include " + person.name);
    return [person.id, person.name, person.exclusion || (person.defaultExcluded ? "Test account / unchecked by default" : "Active"), check];
  });
  const staff = table(["ID", "Name", "Roster eligibility", "Include"], []);
  for (const [id, name, state, check] of directory) {
    const row = staff.tBodies[0].insertRow();
    row.append(...[id, name, state].map(value => element("td", value)));
    row.insertCell().append(check);
  }
  $("source-staff").replaceChildren(staff);
  $("source-schedule").replaceChildren(table(["Staff ID", "Date", "Shift", "Start", "End", "Status"], source.rows
    .map(row => [row.id, row.date, row.code + (["AL", "SL", "UL"].includes(row.code) ? " (published leave)" : ""), row.start, row.end, row.conflict || row.status])));
  $("source-counts").textContent = source.rows.length ? source.rows.length + " rows including adjacent months / " + source.timeZone : "No published schedule rows for this window.";
  $("source-issues").replaceChildren(...source.issues.map(i => element("li", [i.kind, i.date, i.staffId].filter(Boolean).join(" / "))));
  $("source-warning-summary").textContent = source.warnings.length ? source.warnings.length +
    " adjacent-month rows have historical shift times that differ from the current catalog. They are shown above and treated as unknown at the draft boundary." : "";
  $("source-shifts").replaceChildren(...source.catalog.filter(s => s.kind === "work").map(shift => {
    const label = element("label", shift.id + " " + shift.start + " - " + shift.end);
    const input = element("input", ""); input.type = "checkbox"; input.checked = true; input.value = shift.id;
    input.setAttribute("aria-label", "Generate " + shift.id);
    label.prepend(input); return label;
  }));
  const stale = local && local.revision !== source.revision;
  $("draft-info").textContent = unreadable ? "The encrypted draft could not be read. It has not been overwritten." : !source.usable ?
    (source.issues.length ? "Drafts are blocked by the source issues listed above." : "Drafts require an active working shift and OFF in the source catalog.") :
    !source.staff.some(person => !person.exclusion) ? "No eligible staff were returned for this team and month." :
    stale ? "Source changed since this local draft. Review differences before preparing a replacement." :
    local ? "A local draft exists for this admin, team and month." :
    !source.hasPublishedRows ? "No schedule has been published for this month. Open a new draft to start planning." :
    "New Affiliate staff are unassigned until mapped locally.";
  $("resume-source").hidden = !local || !source.usable || stale && !vault;
  const canDraft = source.usable && source.staff.some(person => !person.exclusion);
  $("blank-source").disabled = unreadable || !canDraft;
  $("copy-published").disabled = unreadable || !canDraft || !source.hasPublishedRows;
  $("source-review").hidden = false;
  return true;
}
async function refresh(checkSession = true) {
  if (!(live ? session?.expiresAt > Date.now() : loopback) || !$("source-month").value) return;
  const activeReader = reader, active = session;
  const team = $("source-team").value, month = $("source-month").value;
  source = null; $("source-review").hidden = true;
  status("Loading roster source...");
  const result = await reader.refresh(team, month);
  if (!result || activeReader !== reader || live && (!active || active !== session || active.expiresAt <= Date.now())) return;
  if (result.state === "ready") {
    const allowed = result.source.teams;
    for (const option of $("source-team").options) option.disabled = !allowed.includes(option.value);
    if (!await paint(result)) return;
    status("Last refreshed " + new Date(result.refreshedAt).toLocaleTimeString() + " / Revision " + result.source.revision +
      (result.changed ? " / Source changed; local drafts were not replaced." : ""));
    if (session?.vault) session.vault.write("recent", { team, month }).catch(() => {});
  } else {
    if (live && result.state === "denied") {
      if (!active.vault) {
        forgetToken(); return endSession("Access denied or session expired. Sign in again from an approved network.");
      }
      // A source denial can refer to one team or one signed request, not the lease.
      const restored = checkSession && await renew(active);
      if (active !== session || activeReader !== reader || team !== $("source-team").value || month !== $("source-month").value) return;
      if (restored) return refresh(false);
      status("Roster source access could not be verified. Use Refresh Data to retry.");
      return;
    }
    const failure = result.state === "denied" ? "Access denied or the fixture session expired. Reopen this preview to renew the fixture session." :
      result.state === "timeout" ? "Roster source timed out. Use Refresh Data to retry." : "Roster source unavailable. Use Refresh Data to retry.";
    status(failure + (result.previous ? " Showing stale data for review only." : ""));
    if (result.previous) {
      if (!await paint(result.previous)) return;
      $("resume-source").hidden = true;
      $("copy-published").disabled = $("blank-source").disabled = true;
    }
  }
}
function prepare(mode) {
  if (!source?.usable || mode === "published" && !source.hasPublishedRows) return;
  if (mode === "resume" && !local) return;
  if (mode === "resume" && local.revision !== source.revision &&
      !confirm("The published source changed. Recover your draft using current authorized staff and published leave?")) return;
  const included = mode === "resume" ? local.included : [...$("source-staff").querySelectorAll("input:checked")].map(i => i.value);
  const shifts = [...$("source-shifts").querySelectorAll("input:checked")].map(i => i.value);
  const model = sourceDraft(source, included, mode !== "new", shifts);
  if (!model.people.length) { $("draft-info").textContent = "Select at least one eligible staff member."; return; }
  const { team, month, revision, principal } = source;
  const draft = draftFor(model, team, month);
  if (mode === "resume") {
    const published = { ...model.leave };
    Object.assign(draft, local.draft);
    for (const [cell, code] of Object.entries(published)) {
      if (draft.leaveOverrides?.[cell]?.original !== code) {
        if (draft.leaveOverrides) delete draft.leaveOverrides[cell];
        draft.cells[cell] = code;
      }
    }
    model.memberships = local.memberships || model.memberships;
    if (local.groups) model.groups = local.groups;
    model.transitions = local.transitions || model.transitions;
    const directory = new Map(model.people.map(person => [person.id, person]));
    model.snapshots = (local.snapshots || []).map(record => ({ ...record, people: record.people.filter(person => directory.has(person.id))
      .map(person => ({ ...directory.get(person.id), group: person.group })) }));
  }
  const open = () => {
    if (live) {
      if (!session || source?.revision !== revision || source?.team !== team || source?.month !== month) return;
      if (editor && !confirm("Replace the open editor? Unsaved changes will be lost.")) return;
      handoff = { model, team, month, revision, principal, livePublishing, autosave: Boolean(session.vault),
        teamConfig: source.teamConfig, view: mode === "resume" ? local.view : null };
      editor = element("iframe", "");
      editor.title = "Local roster editor"; editor.width = "100%"; editor.height = "960";
      editor.src = "admin-roster.html?source=live";
      $("source-editor").replaceChildren(editor);
      showEditor(true);
      return;
    }
    sessionStorage.setItem(fixtureHandoffKey, JSON.stringify({ model, team, month, revision, principal,
      ...(publishFixture ? { publishFixture: true } : {}) }));
    location.href = "admin-roster.html?source=fixture" + (publishFixture ? "&publish=fixture" : "");
  };
  if (!local || mode === "resume") return open();
  const dialog = $("source-dialog"), baseline = source;
  const compared = [...new Set([...local.included, ...model.people.map(p => p.id)])].map(id => ({ id }));
  const diff = draftComparison(local.draft.cells, draft.cells, compared, datesFor(month));
  $("source-comparison").textContent = "Compared with your saved draft: " + diff.added + " added, " + diff.removed + " removed, " + diff.changed +
    " changed. Opening does not replace your saved draft until you explicitly save.";
  dialog.returnValue = "cancel";
  dialog.onclose = () => { if (dialog.returnValue === "proceed" && source === baseline) open(); };
  dialog.showModal();
}
function showEditor(show) {
  $("source-editor").hidden = !show;
  $("source-review").hidden = show || !source;
  $("resume-editor").hidden = show || !editor;
}
function endSession(message) {
  session = source = local = editor = handoff = null;
  clearTimeout(expiry);
  retryRenewalAt = 0;
  reader = makeReader();
  if ($("source-dialog").open) $("source-dialog").close("cancel");
  for (const id of ["source-editor", "source-staff", "source-schedule", "source-issues", "source-shifts"]) $(id).replaceChildren();
  for (const id of ["source-counts", "source-warning-summary", "draft-info", "source-comparison"]) $(id).textContent = "";
  showEditor(false);
  $("roster-login").hidden = !enabled;
  $("source-controls").hidden = true;
  status(message);
}
const forgetToken = () => { try { sessionStorage.removeItem(sessionKey); } catch {} };
function armExpiry(active = session) {
  clearTimeout(expiry);
  expiry = setTimeout(async () => {
    if (session !== active) return;
    if (active.expiresAt > Date.now()) return armExpiry(active);
    const inFlight = renewal?.active === active && renewal.promise;
    if (inFlight && active.absoluteExpiresAt > Date.now()) {
      const elements = ["source-editor", "source-controls", "source-review", "resume-editor"].map($);
      const hidden = elements.map(node => node.hidden);
      for (const node of elements) node.hidden = true;
      status("Checking roster session. Your local draft is kept.");
      await inFlight;
      if (session !== active) return;
      if (active.expiresAt > Date.now()) {
        elements.forEach((node, i) => { node.hidden = hidden[i]; });
        status("Roster session verified.");
        return;
      }
    }
    forgetToken(); endSession("Session expired. Sign in again to recover your saved draft.");
  }, Math.min(86400000, Math.max(0, active.expiresAt - Date.now())));
}
function setLease(data, token) {
  const options = [...$("source-team").options];
  if (data.ok !== true || !/^[\w-]{1,1024}\.[a-f0-9]{64}$/.test(token || "") ||
      !Array.isArray(data.teams) || !data.teams.length || !data.teams.every(team => options.some(o => o.value === team)) ||
      !Number.isSafeInteger(data.expiresAt) || data.expiresAt <= Date.now()) throw new Error("Invalid session");
  const durable = Boolean(data.draftKey);
  if (liveConfig.rosterContinuityEnabled && !durable) throw new Error("Roster continuity is unavailable");
  if (durable && (!Number.isSafeInteger(data.absoluteExpiresAt) || data.expiresAt > data.absoluteExpiresAt ||
      session?.absoluteExpiresAt && session.absoluteExpiresAt !== data.absoluteExpiresAt ||
      session?.principal && session.principal !== data.principal)) throw new Error("Invalid roster lease");
  if (handoff && !data.teams.includes(handoff.team)) {
    forgetToken(); endSession("Roster access changed. Sign in again to recover your saved draft."); return false;
  }
  const vault = durable ? session?.vault || draftVault(localStorage, data.principal, data.draftKey) : null;
  const lease = { token, teams: data.teams, expiresAt: data.expiresAt, absoluteExpiresAt: data.absoluteExpiresAt,
    vault, principal: data.principal, refreshedAt: Date.now() };
  session = session?.token === token ? Object.assign(session, lease) : lease;
  retryRenewalAt = 0;
  if (durable) try { sessionStorage.setItem(sessionKey, token); } catch {}
  for (const option of options) option.disabled = !data.teams.includes(option.value);
  if (!data.teams.includes($("source-team").value)) $("source-team").value = data.teams[0];
  $("roster-login").hidden = true;
  $("source-controls").hidden = $("roster-logout").hidden = false;
  armExpiry();
  return true;
}
async function resumeWorkspace() {
  const active = session;
  const recent = await active.vault?.read("recent").catch(() => null);
  if (session !== active) return;
  if (active.teams.includes(recent?.team) && datesFor(recent.month).length) {
    $("source-team").value = recent.team;
    $("source-month").value = recent.month;
  }
  await refresh();
}
function renew(active = session) {
  if (!active || active !== session) return Promise.resolve(false);
  if (renewal?.active === active) return renewal.promise;
  if (active.absoluteExpiresAt <= Date.now()) return Promise.resolve(false);
  retryRenewalAt = Date.now() + 20000;
  const task = { active };
  renewal = task;
  task.promise = (async () => {
    let rejected = false;
    for (let attempt = 0; attempt < 2 && session === active && !(active.absoluteExpiresAt <= Date.now()); attempt++) {
      try {
        const response = await post("session", { action: "refresh" }, AbortSignal.timeout(12000));
        if (session !== active) return false;
        if (response.status === 401 || response.status === 403 && rejected) {
          forgetToken(); endSession("Session ended. Sign in again to recover your saved draft."); return false;
        }
        // A 403 also covers the bridge signature window and nonce admission;
        // a fresh request can distinguish a one-off rejection from denied access.
        rejected = response.status === 403;
        if (response.ok) {
          const data = await response.json();
          return session === active && setLease(data, active.token);
        }
        if (!rejected && response.status !== 429 && response.status < 500) return false;
      } catch { rejected = false; }
      if (attempt === 0 && session === active) await new Promise(resolve => setTimeout(resolve, 750));
    }
    return false;
  })().finally(() => { if (renewal === task) renewal = null; });
  return task.promise;
}
function recordActivity() {
  const now = Date.now();
  if (session?.vault && now - session.refreshedAt >= 240000 && now >= retryRenewalAt) renew();
}
for (const type of ["pointerdown", "keydown", "wheel"]) addEventListener(type, event => { if (event.isTrusted) recordActivity(); }, { passive: true });
addEventListener("online", () => {
  const active = session;
  if (!active?.vault || !retryRenewalAt || active.expiresAt <= Date.now()) return;
  if (renewal?.active !== active) return renew(active);
  renewal.promise.then(ok => {
    if (!ok && session === active && active.expiresAt > Date.now()) renew(active);
  });
});
window.addEventListener("message", event => {
  if (!session || !editor || event.origin !== location.origin || event.source !== editor.contentWindow) return;
  if (event.data?.type === "roster-editor-ready") event.source.postMessage({ type: "roster-editor-model", handoff }, location.origin);
  if (event.data?.type === "roster-editor-back") showEditor(false);
  if (event.data?.type === "roster-editor-activity") recordActivity();
  if (event.data?.type === "roster-editor-save" && event.ports[0] && session.vault) {
    const port = event.ports[0], { team, month, principal, revision } = handoff;
    const { data } = event.data;
    if (principal !== session.principal || !session.teams.includes(team) || data?.revision !== revision) {
      port.postMessage({ ok: false }); port.close(); return;
    }
    const write = session.vault.write(workspace(team, month), data).then(() => {
      localStorage.removeItem(liveDraftKey(principal, team, month));
      port.postMessage({ ok: true, savedAt: Date.now() });
    }).catch(() => port.postMessage({ ok: false })).finally(() => {
      if (pendingDraftWrites.get(principal) === write) pendingDraftWrites.delete(principal);
      port.close();
    });
    pendingDraftWrites.set(principal, write);
  }
  if (event.data?.type === "roster-editor-config" && event.ports[0] && handoff.teamConfig && session.vault) {
    const port = event.ports[0], { revision, change, month } = event.data;
    if (session.expiresAt <= Date.now()) { port.postMessage({ ok: false }); port.close(); return; }
    post("config", { team: handoff.team, month, revision, change }, AbortSignal.timeout(12000)).then(async response => {
      const data = await response.json();
      if (response.ok && data.ok === true && source?.team === handoff?.team) source.teamConfig = data.teamConfig;
      port.postMessage({ ok: response.ok && data.ok === true, status: response.status, teamConfig: data.teamConfig });
    }).catch(() => port.postMessage({ ok: false })).finally(() => port.close());
  }
  if (event.data?.type === "roster-editor-publish" && event.ports[0]) {
    const port = event.ports[0], data = event.data.body;
    if (!livePublishing || data?.team !== handoff.team || data.month !== handoff.month ||
      !["review", "approve", "preview", "commit", "status", "recover"].includes(data.action)) {
      port.postMessage({ ok: false, message: "Publishing is disabled or outside the approved scope." });
      port.close();
      return;
    }
    post("publish", data, AbortSignal.timeout(12000)).then(response => response.json()).then(result => {
      port.postMessage(result);
    }).catch(() => port.postMessage({ networkError: true })).finally(() => port.close());
  }
});
$("resume-editor").onclick = () => showEditor(true);
$("roster-logout").onclick = () => {
  const revoke = session?.vault ? post("session", { action: "logout" }, AbortSignal.timeout(12000)) : null;
  forgetToken(); endSession("Signed out on this tab.");
  revoke?.then(result => { if (result.ok && !session) status("Signed out. Your saved draft is kept."); }).catch(() => {});
};
$("roster-login").onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget, button = form.querySelector("button");
  if (!enabled || session || button.disabled) return;
  const data = Object.fromEntries(new FormData(form));
  form.elements.password.value = "";
  button.disabled = true;
  status("Signing in...");
  try {
    const response = await post("login", data, AbortSignal.timeout(12000));
    if (!response.ok) {
      status(response.status === 429 ? "Too many attempts. Wait before trying again." :
        [401, 403].includes(response.status) ? "Sign-in denied. Check your credentials and approved network." : "Sign-in unavailable. Try again.");
      return;
    }
    const result = await response.json();
    setLease(result, result.token);
    form.reset();
    await resumeWorkspace();
  } catch { status("Sign-in unavailable. Try again."); }
  finally { button.disabled = false; }
};
$("refresh-source").onclick = refresh;
$("source-team").onchange = $("source-month").onchange = refresh;
$("resume-source").onclick = () => prepare("resume");
$("copy-published").onclick = () => prepare("published");
$("blank-source").onclick = () => prepare("new");
if (live) {
  $("source-mode").textContent = "Live source / Schedule CSV";
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Colombo", year: "numeric", month: "2-digit" })
    .formatToParts(new Date());
  $("source-month").value = parts.find(p => p.type === "year").value + "-" + parts.find(p => p.type === "month").value;
  endSession(enabled ? "Sign in to review roster source data. Save draft changes locally before your session expires." : "Live roster access is disabled.");
  if (enabled) {
    let token;
    try { token = sessionStorage.getItem(sessionKey); } catch {}
    if (/^[\w-]{1,1024}\.[a-f0-9]{64}$/.test(token || "")) {
      $("roster-login").hidden = true;
      status("Restoring roster session...");
      const pending = session = { token };
      if (await renew(pending)) await resumeWorkspace();
      else if (session === pending) endSession("Could not verify the roster session. Reload to retry, or sign in to recover your saved draft.");
    }
  }
} else if (loopback) {
  if (publishFixture) $("source-mode").textContent = "Simulated publishing / No live writes";
  if (["Affiliate", "CSP"].includes(filters.get("team"))) $("source-team").value = filters.get("team");
  if (/^20\d\d-(0[1-9]|1[0-2])$/.test(filters.get("month") || "")) $("source-month").value = filters.get("month");
  refresh();
} else {
  $("refresh-source").disabled = true;
  status("Live integration is not enabled. This preview requires the local fixture harness.");
}
