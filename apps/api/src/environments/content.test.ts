import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkEnvironment, findSecretValues, isSecretKey, suggestSecretName } from './content.js';

// Credential-shaped test values are built from pieces so secret scanners do not flag this file.
const awsKey = 'AKIA' + 'ABCDEFGHIJKLMNOP';
const jwt = 'eyJ' + 'hbGciOiJIUzI1NiJ9' + '.eyJ' + 'zdWIiOiIxMjM0NTYifQ' + '.abc123';
const urlWithPassword = 'postgres://' + 'app:' + 'hunter2' + '@db.internal/core';

describe('isSecretKey', () => {
  it('spots keys whose last word names a secret', () => {
    for (const key of ['password', 'dbPassword', 'loginPin', 'PIN', 'x-api-key', 'apiKey', 'clientSecret', 'auth_token', 'sessionCookie', 'Authorization']) {
      assert.ok(isSecretKey(key), key);
    }
  });

  it('leaves ordinary settings alone', () => {
    for (const key of ['baseUrl', 'tokenUrl', 'pinLength', 'secretName', 'msisdn', 'shippingAddress', 'spinner', 'keyboard', '']) {
      assert.ok(!isSecretKey(key), key);
    }
  });

  it('suggests a secret name from the key', () => {
    assert.equal(suggestSecretName('loginPin'), 'login_pin');
    assert.equal(suggestSecretName('X-Api-Key'), 'x_api_key');
  });
});

describe('findSecretValues', () => {
  it('refuses a secret value under a secret-looking key and says how to reference it', () => {
    const issues = findSecretValues({ env: { baseUrl: 'https://x', loginPin: '1234' } });
    assert.equal(issues.length, 1);
    assert.equal(issues[0]?.field, 'env.loginPin');
    assert.match(issues[0]?.message ?? '', /CW_SECRET_LOGIN_PIN/);
    assert.match(issues[0]?.message ?? '', /add "login_pin" to secrets/);
    assert.match(issues[0]?.message ?? '', /\$\{secrets\.login_pin\}/);
  });

  it('refuses numbers under secret keys, nested values and values in data', () => {
    const issues = findSecretValues({ data: { subscriber: { pin: 4321 } }, env: { users: [{ password: 'x' }] } });
    assert.deepEqual(issues.map((i) => i.field).sort(), ['data.subscriber.pin', 'env.users.0.password']);
  });

  it('allows empty values under secret keys', () => {
    assert.deepEqual(findSecretValues({ env: { password: '' } }), []);
  });

  it('spots credential-shaped values under any key', () => {
    const issues = findSecretValues({ env: { awsAccess: awsKey, session: jwt, core: urlWithPassword } });
    assert.deepEqual(issues.map((i) => i.field).sort(), ['env.awsAccess', 'env.core', 'env.session']);
    assert.ok(issues.every((i) => !i.message.includes('hunter2')), 'the value is never repeated');
  });

  it('explains that ${secrets.x} is not filled in inside an environment', () => {
    const [issue] = findSecretValues({ env: { pin: '${secrets.pin}' } });
    assert.match(issue?.message ?? '', /not filled in from secrets/);
  });

  it('refuses a database password and points at passwordSecret', () => {
    const issues = findSecretValues({ databases: { core: { host: 'db', database: 'core', user: 'qa', password: 'p' } } });
    assert.equal(issues[0]?.field, 'databases.core.password');
    assert.match(issues[0]?.message ?? '', /set passwordSecret to that name, for example "core_db_password"/);
  });
});

