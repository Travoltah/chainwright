#!/usr/bin/env node
/**
 * Writes deploy/compose/.env for a local stack (build plan slice 7.2): a copy of .env.example with a new random value
 * for every CHANGE_ME, and a bootstrap token for the first API calls. It never overwrites an existing .env.
 *
 *   npm run stack:env
 *
 * The values are for a stack on this machine only. Provider keys (NVIDIA_API_KEY and others) stay commented out;
 * add your own to .env afterwards.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** A random value of letters, digits, - and _ (base64url), long enough for every setting that asks for one. */
export function randomValue() {
  return randomBytes(32).toString('base64url');
}

/** The .env text: every CHANGE_ME value replaced, and CW_BOOTSTRAP_TOKEN set. */
export function fillEnv(example, random = randomValue) {
  let bootstrap = false;
  const lines = example.split(/\r?\n/).map((line) => {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (m && m[2].startsWith('CHANGE_ME')) return `${m[1]}=${random()}`;
    if (/^# ?CW_BOOTSTRAP_TOKEN=\s*$/.test(line)) {
      bootstrap = true;
      return `CW_BOOTSTRAP_TOKEN=${random()}`;
    }
    return line;
  });
  if (!bootstrap) lines.push(`CW_BOOTSTRAP_TOKEN=${random()}`);
  return lines.join('\n');
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const dir = fileURLToPath(new URL('../deploy/compose/', import.meta.url));
  const target = `${dir}.env`;
  if (existsSync(target)) {
    console.log('deploy/compose/.env already exists, so it was kept as it is. Delete it first to write a new one.');
  } else {
    writeFileSync(target, fillEnv(readFileSync(`${dir}.env.example`, 'utf8')), { mode: 0o600 });
    console.log('Wrote deploy/compose/.env with new random values. It is ignored by Git; keep it on this machine.');
    console.log('Next: cd deploy/compose && docker compose up -d (see docs/guides/getting-started.md).');
  }
}
