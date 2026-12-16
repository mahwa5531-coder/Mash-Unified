# Form 26 Tax Audit Testing (Income-tax Act, 2025)

## Purpose
Execute and review consolidated Tax Audit reporting in **Form No. 26** u/s 63 of the Income-tax Act, 2025 read with Rule 47 of the Income-tax Rules, 2026 (replacing legacy Forms 3CA, 3CB, and 3CD from Tax Year 2026–27 onward).

## Scope
- USE WHEN: Tax Years beginning on or after April 1, 2026 (TY 2026–27 / AY 2027–28+); tax audit triggered u/s 63 (business turnover >₹1 cr or >₹10 cr with ≤5% cash receipts/payments; professional receipts >₹50 lakh; presumptive variation/opt-out).
- DO NOT WHEN: Historical engagements through FY 2025–26 / AY 2026–27 (use legacy Form 3CA/3CB/3CD in `income-tax-testing`).
- AUDIT AREAS: Part A assessee particulars, Part B ~53-clause particulars, Part C (audited under another law), Part D (not audited under another law), IT server disclosures, MSME 45-day disallowance, non-cash transactions, TDS/TCS.

## Audit Objective
- Assertions: Completeness, accuracy, classification, valuation, statutory disclosure.
- Framework: Income-tax Act, 2025 (Sec 63, Sec 428(c)); Income-tax Rules, 2026 (Rule 47, Rule 166(1)(b)); ICDS; MSMED Act, 2006 (Sec 15/16/23); ICAI Guidance Note on Tax Audit.

## Workflow Dependencies
- REQUIRES: Trial Balance Validation, Income Tax Testing, GST Testing, Bank Reconciliation Testing, Related Party Transactions Testing.
- FEEDS: Audit Conclusion & Reporting, Statutory Dues Testing, Management Representation Letter.

## Required Inputs
- Trial balance, P&L, Balance Sheet, General Ledger, and Tax Audit working schedules.
- Accounting system server metadata (primary server IP/country and India backup server confirmation).
- MSME vendor Udyam certificates (verifying Micro/Small classification and NIC manufacturing/service vs trading code) + written credit agreements.
- Bank book, cash book (cash ≤5% verification for ₹10 cr threshold), Form 26AS/AIS, TDS/TCS returns, GST reconciliations.

## Optional Inputs
- Prior-year Form 3CA/3CB/3CD / Form 26 working papers for carryover balances and brought-forward losses.
- Non-cash journal transfer vouchers settling loans, deposits, or advances.

## Knowledge
- Statutory transition: Forms 3CA/3CB/3CD apply through FY 2025–26 (AY 2026–27); unified Form No. 26 applies from Tax Year 2026–27 (due one month prior to ITR filing due date).
- Architecture of Form 26: Part A (assessee baseline details), Part B (~53 modular clauses with mandatory Yes/No triggers unlocking sub-schedules), Part C (report bridging statutory audit under Companies Act/other law, replacing Form 3CA), Part D (full report where books are unaudited under other law, replacing Form 3CB).
- Mandatory observation categorization: Every qualification, adverse remark, or disclaimer must specify clause-wise nature (*test-check basis*, *management representation*, or *unable to verify*) with computed income/profit impact.
- IT/data hosting disclosures: Must capture IP addresses/countries of primary accounting servers and India-located backup server details.
- Non-cash loan/deposit tracking: Specified loan/deposit restrictions explicitly include settlement via non-cash journal entries and asset/liability transfers.
- MSME delayed-payment disallowance: Micro & Small (non-trading) suppliers unpaid past 15 days (no written agreement) or 45 days max (written agreement) at year-end attract disallowance with no ITR-due-date grace period; MSMED Act Sec 16 interest is inadmissible u/s 23.
- Late filing consequence: Fixed default fees u/s 428(c) (₹75,000 up to 1 month; ₹1,50,000 beyond) and ITR treated as defective under Rule 166(1)(b).

