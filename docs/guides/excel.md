# Tests in Excel

Business testers often plan and review tests in a spreadsheet. `cw export` writes Chainwright tests as an Excel
workbook they can read, filter and comment on: one row per step, in plain words. Reading a sheet back into tests
(`cw import`) follows in build plan slice 15.1b. How it works is in
[ADR 0052](../adr/0052-tests-as-sheets.md).

## Export

```bash
cw export flows --out payments-tests.xlsx
```

The workbook has one sheet, **Tests**, with a bold header row that stays in view while you scroll:

| Column | What it holds |
|---|---|
| Test | The flow's name, such as *Agent cash-out* |
| Test id | The flow's `id`, such as `payments.cash-out` |
| File | The flow file |
| Part | *Setup*, *Steps* or *Teardown* (cleanup that always runs) |
| Step | The step's sentence (`name`), such as *The customer confirms the cash-out* |
| Step id | The step's `id` |
| Channel | *API*, *Database*, *USSD*, *SMS*, *Web*, *Mobile* or *Performance* |
| What it does | The step's plain-English `intent` |
| Expected result | The step's `expected`, or its checks in words: `status is 200; body.state is COMPLETED` |

Give several paths to export several folders into one sheet. Files with mistakes are left out and listed, so fix
them with `cw validate` and export again. `--force` replaces a sheet that exists.

## The expected result in a flow

A step can say what should happen in plain English with `expected`:

```yaml
- id: verify_db
  name: The wallet balance goes down
  channel: db
  intent: Read the customer's wallet balance
  expected: The balance is 500 plus the fee less than before
```

`expected` checks nothing by itself; `cw author` turns it into `assert` checks, with the intent. When a step has
no `expected`, the export describes its checks instead, so a business tester sees what the step verifies.

## Files

The workbook is a standard `.xlsx` file that Excel, LibreOffice Calc, Numbers and Google Sheets open. Cells are
plain text; nothing in the sheet runs.
