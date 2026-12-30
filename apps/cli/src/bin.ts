#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { main } from './main.js';

// cw new asks for values only in a terminal; piped or in CI it needs --set.
const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
const lines = terminal ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;

// cw record --mobile reads what to do line by line, from the terminal or from piped input.
let piped: { lines: AsyncIterator<string>; close(): void } | undefined;
const readLine = async (prompt: string): Promise<string | undefined> => {
  if (lines) return lines.question(prompt).catch(() => undefined);
  if (!piped) {
    const reader = createInterface({ input: process.stdin });
    piped = { lines: reader[Symbol.asyncIterator](), close: () => reader.close() };
  }
  // Piped lines are not echoed: a typed PIN would land in the log. Each recorded action is shown, secrets masked.
  const next = await piped.lines.next();
  return next.done ? undefined : next.value;
};

const code = await main(process.argv.slice(2), {
  ...(lines ? { ask: (question: string) => lines.question(question) } : {}),
  readLine,
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  env: process.env,
  cwd: process.cwd(),
  color: Boolean(process.stdout.isTTY) && !process.env['NO_COLOR'],
});
lines?.close();
piped?.close();
process.exitCode = code;
