/** Generators in expressions and their validation (ADR 0047). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { collectGenerators, collectPaths, evaluate, ExpressionError, parseExpression } from './expression.js';
import { checkGenerator } from './generators.js';
import { parseFlow } from './parse.js';
import { flowUsesGenerators } from './validate.js';

describe('generators in expressions', () => {
  it('parses gen.name and gen.name(literals), alone and inside other expressions', () => {
    assert.deepEqual(parseExpression('gen.uuid'), { type: 'gen', name: 'uuid', args: [] });
    assert.deepEqual(parseExpression("gen.msisdn('25670')"), { type: 'gen', name: 'msisdn', args: ['25670'] });
    assert.deepEqual(parseExpression('gen.int(-5, 5)'), { type: 'gen', name: 'int', args: [-5, 5] });
    const joined = parseExpression("'REF-' + gen.digits(8) + gen.alnum(2)");
    assert.deepEqual(collectGenerators(joined).map((g) => g.name), ['digits', 'alnum']);
    assert.deepEqual(collectPaths(joined), [], 'a generator is not a name the flow must define');
  });

  it('refuses unknown generators, wrong values, names as values and fields', () => {
    const fails = (src: string, pattern: RegExp): void => assert.throws(() => parseExpression(src), (e: Error) => e instanceof ExpressionError && pattern.test(e.message), src);
    fails('gen.phone', /"gen.phone" is not a generator\. Use one of: gen\.uuid/);
    fails('gen.digits(0)', /Wrong values for gen\.digits\. Write gen\.digits\(n\) with n from 1 to 32/);
    fails('gen.digits', /Wrong values for gen\.digits/);
    fails('gen.int(9, 1)', /Wrong values for gen\.int/);
    fails('gen.uuid(1)', /gen\.uuid takes no values/);
    fails("gen.msisdn('+254')", /Wrong values for gen\.msisdn/);
    fails("gen.email('not a domain')", /Wrong values for gen\.email/);
    fails('gen.pick()', /gen\.pick needs at least one value/);
    fails('gen.digits(data.n)', /takes literal numbers or quoted text, not names/);
    fails('gen.uuid.length', /gives a single value; it has no fields/);
    fails('gen.digits(4', /Missing "\)"/);
  });

  it('evaluates with a generator function, counting generators in order, and refuses them without one', () => {
    const seen: string[] = [];
    const value = evaluate(parseExpression("gen.digits(2) + '-' + gen.digits(2)"), () => undefined, (g, i) => {
      seen.push(`${g.name}:${i}`);
      return String(i);
    });
    assert.equal(value, '0-1');
    assert.deepEqual(seen, ['digits:0', 'digits:1']);
    assert.throws(() => evaluate(parseExpression('gen.uuid'), () => undefined), /gen\.uuid cannot be used here/);
  });

  it('checks each generator call', () => {
    assert.equal(checkGenerator('pick', ['gold', 2]), undefined);
    assert.equal(checkGenerator('email', ['test.example.com']), undefined);
    assert.match(checkGenerator('int', [0, 2_000_000_000_000]) ?? '', /between -1000000000000 and 1000000000000/);
  });
});

const flow = (body: string): string => `flow: Register
id: test.register
${body}`;

describe('validating generators in flows', () => {
  it('accepts generators in context and steps', () => {
    const { flow: parsed, issues } = parseFlow(
      flow(`context:
  msisdn: "\${gen.msisdn}"
  ref: "REF-\${gen.digits(8)}"
steps:
  - id: register
    channel: api
    request: { method: POST, url: "\${env.api}/customers", body: { msisdn: "\${msisdn}", id: "\${gen.uuid}" } }
`),
    );
    assert.deepEqual(issues.filter((i) => i.level === 'error'), []);
    assert.ok(parsed && flowUsesGenerators(parsed));
  });

  it('says when a flow uses no generators', () => {
    const { flow: parsed } = parseFlow(flow(`steps:\n  - id: a\n    channel: api\n    request: { url: "\${env.api}/x" }\n`));
    assert.ok(parsed && !flowUsesGenerators(parsed));
  });

  it('refuses context values that read other values, a context named gen, and wrong generators with their place', () => {
    const { issues } = parseFlow(
      flow(`context:
  gen: x
  url: "\${env.api}/x"
  code: "\${gen.digits(99)}"
steps:
  - id: a
    channel: api
    request: { url: "\${url}?id=\${gen.nope}" }
`),
    );
    const errors = issues.filter((i) => i.level === 'error').map((i) => `${i.path}: ${i.message}`);
    assert.ok(errors.some((e) => /^context\.gen: The name "gen" is kept for generators/.test(e)), errors.join('\n'));
    assert.ok(errors.some((e) => /^context\.url: Context values can generate values .* cannot read other values/.test(e)), errors.join('\n'));
    assert.ok(errors.some((e) => /^context\.code: Wrong values for gen\.digits/.test(e)), errors.join('\n'));
    assert.ok(errors.some((e) => /^steps\[0\]\.request\.url: "gen\.nope" is not a generator/.test(e)), errors.join('\n'));
  });

  it('refuses generators in a data query, directly or through a generated context value', () => {
    const { issues } = parseFlow(
      flow(`context:
  tier: "\${gen.pick('gold', 'basic')}"
data: { query: "SELECT msisdn FROM wallets WHERE tier = :tier AND code = :code", params: { tier: "\${tier}", code: "\${gen.digits(4)}" } }
steps:
  - id: a
    channel: api
    request: { url: "\${env.api}/x/\${data.msisdn}" }
`),
    );
    const errors = issues.filter((i) => i.level === 'error').map((i) => i.message);
    assert.ok(errors.some((m) => /context value "tier" is generated for each row/.test(m)), errors.join('\n'));
    assert.ok(errors.some((m) => /cannot generate values \(\$\{gen\.digits\(4\)\}\)/.test(m)), errors.join('\n'));
  });
});
