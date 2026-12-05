# Roster publishing release runbook

## Status

Do not enable publishing on production yet. This change adds the reviewed
approval and Staff Portal fence, but the existing independent Leave writer
does not provide evidence that its write paths remain closed. Its
`roster_drain` reply currently includes only `idle` and a nonce. An idle
reply, a lock, or a checkbox cannot prove that another request will not start.

## Writer inventory and release gate

| Writer | Control and limitation |
| --- | --- |
| Staff Portal CSV import and single-staff update | Both existing `doPost` actions deny writes whenever the document fence property exists, including requests to the direct Apps Script URL. The existing handlers are not changed. The first scoped publishing request observes the fence; allow ten minutes from that request for previously admitted work to drain. |
| Leave Management standalone roster writer | Source inspection found the independent `integrations/roster-writer/Code.gs`, including Sheets API writes for leave dispatch and restore. The mirror is not the writer. No code or setting in that project was changed. Keep the existing Leave queue paused and drained. Its authorized owner still needs to add and verify the narrow proof described below. |
| Direct Google Sheets editing, alternate deployments, owner-run scripts, scheduled triggers, and external integrations | Inventory these with the spreadsheet owner; revoke edit access for competing principals as applicable, retire alternate schedule writer deployments, and stop and drain any independent jobs. The workbook owner must not edit or run schedule writers during the window. If any writer cannot be fenced and drained, stop. The current repository cannot attest global exclusion. |

The external integration prerequisite is an authenticated extension of the
existing `roster_drain` reply on the already deployed standalone writer:

```json
{"idle":true,"nonce":"echoed request nonce","writeDisabled":true,"blockedThrough":1893456000000}
```

`blockedThrough` is an absolute Unix timestamp in milliseconds, not a sample
value to copy into production. It must be derived from a durable local
fence, checked under the independent writer's own lock. Every mutation
branch, including dispatch, restore and any pilot or legacy path, must
refuse new writes for that period. The drain must reject an unresolved or
in-flight operation, and the fence must not be removable early by the
normal Leave workflow. Nonce echo is needed for freshness; it does not
replace token authentication. Rehearse this against a disposable workbook
and independently verify both direct ingress paths and triggers. No new
service, database, or spreadsheet tab is required. Do not fabricate the
reply or use a plain proxy that only asserts the fields.

## Deployment with publishing still off

1. Record the active Apps Script version, Worker revision, and GitHub Pages
   commit. Keep the existing deployment URLs, secrets, and team settings.
   Leave `04_Schedule_Master_BACKUP` untouched.
2. On staging, compare against the currently deployed Apps Script source.
   Apply the reviewed `backend/Code.gs` diff (two legacy ingress checks and
   the publishing action allowlist); do not overwrite unrelated editor
   changes. Replace `RosterPublish.gs` and `RosterPublishValidator.gs` with
   the complete files from the reviewed branch. The latter is generated
   from the latest January rules; do not add the JS source as an Apps Script
   file. Repeat on the existing production deployment only after release
   approval, keeping its web app URL. Smoke-test authenticated roster reads
   and unrelated portal behavior with publishing disabled.
3. Deploy the reviewed `worker/staff-portal-api-v2.mjs` to the existing
   Worker only after approval. Preserve `GAS_URL`, the bridge key and origin,
   existing ingress configuration, and `ROSTER_ENABLED`. Keep
   `ROSTER_PUBLISH_ENABLED=0`. Do not replace the hardcoded upstream
   arrangement if the active Worker uses one; apply only the route diff.
4. Merge the reviewed branch only after approval. GitHub Pages continues to
   build from `main`. Confirm the expected build SHA and compare published
   assets; leave `js/roster-live-config.js` at `rosterPublishEnabled = false`.

## First manual publish after independent approval

1. The roster dispatcher reads **Document Properties**, not the Script
   Properties list. Use the existing private configuration mechanism.
   Set `ROSTER_PUBLISH_ENABLED` to the string `"0"` until the gates below
   are satisfied. Preserve unrelated properties. Do not paste any secret
   into source or chat.
2. In the Staff Portal's Document Properties, configure
   `ROSTER_LEAVE_FENCE_URL` as the verified existing standalone Apps Script
   `/exec` URL and `ROSTER_LEAVE_FENCE_TOKEN` as its existing private
   64-hex writer token. Then set `ROSTER_SCHEDULE_FENCE` to
   `{"team":"Affiliate","month":"2027-01","closedAt":<now-ms>,"until":<end-ms>}`
   using real timestamps, with a maximum one-hour window. Do not write
   the server's observation property. A fence keeps legacy writes paused even
   after its publishing deadline; remove it only during safe closeout.
3. Verify external exclusion and the storage/backup checklist above. Only
   after these pass and the owner approves enabling: set
   `ROSTER_PUBLISH_ENABLED="1"` in Document Properties and in Cloudflare,
   and release the reviewed frontend enablement. Open **Review schedule
   changes** once to start the local drain timer. Allow ten minutes, then
   retry the review. The verifier requires at least ten minutes left in the
   window, including before any write. If there is insufficient time, start
   a new verified window; do not backdate timestamps or edit receipts.
4. Recover the exact local draft, confirm the team/month/staff and the
   manual `Future_Leave_Requests` check, then **Preview > Review schedule
   changes > Review for Super Admin Approval**. Review all dated exceptions
   and the exact configuration before **Approve Exact Roster**. The server
   keeps a compact scoped approval (actor, time, exceptions and digest).
   A changed source, configuration or roster invalidates it. New approvals
   expire after 24 hours; preview tickets after five minutes. No manual
   `ROSTER_PUBLISH_RULES_*` setup is required. The older server-owned
   configuration format is retained for previously provisioned environments.
   Dated caps are compared against inherited rules; an older local,
   date-specific cap is not reconstructed from the final draft.
5. Verify the preview counts and changed rows. Acknowledge the leave
   reminder, then manually select **Publish Final Roster** once. A verified
   receipt alone is success. Save the operation ID. If the response is
   lost, use **Check Operation Status**, not a fresh submission. If
   uncertain, keep both fences active and let a Super Admin reconcile.
6. Compare the receipt counts and staff/date/shift tuples against the
   complete selected scope in `04_Schedule_Master`. Compare existing
   leave, prior months, and the other team to the protected baseline.
   Check overnight and minute-precision time values. After verification,
   disable publishing, remove the Staff Portal fence, and resume Leave.

## Rollback

Disable new submissions without discarding operation status or reconciliation
while a write is uncertain. Keep both fences, the before-image journal, and
the backup. Reconcile and restore only reviewed rows still matching their
after-images. Then return the Worker and Apps Script to their recorded
versions on the same URLs and revert the Pages release. Verify the portal
and only then remove the fences and resume Leave. Reverting code alone does
not revert sheet cells.