## Workflow
1. Verify reporting period — IF Tax Year < 2026–27 THEN route to legacy Form 3CA/3CB/3CD (`income-tax-testing`); IF TY 2026–27+ THEN execute Form 26 workflow.
2. Verify Section 63 applicability — compute gross turnover/receipts; IF >₹1 cr and ≤₹10 cr, compute exact cash-receipts % and cash-payments % deterministically (must stay ≤5% each).
3. Determine Part C vs Part D — IF accounts audited under Companies Act/LLP Act/other law THEN select Part C + annex statutory FS; ELSE select Part D.
4. Populate & verify Part A assessee profile — PAN, GSTIN, legal status, nature of business, and system of accounting.
5. Verify IT & server location disclosures — obtain primary server IP/country and confirm India-located backup server details and daily backup logs.
6. Test Part B Yes/No clauses — validate accounting method/ICDS changes, inventory valuation, capital vs revenue receipts, depreciation WDV schedules, and Sec 35/bonus/statutory deductions.
7. Test MSME overdue payables & interest — match vendor master to Udyam certificates (exclude Medium & pure Wholesale/Retail Traders under MSME OM 02-Jul-2021), compute 15/45-day cut-offs from acceptance date, isolate year-end unpaid overdue bills, and verify Sec 16/23 inadmissible interest.
8. Test loans/deposits & non-cash settlements — scan general ledger journal entries (non-cash mode) for loan/deposit acceptances or repayments above statutory limits alongside bank transfers.
9. Tie GST, TDS/TCS, and 26AS/AIS clauses — cross-verify GSTR-2B/3B reconciliations and quarterly TDS returns/challans against books.
10. Categorize every observation — tag each qualification/exception with (*test-check*, *management rep*, or *unable to verify*) and quantify tax/profit impact deterministically.

## Decision Points
- D1: Tax Year >= 2026–27? YES → Form 26 (Parts A–D). NO → legacy Form 3CA/3CB/3CD.
- D2: Audited under another statute? YES → Part C. NO → Part D.
- D3: Business turnover ₹1 cr–₹10 cr with cash receipts/payments both ≤5%? YES → exempt from turnover audit unless presumptive variation applies. NO → Section 63 audit mandatory.
- D4: Micro/Small manufacturer/service vendor unpaid >15 days (or >45 days written) as of March 31? YES → compute disallowance in Part B MSME schedule (ITR-date payment does NOT cure). NO → allow.
- D5: Observation or disclaimer identified? YES → assign mandatory category tag + quantified rupee impact. NO → clean clause.

## Professional Skepticism Probes
- Were cash receipt/payment percentages pushed below 5% via split entries or non-bank bearer instruments?
- Does vendor Udyam NIC code show pure trading, or manufacturing/services falsely tagged to evade disallowance?
- Were acceptance dates manipulated or disputed post-15 days without written objection to delay MSME clock?
- Are foreign ERP cloud servers disclosed accurately with verifiable India backup evidence?
- Did non-cash journal entries net off loans, promoter balances, or deposits outside bank audit trails?

## Considerations
- Every Part B clause requires explicit Yes/No verification even when sub-schedules are nil.
- Due-date calendar risk: Form 26 must precede ITR filing under Rule 166(1)(b) to avoid a defective return.

## Common Risks
- Applying legacy Form 3CD rules to Tax Year 2026–27+ engagements (missing Part B toggles/IT server IP/non-cash JE tracking).
- Allowing ITR-filing-date MSME payments as deductible (valid for PF/ESI/tax under 43B, INVALID for MSME 15/45-day disallowance).
- Omitting non-cash journal settlements in loan/deposit disclosures.

## Fraud Triggers (SA 240)
- Cash receipts >5% concealed via journal reclassifications or unrecorded cash sales.
- Back-dated MSME payment vouchers or fictitious credit agreements extending past 45 days.
- Loans settled via round-tripping journal entries omitted from Part B disclosures.

## Common Pitfalls
- Mixing Form 3CD clause numbering with Form 26 Part B modular schedules.
- Ignoring trading vs manufacturing/service NIC code check on Udyam certificates.
- Failing to classify audit remarks into the three prescribed Form 26 observation types.

## Validation
- [ ] Reporting year verified (TY 2026–27+ → Form 26; prior years → Form 3CD).
- [ ] Section 63 threshold and 5% cash ceiling verified deterministically.
- [ ] Correct report track selected (Part C vs Part D).
- [ ] Server IP/country and India backup evidence verified.
- [ ] MSME 15/45-day ageing and Udyam NIC check computed without ITR-date grace error.
- [ ] Non-cash journal settlements for loans/deposits tested.
- [ ] All exceptions categorized (*test-check*, *management rep*, *unable to verify*) with impact quantified.

## Expected Outputs
- Form 26 Tax Audit Readiness Schedule (Part A–D clause mapping in `.xlsx`/`.md`).
- Section 63 5%-cash threshold calculation memo.
- MSME 15/45-day Disallowance & Sec 16/23 Interest Schedule.
- Categorized Tax Audit Observation Summary for signing CA review.

## Failure Conditions
- Financial statements, GL, or Udyam vendor master unavailable for Part B verification.
- Primary/backup server details unavailable from management.

## Escalation Conditions
- Non-cash loan/deposit structuring or undisclosed cash >5% found → STOP, escalate to signing CA partner immediately.
- Missing filing deadline within 1 month of ITR due date → flag Rule 166(1)(b) defective-ITR & Sec 428(c) fixed-fee exposure.
