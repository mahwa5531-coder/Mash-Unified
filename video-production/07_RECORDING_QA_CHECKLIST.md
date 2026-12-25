# 07 — Recording QA Checklist

Verify **before** handing footage to editing:

- [ ] No real client names, GSTINs, emails, API keys, or personal folder paths visible anywhere on screen.
- [ ] No notifications, taskbar popups, or unrelated windows appeared.
- [ ] Window stayed fixed at native 16:9 size (no resizing, no zoom jumps).
- [ ] Cursor remained visible and moved deliberately (no erratic shaking).
- [ ] Both input files (`Purchase_Register.xlsx`, `GSTR2B_Extract.xlsx`) were read live by the agent.
- [ ] Composite matching key `(normalized invoice, normalized GSTIN)` was used.
- [ ] Totals tie exactly: PR **₹92,000**, 2B **₹55,000**, Net diff **₹37,000**.
- [ ] All 4 classifications match `06_EXPECTED_RESULTS.md` (`INV-1001`, `INV-1002`, `INV-1003`, `INV-9999`).
- [ ] No false claims of fraud, legal ITC eligibility, or statutory non-compliance.
- [ ] `GSTR2B_Reconciliation.xlsx` (3 sheets) and `GSTR2B_Reconciliation_Workpaper.md` exist on disk.
- [ ] Clicking `GSTR2B_Reconciliation.xlsx` opened and rendered cleanly in the Right Sidebar viewer.
- [ ] No blank screen, unhandled error banner, or dropped frames in the MKV/WEBM file.
