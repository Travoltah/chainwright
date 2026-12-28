#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { main } from './main.js';

// cw new asks for values only in a terminal; piped or in CI it needs --set.
const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
const lines = terminal ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;

const code = await main(process.argv.slice(2), {
  ...(lines ? { ask: (question: string) => lines.question(question) } : {}),
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  env: process.env,
  cwd: process.cwd(),
  color: Boolean(process.stdout.isTTY) && !process.env['NO_COLOR'],
});
lines?.close();
process.exitCode = code;
