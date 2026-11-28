import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ClaudeProvider, OpenAiCompatibleProvider } from '@chainwright/llm';
import { buildRouting, credentialWarnings, GatewayConfigError, loadConfig, parseGatewayFile, resolveProjectTokens } from './config.js';

const TOKEN = 'a'.repeat(24);
const EMPTY = { routes: {}, redaction: {}, budget: {}, projectTokens: {}, audit: {}, cache: {} };

describe('gateway settings', () => {
  it('reads the port, host, token and routes file, with defaults', () => {
    assert.deepEqual(loadConfig({ CW_GATEWAY_TOKEN: TOKEN }), { host: '127.0.0.1', port: 8090, token: TOKEN });
    assert.deepEqual(loadConfig({ CW_GATEWAY_TOKEN: TOKEN, CW_GATEWAY_PORT: '9000', CW_GATEWAY_HOST: '0.0.0.0', CW_GATEWAY_CONFIG: '/etc/gw.yaml' }), {
      host: '0.0.0.0',
      port: 9000,
      token: TOKEN,
      configFile: '/etc/gw.yaml',
    });
    assert.equal(loadConfig({ CW_GATEWAY_TOKEN: TOKEN, CW_GATEWAY_DATA_DIR: '/data' }).dataDir, '/data');
  });

  it('lists every problem at once', () => {
    assert.throws(() => loadConfig({ CW_GATEWAY_PORT: 'eighty' }), (e: unknown) => {
      assert.ok(e instanceof GatewayConfigError);
      assert.match(e.message, /^The LLM gateway cannot start because of its configuration:/);
      assert.match(e.message, /CW_GATEWAY_PORT is "eighty"/);
      assert.match(e.message, /CW_GATEWAY_TOKEN is not set\. Set it to at least 24 random characters/);
      return true;
    });
    assert.throws(() => loadConfig({ CW_GATEWAY_TOKEN: 'short' }), /CW_GATEWAY_TOKEN is too short/);
  });

  it('parses routes, and treats an empty file as "everything to Claude"', () => {
    assert.deepEqual(parseGatewayFile(undefined), EMPTY);
    assert.deepEqual(parseGatewayFile('# nothing yet\n'), EMPTY);
    assert.deepEqual(
      parseGatewayFile('routes:\n  default: { provider: claude, model: claude-sonnet-5-5 }\n  author: { provider: openai-compatible, baseUrl: "http://ollama:11434/v1", model: qwen3 }\n'),
      {
        routes: {
          default: { provider: 'claude', model: 'claude-sonnet-5-5' },
          author: { provider: 'openai-compatible', baseUrl: 'http://ollama:11434/v1', model: 'qwen3' },
        },
        redaction: {},
        budget: {},
        projectTokens: {},
        audit: {},
        cache: {},
      },
    );
    assert.deepEqual(parseGatewayFile('redaction:\n  disable: [name]\n  allow: ["+254700000000"]\n').redaction, { disable: ['name'], allow: ['+254700000000'] });
  });

  it('explains mistakes in the routes file', () => {
    assert.throws(() => parseGatewayFile('routes:\n  writer: { provider: claude }\n', 'gw.yaml'), /gw\.yaml: routes has unknown key\(s\) writer\. Routes are default, author, heal, triage/);
    assert.throws(() => parseGatewayFile('routes:\n  author: { provider: gpt }\n', 'gw.yaml'), /gw\.yaml: routes\.author\.provider: /);
    assert.throws(() => parseGatewayFile('routes:\n  author: { provider: claude, key: sk-x }\n', 'gw.yaml'), /routes\.author has unknown key\(s\) key/);
    assert.throws(() => parseGatewayFile('routes: [\n', 'gw.yaml'), /gw\.yaml is not valid YAML/);
    assert.throws(() => parseGatewayFile('redaction:\n  disable: [address]\n', 'gw.yaml'), /gw\.yaml: redaction\.disable\.0: /);
    assert.throws(() => parseGatewayFile('redaction:\n  skip: true\n', 'gw.yaml'), /redaction has unknown key\(s\) skip\. Redaction has enabled, disable and allow/);
    assert.throws(() => parseGatewayFile('budgets: {}\n', 'gw.yaml'), /the top level has unknown key\(s\) budgets\. The file has routes, redaction, budget, projectTokens, audit and cache/);
    assert.throws(() => parseGatewayFile('budget:\n  default: { tokens: 1000, per: week }\n', 'gw.yaml'), /gw\.yaml: budget\.default\.per: /);
    assert.throws(() => parseGatewayFile('budget:\n  default: { tokens: -5, per: day }\n', 'gw.yaml'), /budget\.default\.tokens: /);
    assert.throws(() => parseGatewayFile('budget:\n  limit: 5\n', 'gw.yaml'), /budget has unknown key\(s\) limit\. The budget section has default and projects/);
    assert.throws(() => parseGatewayFile('budget:\n  projects:\n    "my project": { tokens: 5, per: day }\n', 'gw.yaml'), /is not a project slug/);
    assert.throws(() => parseGatewayFile('projectTokens:\n  payments: sk-real-token-here\n', 'gw.yaml'), /must be the name of an environment variable/);
    assert.throws(() => parseGatewayFile('cache:\n  ttl: 5\n', 'gw.yaml'), /cache has unknown key\(s\) ttl\. Cache has enabled, ttlSeconds and maxEntries/);
  });

  it('parses budgets, project tokens, audit and cache settings', () => {
    const file = parseGatewayFile(
      [
        'budget:',
        '  default: { tokens: 2000000, per: month }',
        '  projects:',
        '    payments: { tokens: 5000, per: day }',
        'projectTokens:',
        '  payments: CW_GATEWAY_TOKEN_PAYMENTS',
        'audit: { content: false, keepDays: 7 }',
        'cache: { enabled: true, ttlSeconds: 60 }',
        '',
      ].join('\n'),
    );
    assert.deepEqual(file.budget, { default: { tokens: 2000000, per: 'month' }, projects: { payments: { tokens: 5000, per: 'day' } } });
    assert.deepEqual(file.projectTokens, { payments: 'CW_GATEWAY_TOKEN_PAYMENTS' });
    assert.deepEqual(file.audit, { content: false, keepDays: 7 });
    assert.deepEqual(file.cache, { enabled: true, ttlSeconds: 60 });
  });

  it('reads project tokens from the environment and stops when one cannot work', () => {
    const own = 'p'.repeat(24);
    assert.deepEqual([...resolveProjectTokens({ payments: 'TOK_P' }, { TOK_P: own }, TOKEN)], [[own, 'payments']]);
    assert.throws(
      () => resolveProjectTokens({ a: 'TOK_A', b: 'TOK_B', c: 'TOK_C', d: 'TOK_D' }, { TOK_B: 'short', TOK_C: TOKEN, TOK_D: own }, TOKEN),
      (e: unknown) => {
        assert.ok(e instanceof GatewayConfigError);
        assert.match(e.message, /projectTokens\.a: TOK_A is not set/);
        assert.match(e.message, /projectTokens\.b: TOK_B is too short/);
        assert.match(e.message, /projectTokens\.c: TOK_C has the same value as another token/);
        assert.doesNotMatch(e.message, /projectTokens\.d/);
        return true;
      },
    );
  });

  it('routes each task to its own client, else the default, else Claude', () => {
    const routing = buildRouting({ author: { provider: 'openai-compatible', baseUrl: 'http://ollama:11434/v1', model: 'qwen3' } }, {});
    assert.ok(routing.clientFor('author') instanceof OpenAiCompatibleProvider);
    assert.ok(routing.clientFor('heal') instanceof ClaudeProvider);
    assert.equal(routing.clientFor('triage').model, 'claude-opus-5-5');
    assert.deepEqual(routing.describe(), [
      'default: claude claude-opus-5-5',
      'author: openai-compatible qwen3 at http://ollama:11434/v1',
      'heal: as default',
      'triage: as default',
    ]);
  });

  it('stops at startup for a route that cannot work', () => {
    assert.throws(
      () => buildRouting({ heal: { provider: 'openai-compatible', model: 'qwen3' }, triage: { provider: 'claude', baseUrl: 'http://x' } }, {}),
      (e: unknown) => {
        assert.ok(e instanceof GatewayConfigError);
        assert.match(e.message, /routes\.heal: The openai-compatible provider needs a base URL and a model/);
        assert.match(e.message, /routes\.triage: A base URL is only used with the openai-compatible provider/);
        return true;
      },
    );
  });

  it('warns when Claude routes have no key', () => {
    assert.equal(credentialWarnings({}, {}).length, 1);
    assert.deepEqual(credentialWarnings({}, { ANTHROPIC_API_KEY: 'k' }), []);
    assert.deepEqual(credentialWarnings({ default: { provider: 'openai-compatible', baseUrl: 'http://x/v1', model: 'm' } }, {}), []);
  });
});
