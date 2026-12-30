#!/usr/bin/env node
/**
 * `npm run secret-scan`: looks for credentials committed to the repository (build plan slice 7.3).
 *
 *   node scripts/secret-scan.mjs            # the files Git tracks, as they are now
 *   node scripts/secret-scan.mjs --history  # every line ever added, in every commit on every branch
 *
 * It knows the formats of common provider keys (Anthropic, OpenAI, NVIDIA, AWS, GitHub, Google, Slack, Atlassian),
 * Chainwright's own API tokens, private keys, signed JSON web tokens and connection URLs with a password in them.
 * Findings show the file (and commit) and a masked value, never the whole secret. It exits with 1 when it finds any.
 *
 * A line that holds a deliberately fake value can say so with the comment `secret-scan: allow`.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Each rule: a name a person recognises, and the pattern of the value. */
export const RULES = [
  { name: 'Anthropic API key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: 'OpenAI API key', pattern: /\bsk-(?:proj-)?[A-Za-z0-9]{32,}/g },
  { name: 'NVIDIA API key', pattern: /\bnvapi-[A-Za-z0-9_-]{30,}/g },
  { name: 'AWS access key id', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: 'GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/g },
  { name: 'Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'Slack token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { name: 'Atlassian API token', pattern: /\bATATT3[A-Za-z0-9_=-]{40,}/g },
  { name: 'Figma access token', pattern: /\bfigd_[A-Za-z0-9_-]{20,}/g },
  { name: 'Slack webhook URL', pattern: /\bhooks\.slack\.com\/(?:services|workflows|triggers)\/T[A-Z0-9]+\/[A-Za-z0-9/]+\/[A-Za-z0-9]{20,}/g },
  { name: 'Teams webhook URL', pattern: /\.webhook\.office\.com\/webhookb2\/[^\s'"`]+\/IncomingWebhook\/[0-9a-f]{32}\/[^\s'"`]+/gi },
  { name: 'Signed workflow URL (Teams, Power Automate)', pattern: /\/workflows\/[^\s'"`?]+\/invoke\?[^\s'"`]*\bsig=([A-Za-z0-9_%-]{30,})/g },
  { name: 'Chainwright API token', pattern: /\bcwt_[A-Za-z0-9_-]{24,}/g },
  { name: 'Private key', pattern: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/g },
  { name: 'Signed JSON web token', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{20,}/g },
  { name: 'Password in a connection URL', pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/'"`]+:([^\s:@/'"`]{3,})@[^\s'"`]+/gi },
];

/** Values that are obviously placeholders, not secrets. */
const PLACEHOLDER = /CHANGE_?ME|example|placeholder|dummy|fake|x{4,}|\.{3}|<[^>]*>|\$\{|\$[A-Z_]+|%[A-Z_]+%|\*{3,}|•/i;
const ALLOW = /secret-scan:\s*allow/;

/** Masks a value: its first four characters, then stars. */
export function mask(value) {
  return `${value.slice(0, 4)}${'*'.repeat(Math.min(12, Math.max(4, value.length - 4)))}`;
}

/**
 * The findings in one text. `where` is copied into each finding (the file, and the commit for history scans).
 * @returns {{ rule: string, line: number, masked: string, where: Record<string, string> }[]}
 */
export function scanText(text, where = {}) {
  const findings = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (ALLOW.test(line)) return;
    for (const { name, pattern } of RULES) {
      for (const match of line.matchAll(pattern)) {
        // For URLs only the password part decides; for other rules, the whole match.
        const value = match[1] ?? match[0];
        if (PLACEHOLDER.test(value) || PLACEHOLDER.test(match[0])) continue;
        findings.push({ rule: name, line: index + 1, masked: mask(match[0]), where });
      }
    }
  });
  return findings;
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 });
}

/** Scans the files Git tracks, skipping binary files. */
export function scanTrackedFiles(cwd = process.cwd()) {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd, encoding: 'utf8' }).split('\0').filter(Boolean);
  const findings = [];
  for (const file of files) {
    let content;
    try {
      content = readFileSync(`${cwd}/${file}`);
    } catch {
      continue; // Deleted in the working tree.
    }
    if (content.includes(0)) continue;
    findings.push(...scanText(content.toString('utf8'), { file }));
  }
  return findings;
}

/** Scans every added line of every commit on every branch. Line numbers are within the commit's change to the file. */
export function scanHistory() {
  const log = git(['log', '--all', '-p', '--no-color', '--unified=0', '--no-ext-diff', '--format=commit %H']);
  const findings = [];
  let commit = '';
  let file = '';
  let added = [];
  const flush = () => {
    if (added.length > 0) findings.push(...scanText(added.join('\n'), { commit: commit.slice(0, 10), file }));
    added = [];
  };
  for (const line of log.split('\n')) {
    if (line.startsWith('commit ')) {
      flush();
      commit = line.slice(7);
    } else if (line.startsWith('+++ ')) {
      flush();
      file = line.slice(4).replace(/^b\//, '');
    } else if (line.startsWith('+')) {
      added.push(line.slice(1));
    }
  }
  flush();
  return findings;
}

function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== '--history');
  if (unknown.length > 0) {
    console.error(`Unknown option(s): ${unknown.join(' ')}. The only option is --history.`);
    process.exit(2);
  }
  const history = args.includes('--history');
  const findings = history ? scanHistory() : scanTrackedFiles();
  const scope = history ? 'the whole Git history' : 'the tracked files';
  if (findings.length === 0) {
    console.log(`No secrets found in ${scope}.`);
    return;
  }
  console.error(`Found ${findings.length} possible secret(s) in ${scope}:`);
  for (const f of findings) {
    const at = f.where.commit ? `commit ${f.where.commit}, ${f.where.file}` : `${f.where.file}:${f.line}`;
    console.error(`  ${at}: ${f.rule} (${f.masked})`);
  }
  console.error(
    'Remove the value, keep it in deploy/compose/.env or a secret file instead, and revoke it at its provider if it was ever pushed. ' +
      'If it is a made-up value for a test, add the comment "secret-scan: allow" on its line.',
  );
  process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
