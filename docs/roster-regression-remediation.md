# Roster publishing regression remediation

Baseline: Staff Portal PR #13 at `7a6e08a`. The twelve failures
reproduced before this remediation. The Leave writer is unchanged.

| Regression | Classification and evidence | Resolution |
| --- | --- | --- |
| Affiliate configured pair-eve adjustments and CSP overnight rest | Implementation. January continuity (`a6a3f12`) retained the temporary eve shift as the primary and replaced configured transition restrictions with hardcoded defaults. The approved rules preserve both monthly primary and configured transition restrictions. | Track the primary separately and allow only configured Affiliate pairs within the approved list. Preserve the existing CSP elapsed-rest check. |
| Permitted Sunday shift change and next-week Monday/Tuesday OFF | Implementation. Returning to the primary after the required OFF pair was checked as another transition. | Keep the cross-week OFF carry; reset the working cycle, not the monthly primary. Test disallowed primary changes separately. |
| Disabled GY in monthly/sequential/repair plans | Implementation. The fixture's manual witness was rejected at a provisional next-month boundary before any of its generation assertions could run. The old monthly primary carried into the next month's provisional completion. | Start a new monthly primary at the boundary while retaining rest, observed adjacent shifts, streak, and OFF continuity. Continue to check all generation paths for disabled GY and protected leave. |
| Coordinated cap raises and flexible targets | Outdated metric expectation. The before figure counts PM shifts in an over-cap, infeasible roster. PM priority is a soft objective, not an instruction to retain or exceed the number of illegal PM assignments; see the approved constraints in the project's Phase 1 notes and the PM-priority scoring in the optimizer. | Verify that the final candidate uses a dated increase beyond the previous cap on that date and meets every original PM minimum, with no change to minimums, locks, OFF or leave and zero blockers. |
| Desktop failed/second trial and atomic undo | Stale UI expectation. January's recovery drill-down can review an incomplete or partial trial before applying; initial trial has not mutated the draft. | Verify the partial review and discard, then review and apply the combined trial explicitly; keep existing undo and draft-state checks. |
| Mobile full provisional preview | Stale UI test. January places the disabled approval control under “Review Suggestions.” | Open the disclosure and verify the control remains disabled and publication unavailable. |
| Desktop coordinated cap review | Stale UI test. “Recommended Adjustments” is inside the same disclosure. | Open it and verify the exact-day review, deliberate approval and undo. |
| Mobile selection and flexible caps | Stale UI test. Recommendations and edit settings are inside the disclosure, including after backing out of a trial. | Open it on each navigation; retain the multi-select, discard, minimum and cap checks. |
| Month-only relief plus targeted caps | Stale UI test. Temporary relief is among the disclosed recommendations. | Open it; continue to verify combined coverage and undo. |
| Balanced preview and confirmation warnings | Stale UI label. January's “Review confirmation” presents blocked and successful flows without suppressing reasons. | Verify the blocked state, no publishing action, and later accessible confirmation and simulated publish. |
| Full fixture staff allocation | Stale UI test. “Test Staff Allocation” is in the disclosed recommendations. | Open it without mutating assignments; verify approval, allocation, leave, and undo. |
| Partial fixture staff allocation | Stale UI test. Same disclosure; January explicitly permits preview of a provisional draft without certification. | Verify preview shows mandatory blockers and cannot confirm or publish, then retain protected leave and undo checks. |

Final isolated verification: Staff Portal 181 passed, zero failed, one
skipped (the optional credential-gated disposable Google Sheets adapter
test); Leave Management 125 passed, zero failed, zero skipped. The Staff
suite included the real companion writer source through `LEAVE_WRITER_SOURCE`.
The Leave repository's local CI checks and its GitHub check on PR #26 passed.

The Staff Portal Apps Script source and generated validator must be released
together. A real workbook integration test is an independent staging gate;
the automated cross-repository test uses isolated writer and workbook mocks.
