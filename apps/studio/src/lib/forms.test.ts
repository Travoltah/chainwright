import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { count, formatDate } from './format.js';
import { environmentBody, errorsFromApi, formFromEnvironment, placeIssues, secretField, settingField, slugify, type EnvironmentForm } from './forms.js';

const form = (over: Partial<EnvironmentForm> = {}): EnvironmentForm => ({ name: 'staging', settings: [], secrets: [], advanced: '', ...over });

describe('project form', () => {
  it('suggests a slug from the name', () => {
    assert.equal(slugify('Payments QA'), 'payments-qa');
    assert.equal(slugify('  Crédit & Épargne!! '), 'credit-epargne');
    assert.equal(slugify('---'), '');
    assert.equal(slugify('x'.repeat(80)).length, 63);
  });
});

describe('environment form', () => {
  it('shows an environment as rows, keeping numbers and true/false exact, and the other sections as YAML', () => {
    const f = formFromEnvironment({
      name: 'staging',
      env: { api: 'https://staging.example.com', port: 8443, mock: false },
      databases: { core: { host: 'db', port: 5432 } },
      secrets: ['portal_password'],
    });
    assert.deepEqual(f.settings, [
      { key: 'api', value: 'https://staging.example.com', kind: 'text' },
      { key: 'port', value: '8443', kind: 'json' },
      { key: 'mock', value: 'false', kind: 'json' },
    ]);
    assert.deepEqual(f.secrets, ['portal_password']);
    assert.equal(f.advanced, 'databases:\n  core:\n    host: db\n    port: 5432\n');
    assert.deepEqual(environmentBody(f).body, {
      env: { api: 'https://staging.example.com', port: 8443, mock: false },
      secrets: ['portal_password'],
      databases: { core: { host: 'db', port: 5432 } },
    }, 'round trip');
  });

  it('keeps the sms: section in the YAML box', () => {
    const sms = { inbox: 'http://telco-sim:8072', tokenSecret: 'telco_sim_token' };
    const f = formFromEnvironment({ name: 'stack', sms, secrets: [] });
    assert.equal(f.advanced, 'sms:\n  inbox: http://telco-sim:8072\n  tokenSecret: telco_sim_token\n');
    assert.deepEqual(environmentBody(f).body, { env: {}, secrets: [], sms }, 'round trip');
  });

  it('keeps the ussd: section in the YAML box, and puts its problems there', () => {
    const ussd = { url: 'http://demo-money:8070/ussd', serviceCode: '*123#' };
    const f = formFromEnvironment({ name: 'stack', ussd, secrets: [] });
    assert.equal(f.advanced, 'ussd:\n  url: http://demo-money:8070/ussd\n  serviceCode: "*123#"\n');
    assert.deepEqual(environmentBody(f).body, { env: {}, secrets: [], ussd }, 'round trip');
    const placed = placeIssues([{ field: 'ussd', message: 'ussd.url: Use the full address of the USSD application' }], f);
    assert.match(placed.fields['advanced'] ?? '', /ussd\.url/);
  });

  it('keeps the mobile: section in the YAML box, and puts its problems there', () => {
    const mobile = { server: 'http://appium:4723', appPackage: 'com.demo.agent', appActivity: '.MainActivity' };
    const f = formFromEnvironment({ name: 'devices', mobile, secrets: [] });
    assert.equal(f.advanced, 'mobile:\n  server: http://appium:4723\n  appPackage: com.demo.agent\n  appActivity: .MainActivity\n');
    assert.deepEqual(environmentBody(f).body, { env: {}, secrets: [], mobile }, 'round trip');
    const placed = placeIssues([{ field: 'mobile', message: 'mobile.platform: iOS is not built yet' }], f);
    assert.match(placed.fields['advanced'] ?? '', /mobile\.platform/);
  });

  it('keeps the perf: section in the YAML box, and puts its problems there', () => {
    const perf = { hosts: ['api.staging.internal'], maxUsers: 200, maxDuration: '15m' };
    const f = formFromEnvironment({ name: 'staging', perf, secrets: [] });
    assert.equal(f.advanced, 'perf:\n  hosts:\n    - api.staging.internal\n  maxUsers: 200\n  maxDuration: 15m\n');
    assert.deepEqual(environmentBody(f).body, { env: {}, secrets: [], perf }, 'round trip');
    const placed = placeIssues([{ field: 'perf', message: 'perf.k6 is not set in an environment here' }], f);
    assert.match(placed.fields['advanced'] ?? '', /perf\.k6/);
    assert.match(environmentBody({ ...f, advanced: 'load:\n  users: 3\n' }).errors.fields['advanced'] ?? '', /mobile: or perf:/);
  });

  it('skips blank rows and stops on rows the API could not make sense of', () => {
    assert.deepEqual(environmentBody(form({ settings: [{ key: '', value: '', kind: 'text' }], secrets: ['', ' '] })).body, { env: {}, secrets: [] });
    const bad = environmentBody(
      form({
        settings: [
          { key: 'api', value: 'a', kind: 'text' },
          { key: '', value: 'orphan', kind: 'text' },
          { key: 'api', value: 'b', kind: 'text' },
          { key: 'port', value: 'eighty', kind: 'json' },
        ],
        secrets: ['pin', 'pin'],
        advanced: 'tests: {}',
      }),
    );
    assert.equal(bad.body, undefined);
    assert.match(bad.errors.fields[settingField(1)] ?? '', /Give this setting a name/);
    assert.match(bad.errors.fields[settingField(2)] ?? '', /"api" is already used in row 1/);
    assert.match(bad.errors.fields[settingField(3)] ?? '', /value of port is not valid/);
    assert.match(bad.errors.fields[secretField(1)] ?? '', /"pin" is listed twice/);
    assert.match(environmentBody(form({ secrets: ['Login PIN'] })).errors.fields[secretField(0)] ?? '', /lowercase letters, digits and underscores/);
    assert.match(bad.errors.fields['advanced'] ?? '', /"tests" is not a section here/);
    assert.match(environmentBody(form({ advanced: 'data: [' })).errors.fields['advanced'] ?? '', /not valid YAML/);
  });

  it("puts the API's messages next to the row, secret or box they are about (done when)", () => {
    const f = form({ settings: [{ key: 'api', value: 'x', kind: 'text' }, { key: 'dbPassword', value: 'hunter2', kind: 'text' }], secrets: ['', 'Bad-Name'] });
    const placed = placeIssues(
      [
        { field: 'env.dbPassword', message: 'env.dbPassword looks like a secret value.' },
        { field: 'secrets.0', message: 'secret names use lowercase letters, digits and underscores' },
        { field: 'databases.core.password', message: 'databases.core.password is a secret.' },
        { field: 'slug', message: 'use lowercase letters' },
        { field: '', message: 'Something about the whole body' },
      ],
      f,
    );
    assert.match(placed.fields[settingField(1)] ?? '', /looks like a secret value/);
    assert.match(placed.fields[secretField(1)] ?? '', /lowercase letters/, 'secrets.0 is the first non-blank secret row');
    assert.match(placed.fields['advanced'] ?? '', /is a secret/);
    assert.equal(placed.fields['slug'], 'use lowercase letters');
    assert.deepEqual(placed.general, ['Something about the whole body']);
  });

  it('turns other API errors into one plain message', () => {
    assert.deepEqual(errorsFromApi(409, { error: { code: 'project_exists', message: 'A project with slug "payments" exists.' } }), {
      fields: {},
      general: ['A project with slug "payments" exists.'],
    });
    assert.deepEqual(errorsFromApi(502, {}).general, ['The API answered 502. Try again.']);
  });
});

describe('formatting', () => {
  it('shows dates in UTC and counts in plain words', () => {
    assert.equal(formatDate('2026-11-28T11:03:59.153Z'), '28 Nov 2026, 11:03 UTC');
    assert.equal(formatDate('not a date'), 'not a date');
    assert.equal(count(1, 'secret'), '1 secret');
    assert.equal(count(0, 'setting'), '0 settings');
  });
});
