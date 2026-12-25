# 06 — Expected Results & Exact Demo Prompt

## Exact Prompt to Enter (type naturally — do not paste)
> Review Purchase_Register.xlsx and GSTR2B_Extract.xlsx in the current workspace. Reconcile the records using normalized invoice number and supplier GSTIN together. Identify exact matches, tax amount differences, purchase-register-only records and GSTR-2B-only records. Calculate differences and independently verify record counts and totals. Preserve source values and references. Generate GSTR2B_Reconciliation.xlsx with Summary, Reconciliation and Exceptions worksheets, plus GSTR2B_Reconciliation_Workpaper.md documenting the scope, methodology, results, limitations and items for auditor review. Label all conclusions as a draft for auditor review. Do not infer fraud, legal ITC eligibility or statutory non-compliance. Do not use external web sources.

## Independently Verified Expected Figures
- **Purchase Register:** `3` records | Total tax = **₹92,000.00**
- **GSTR-2B Extract:** `3` records | Total tax = **₹55,000.00**
- **Net Difference (PR − 2B):** **₹37,000.00** (`+2,000` on `INV-1002` + `50,000` on `INV-1003` − `15,000` on `INV-9999`)

| Invoice | Supplier GSTIN | PR Tax (₹) | 2B Tax (₹) | Diff PR − 2B (₹) | Expected Classification |
| :--- | :--- | ---: | ---: | ---: | :--- |
| `INV-1001` | `DEMO-GSTIN-001` | 18,000.00 | 18,000.00 | 0.00 | Exact Match |
| `INV-1002` | `DEMO-GSTIN-002` | 24,000.00 | 22,000.00 | 2,000.00 | Tax Amount Difference |
| `INV-1003` | `DEMO-GSTIN-003` | 50,000.00 | — | 50,000.00 | Purchase Register Only |
| `INV-9999` | `DEMO-GSTIN-004` | — | 15,000.00 | -15,000.00 | GSTR-2B Only |

## Required Outputs (agent-generated)
- `GSTR2B_Reconciliation.xlsx` with worksheets: **`Summary`**, **`Reconciliation`**, **`Exceptions`**.
- `GSTR2B_Reconciliation_Workpaper.md` labeled **Draft for Auditor Review** (no claims of fraud, legal ITC eligibility, or statutory non-compliance).
