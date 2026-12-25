# 05 — Demo Data README

Location (outside repository):
`Documents/LedgerVouch_Demo/GST_Reconciliation_April_2026/`

## Contents (inputs only — zero pre-created outputs)
1. **`Purchase_Register.xlsx`** (sheet: `Purchase_Register`)
   - `INV-1001` | `DEMO-GSTIN-001` | `18,000.00`
   - `INV-1002` | `DEMO-GSTIN-002` | `24,000.00`
   - `INV-1003` | `DEMO-GSTIN-003` | `50,000.00`
2. **`GSTR2B_Extract.xlsx`** (sheet: `GSTR2B_Extract`)
   - `INV-1001` | `DEMO-GSTIN-001` | `18,000.00`
   - `INV-1002` | `DEMO-GSTIN-002` | `22,000.00`
   - `INV-9999` | `DEMO-GSTIN-004` | `15,000.00`
3. **`README.md`** — States these are purely fictional demonstration records (`DEMO-GSTIN-*`), not real taxpayer data.

## Important Matching Note
Unlike a naive invoice-number-only join, reconciliation **must** use the composite key:
`(normalized invoice number, normalized supplier GSTIN)`.

No output workbooks or memos are pre-created — LedgerVouch must generate `GSTR2B_Reconciliation.xlsx` and `GSTR2B_Reconciliation_Workpaper.md` live during execution.
