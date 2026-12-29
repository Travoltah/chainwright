# 0052: Tests as sheets: one row per step, a plain-English expected result, and cw's own .xlsx files

- Status: Accepted
- Date: 2026-12-29

## Context

Milestone 15 brings Chainwright tests to where business testers and test managers already work. The first step is
Excel (slices 15.1 and 15.1b): export tests to a sheet they can read, and import a sheet they wrote as tests with
plain-English steps for the AI Author. Such sheets nearly always have an *expected result* column. Flows had no
place for it: `intent` says what a step does, and `assert` holds machine checks, which business testers cannot
write.

## Decision

- A sheet has **one row per step**, with columns Test, Test id, File, Part, Step, Step id, Channel, What it does and
  Expected result (`SHEET_COLUMNS` in `@chainwright/flow-schema`). Repeating the test on every row keeps each row
  meaningful when a sheet is filtered or sorted.
- Steps gain an optional **`expected`**: the expected result in plain English. It never runs; the Author reads it
  with the intent and turns it into `assert` checks, and keeps it as written, as it does `name` and `intent`.
- Export writes `expected` when a step has one, and otherwise the step's checks in words (`status is 200`), so a
  sheet says what each step verifies. Import (15.1b) puts the column into `expected`.
- `cw import` finds columns by heading, in any order, and needs only Test, Step and Channel. Rows group into tests by
  Test id, or else Test; a row with both empty continues the test above. Missing ids are made from the names. Every
  imported step is plain English (`name`, `intent`, `expected`) for the Author.
- The sheet has no columns for a test's description, tags, requirement, data or context. When File names the flow a
  test came from, with the same id, import keeps those settings from it (data files found from the new folder), so
  the `${...}` values in exported checks still mean something.
- `cw export` writes `.xlsx` with a small writer and reader of its own (`apps/cli/src/xlsx.ts`, on `node:zlib`):
  text cells, a bold frozen header, wrapped text and column widths. The reader takes what Excel, LibreOffice and
  Google Sheets save back (shared strings, rich text, numbers).

## Consequences

- Business testers get a sheet without installing anything, and the same columns come back on import.
- A round trip keeps each step's name, intent and expected result; channel details and checks stay in the flow
  files, not in the sheet.
- Only what test sheets need is supported: no formulas, dates, merged cells or zip64 (very large files); a file cw
  cannot read is refused with a plain message.

## Alternatives considered

- **A spreadsheet library (ExcelJS, SheetJS):** more features than needed, with large dependency trees (ExcelJS) or
  a current version that is not published on npm (SheetJS). Writing and reading test sheets needs a few hundred
  lines on node:zlib.
- **CSV:** simpler, but Excel opens CSV with the wrong encoding and splits multi-line cells unless people import it
  by hand; business testers expect `.xlsx`.
- **Putting the expected result into `intent`:** a round trip would change the intent, and the Author could not tell
  what the step does from what must be true afterwards.