describe('checkEnvironment', () => {
  it('keeps the sections as written and collects secret names', () => {
    const result = checkEnvironment({
      env: { baseUrl: 'https://staging' },
      databases: { core: { host: 'db', database: 'core', user: 'qa', passwordSecret: 'core_db_password' } },
      secrets: ['login_pin'],
    });
    assert.ok(result.ok);
    assert.deepEqual(result.value.config, {
      env: { baseUrl: 'https://staging' },
      databases: { core: { host: 'db', database: 'core', user: 'qa', passwordSecret: 'core_db_password' } },
    });
    assert.deepEqual(result.value.secretNames, ['core_db_password', 'login_pin']);
  });

  it('reports secret values before anything else', () => {
    const result = checkEnvironment({ databases: { core: { password: 'p' } } });
    assert.ok(!result.ok);
    assert.equal(result.code, 'secret_value');
  });

  it('checks databases and web settings the way --env-file does', () => {
    const result = checkEnvironment({ databases: { core: { host: 'db' } }, web: { browser: 'netscape' } });
    assert.ok(!result.ok);
    assert.equal(result.code, 'invalid_environment');
    assert.deepEqual(result.issues.map((i) => i.field), ['databases', 'web']);
    assert.match(result.issues[0]?.message ?? '', /databases\.core\.database/);
    assert.match(result.issues[1]?.message ?? '', /web\.browser/);
  });

  it('keeps a ussd: section, checks it like --env-file, and refuses secret values in it', () => {
    const ussd = { url: 'http://demo-money:8070/ussd', serviceCode: '*123#', msisdn: '254700000001' };
    const kept = checkEnvironment({ ussd });
    assert.ok(kept.ok);
    assert.deepEqual(kept.value.config, { ussd });

    const invalid = checkEnvironment({ ussd: { serviceCode: '*123#' } });
    assert.ok(!invalid.ok);
    assert.equal(invalid.code, 'invalid_environment');
    assert.equal(invalid.issues[0]?.field, 'ussd');
    assert.match(invalid.issues[0]?.message ?? '', /^ussd\.url: /);

    const secret = checkEnvironment({ ussd: { ...ussd, gatewayToken: 'abc123' } });
    assert.ok(!secret.ok);
    assert.equal(secret.code, 'secret_value');
    assert.equal(secret.issues[0]?.field, 'ussd.gatewayToken');
  });

  it('keeps an sms: section, checks it like --env-file, and adds its token secret to the secret names', () => {
    const sms = { inbox: 'http://telco-sim:8072', tokenSecret: 'telco_sim_token' };
    const kept = checkEnvironment({ sms, secrets: ['demo_pin'] });
    assert.ok(kept.ok);
    assert.deepEqual(kept.value.config, { sms });
    assert.deepEqual(kept.value.secretNames, ['demo_pin', 'telco_sim_token']);

    const invalid = checkEnvironment({ sms: { inbox: 'telco-sim' } });
    assert.ok(!invalid.ok);
    assert.equal(invalid.issues[0]?.field, 'sms');
    assert.match(invalid.issues[0]?.message ?? '', /^sms\.inbox: /);

    const secret = checkEnvironment({ sms: { ...sms, token: 'abc123' } });
    assert.ok(!secret.ok);
    assert.equal(secret.code, 'secret_value');
  });

  it('keeps a mobile: section, checks it like --env-file, and adds the device farm password secret to the secret names', () => {
    const mobile = { server: 'https://farm.test/wd/hub', app: 'storage:agent.apk', username: 'ci', passwordSecret: 'farm_key' };
    const kept = checkEnvironment({ mobile });
    assert.ok(kept.ok);
    assert.deepEqual(kept.value.config, { mobile });
    assert.deepEqual(kept.value.secretNames, ['farm_key']);

    const invalid = checkEnvironment({ mobile: { server: 'http://127.0.0.1:4723', platform: 'ios', app: 'a.ipa' } });
    assert.ok(!invalid.ok);
    assert.equal(invalid.issues[0]?.field, 'mobile');
    assert.match(invalid.issues[0]?.message ?? '', /^mobile\.platform: iOS is not built yet/);
  });

  it('keeps a perf: section checked like --env-file, and refuses perf.k6, which workers choose (ADR 0063)', () => {
    const perf = { hosts: ['api.staging.example.com'], maxUsers: 50 };
    const kept = checkEnvironment({ perf });
    assert.ok(kept.ok);
    assert.deepEqual(kept.value.config, { perf });
    const k6 = checkEnvironment({ perf: { ...perf, k6: '/bin/sh' } });
    assert.ok(!k6.ok);
    assert.deepEqual(k6.issues.map((i) => i.field), ['perf.k6']);
    const hosts = checkEnvironment({ perf: { hosts: ['https://x.example.com'] } });
    assert.ok(!hosts.ok);
    assert.match(hosts.issues[0]?.message ?? '', /^perf\.hosts\.0: List host names .* without http:\/\//);
  });
});
