import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { mask, scanText, scanTrackedFiles } from './secret-scan.mjs';

// Fake values are built from pieces so this file does not trip the scan itself.
const anthropic = ['sk', 'ant', 'api03', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4'].join('-');
const github = 'ghp' + '_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
const aws = 'AKIA' + 'IOSFODNN7ABCDEFG';
const cw = 'cwt' + '_' + 'Zx9yW8vU7tS6rQ5pO4nM3lK2jI1h';
const privateKey = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
const url = 'postgres' + '://app:' + 'Tr0ub4dor' + '@db.internal:5432/app';
const figma = 'figd' + '_' + 'Q7wE9rT2yU4iO6pA8sD0fG1hJ3kL5zX';
const slackHook = 'https://hooks.slack.com/services/' + 'T0A1B2C3D/B4E5F6G7H/' + 'a1B2c3D4e5F6g7H8i9J0k1L2';
const teamsHook = 'https://acme.webhook.office.com/webhookb2/' + '1f2e3d4c-aaaa@5b6a7c8d-bbbb/IncomingWebhook/' + '0123456789abcdef0123456789abcdef/9e8d7c6b-cccc';
const workflow = 'https://prod-12.westus.logic.azure.com:443/workflows/' + '3a9c1e/triggers/manual/paths/invoke?api-version=2016-06-01&sp=%2Ftriggers&sv=1.0&sig=' + 'Zq1Wx2Ec3Rv4Tb5Yn6Um7Ik8Ol9Pa0Sd1Fg2Hj3Kl';

describe('secret scan', () => {
  it('finds provider keys, tokens, private keys and passwords in URLs, and masks them', () => {
    const text = [`key: ${anthropic}`, `token=${github}`, aws, `auth: Bearer ${cw}`, privateKey, `url: ${url}`].join('\n');
    const findings = scanText(text, { file: 'x.yaml' });
    assert.deepEqual(
      findings.map((f) => [f.rule, f.line]),
      [
        ['Anthropic API key', 1],
        ['GitHub token', 2],
        ['AWS access key id', 3],
        ['Chainwright API token', 4],
        ['Private key', 5],
        ['Password in a connection URL', 6],
      ],
    );
    for (const f of findings) {
      assert.match(f.masked, /^[^*]{4}\*+$/, 'only the first four characters are shown');
      assert.deepEqual(f.where, { file: 'x.yaml' });
    }
  });

  it('finds the Figma, Slack and Teams values Phase 2 added (slice 18.1)', () => {
    const findings = scanText([`token: ${figma}`, `url: ${slackHook}`, teamsHook, workflow].join('\n'));
    assert.deepEqual(
      findings.map((f) => [f.rule, f.line]),
      [
        ['Figma access token', 1],
        ['Slack webhook URL', 2],
        ['Teams webhook URL', 3],
        ['Signed workflow URL (Teams, Power Automate)', 4],
      ],
    );
    assert.deepEqual(scanText(['figd_test', 'https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXXXXXXXXXXXXXX', 'invoke?sig=...'].join('\n')), []);
  });

  it('skips placeholders, variables and lines marked as deliberately fake', () => {
    const text = [
      'ANTHROPIC_API_KEY=sk-ant-...',
      'url: postgres' + '://app:${secrets.db}@db:5432/app',
      'url: postgres' + '://app:CHANGE_ME@db:5432/app',
      'url: https' + '://user:<password>@host',
      `token: ${cw} # secret-scan: allow`,
      'plain text with cwt_short and sk-nothing',
    ].join('\n');
    assert.deepEqual(scanText(text), []);
  });

  it('masks a value to its first four characters', () => {
    assert.equal(mask('abcdefghijkl'), 'abcd********');
    assert.equal(mask('abcdef'), 'abcd****');
  });

  it('scans the files Git tracks, not untracked ones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cw-secret-scan-'));
    try {
      const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
      git('init', '-q');
      writeFileSync(join(dir, 'tracked.txt'), `aws: ${aws}\n`);
      writeFileSync(join(dir, 'untracked.txt'), `aws: ${aws}\n`);
      writeFileSync(join(dir, 'binary.bin'), Buffer.concat([Buffer.from([0]), Buffer.from(aws)]));
      git('add', 'tracked.txt', 'binary.bin');
      const findings = scanTrackedFiles(dir);
      assert.deepEqual(findings.map((f) => `${f.where.file}:${f.line} ${f.rule}`), ['tracked.txt:1 AWS access key id']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
