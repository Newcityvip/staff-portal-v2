# Roster publishing release runbook

**Publishing stays off.** This runbook is for a separately approved
release. A green isolated suite does not prove that all writers on the
production workbook are fenced.

Review [Staff Portal PR #13](https://github.com/Newcityvip/staff-portal-v2/pull/13)
with [Leave Management PR #26](https://github.com/Newcityvip/staff-leave-management-v1/pull/26).

## Writer inventory

| Writer | Control |
| --- | --- |
| Staff Portal CSV import and single-staff update | Both existing Apps Script ingress routes, including the direct deployment URL, reject writes while the document fence property exists. The first scoped publish request records when it observed the fence. Wait ten minutes from observation for older requests to drain. |
| Independent Leave writer | `Newcityvip/staff-leave-management-v1/integrations/roster-writer/Code.gs` writes for Leave approval, cancellation restore, and the pilot. All three write paths check the durable fence under the same lock that grants it. The Leave mirror integration reads Schedule Master and is not this writer. The queue preserves a positively refused dispatch or restore for retry. A lost acknowledgement still follows existing verify-only recovery. |
| Direct workbook editing, other projects/triggers, alternate deployed versions, service accounts, and external Sheets API clients | Not covered by either fence. Inventory all these with the workbook owner. Restrict competing edit principals as applicable, pause and drain jobs, retire routes that can still write using older code, and verify that no direct owner edits will occur. Stop if exclusion cannot be verified. Leave the existing backup tab untouched. |

The authenticated writer actions are `roster_publisher_acquire`,
`roster_publisher_status`, and `roster_publisher_release`. Proof is bound
to the challenge nonce, exact window UUID and exact deadline. Acquisition
rejects a competing fence or an unresolved in-flight journal and stores the
hold before returning proof. The window expiry stops **new Staff Portal
publishes**; it does not resume Leave writes into a potentially uncertain
operation. The owner closes the window after verification or a confirmed
no-write. The close marker blocks new Staff Portal claims before Leave
is released, and release is idempotent. A released window cannot be
reopened by a delayed request. The Leave Portal's ordinary pause/resume
controls cannot release this fence.

## Regression evidence

See the [per-test root causes and resolutions](roster-regression-remediation.md).
Run both complete suites at the exact two reviewed heads before release
and do not proceed with a failing policy, workflow, or fence test. The
credential-gated Google Sheets adapter test is optional in local CI;
it is not a substitute for rehearsing the actual Apps Script writer with
both applications against a disposable workbook before production.

## Staging and release order, with publishing off

1. Stage both draft heads against disposable data, not the production
   workbook. Record active Apps Script versions, Cloudflare revisions, and the Pages
   commit. Keep existing deployment URLs, secrets and bindings. Do not
   modify or delete `04_Schedule_Master_BACKUP`.
2. After a later explicit release approval, merge Leave PR #26 first.
   Deploy its reviewed worker changes in `src/roster-control.ts`,
   `src/roster-writeback.ts`, and `src/records.ts` first. Preserve the existing
   D1 database, calendar, Telegram, cron, mirror and Worker bindings; use the
   current production deployment configuration, not the repo's default
   Telegram-disabled dry-run configuration. Then
   replace **only** the standalone writer `integrations/roster-writer/Code.gs`
   on the existing writer deployment. Do not replace the mirror project.
   Keep its existing `ROSTER_WRITE_MODE=standalone`. Set
   `ROSTER_PUBLISH_FENCE_TOKEN` in the standalone writer's **Script
   Properties** to a new independent private 64-hex secret, different
   from `LEAVE_WRITE_TOKEN`. Do not put the secret in source or chat.
3. On the existing Staff Portal Apps Script deployment, apply the reviewed
   `backend/Code.gs` diff, then replace `RosterPublish.gs` and
   `RosterPublishValidator.gs` from the reviewed branch. The validator is
   generated; do not upload the JS entry point. Set
   `ROSTER_LEAVE_FENCE_URL` to the verified standalone writer `/exec` URL
   and `ROSTER_LEAVE_FENCE_TOKEN` to the matching dedicated token in
   Staff Portal **Document Properties**. Use the existing private settings
   mechanism. Keep `ROSTER_PUBLISH_ENABLED="0"`.
4. Apply the reviewed publish-route diff to the existing Staff Portal
   Worker, preserving its `GAS_URL`, IP trust, signing secret, and all
   unrelated settings. Keep Worker `ROSTER_PUBLISH_ENABLED=0`. Verify
   authenticated reads and legacy behavior on both systems. Merge Staff
   Portal PR #13 last, only after those compatibility checks pass: merging
   `main` triggers GitHub Pages. Keep `rosterPublishEnabled=false`,
   verify the build SHA and public asset hashes, then verify draft
   recovery and simulated confirmation. Enablement requires separate
   approval and the verified maintenance controls below.
5. Rehearse with a disposable workbook. In Staff Portal V2, run:
   `LEAVE_WRITER_SOURCE=<absolute path to companion Code.gs> node --test tests/roster-live.test.cjs tests/roster-publish-policy.test.cjs tests/roster-publish.test.cjs`.
   Set the environment variable using your shell's equivalent syntax.
   Run the Leave repo tests and type checks too. Test approved leave and
   cancellation while fenced, client response loss, expired recovery,
   release and safe resume. Validate the manual controls independently.

## First manual publish after approval

1. Pause Leave schedule sync using its existing UI and wait until the drain
   reports safe. Account for approved queued leave: never overwrite a
   pending leave commitment. Maintain the separate manual
   `Future_Leave_Requests` check. Fence and drain manual/external writers.
2. Set Staff Portal Document Property `ROSTER_SCHEDULE_FENCE` to
   `{"id":"<new UUID>","team":"Affiliate","month":"2027-01","closedAt":<now-ms>,"until":<end-ms>}`.
   Use real timestamps, at most a one-hour window, and an expiry later
   than the previous window's. Do not set or edit server journal,
   observation or close-marker properties. Only with approved enablement,
   set the two publishing flags to `1` and enable the reviewed frontend.
   Start the drain timer with one **Review schedule changes** request.
   Retry after ten minutes; at least ten minutes must remain before new
   writes can start.
3. Resume the intended local draft. Review the correct team and month,
   exact dated exceptions, row changes and the full approved configuration.
   Complete **Review for Super Admin Approval** and **Approve Exact Roster**;
   no manual `ROSTER_PUBLISH_RULES_*` is needed for the signed approval.
   Prior server-owned configuration is still supported. Dated caps are
   compared against inherited rules, not an unrecoverable prior local edit.
4. Acknowledge the required leave reminder and select **Publish Final Roster**
   once. Success requires a verified receipt. Save the operation ID.
   Compare write counts, staff/date/shift, exact overnight start/end times,
   pre-existing leave, other teams, and historical months in the sheet
   against the reviewed plan and protected baseline.
5. If the response is lost, check status and reconcile with Super Admin.
   Do not resubmit a new write. Leave both fences in place even if the
   window expires. If recovery is inconclusive, stop and retain journals
   and before-images; reconcile through the established owner procedure.
6. After a verified outcome, confirmed no write, or an unused expired
   window, an Apps Script project owner runs `rosterClosePublishingWindow_`
   from the **Staff Portal** editor. Require `released:true`; on uncertain
   reply, retry that same close. Then disable publishing on both sides,
   remove the Staff Portal fence property, confirm the Leave pause/drain
   status is safe again, and resume its queue. A queued job whose original
   schedule changed remains a visible revision conflict for review rather
   than overwriting the new roster.

## Rollback

Stop new submissions; keep status and recovery reachable while an outcome
is uncertain. Keep both fences in place and preserve the receipt, raw
before-images, and existing backup. Only restore reviewed rows that still
match their after-images. After reconciliation, confirm the coordinated
close and then restore the previous Apps Script versions on the same URLs,
Worker revisions, and Pages commit. Verify both systems before reopening
other writers or resuming Leave. Reverting code does not revert sheet cells.
