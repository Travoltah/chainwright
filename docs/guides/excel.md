# Tests in Excel

Business testers often plan and review tests in a spreadsheet. `cw export` writes Chainwright tests as an Excel
workbook they can read, filter and comment on: one row per step, in plain words. `cw import` reads such a sheet,
or one a tester wrote, back into tests with plain-English steps that `cw author` compiles. How it works is in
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

## Import

```bash
cw import payments-tests.xlsx --out flows/imported
```

`cw import` writes one flow file per test into the folder, named as the File column says, or `<test id>.flow.yaml`.
Each row becomes a plain-English step: the Step column is its `name`, What it does its `intent` (the Step text when
empty) and Expected result its `expected`. Compile the steps with `cw author` before running them:

```bash
cw author flows/imported/cash-out.flow.yaml --write
```

A sheet a tester writes needs only the columns **Test**, **Step** and **Channel**; the others are optional and the
columns can be in any order. Rows are grouped into tests by Test id, or else by Test, and a row with both empty
belongs to the test above it, so a tester can name each test once:

| Test | Step | Channel | What it does | Expected result |
|---|---|---|---|---|
| Agent cash-out | The customer withdraws 500 at agent 40211 | USSD | Dial *123#, choose Withdraw, enter the agent and amount | The last screen says Transaction successful |
| | The wallet balance goes down | Database | Read the customer's wallet balance | It is 510 less than before |
| | The customer gets a receipt | SMS | Wait for the SMS to the customer | It says Withdrawn 500 |

Missing ids are made from the names (*Agent cash-out* becomes `agent-cash-out`, a step *The customer gets a
receipt* becomes `the_customer_gets_a_receipt`). Part is *Setup*, *Steps* (also when empty) or *Teardown*.

The sheet has no room for a test's description, tags, requirement, data or context. When the File column names the
flow a row came from (as in a sheet from `cw export`, run in the same folder) and that flow has the same test id,
`cw import` keeps those settings, and a data file is still found from the new folder. Otherwise add them to the
file by hand.

`cw import` says which rows it cannot use and why (an unknown channel, a step id used twice, a test with no
steps), and still writes the other tests. Options: `--out <folder>` (required), `--sheet <name>` (default: the sheet
named Tests, or else the first), `--force` (replace flow files that exist). Exit codes: `0` written, `1` a row or a
test had a problem (the others are written), `2` usage error, including flow files that exist.

Channel details and checks are not in the sheet, so an imported step is always plain English, even when it came
from a runnable step. Import into a new folder and compare, rather than over the flows a sheet came from.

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
