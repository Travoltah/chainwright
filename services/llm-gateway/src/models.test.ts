import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ClaudeProvider, OpenAiCompatibleProvider } from '@chainwright/llm';
import { GatewayConfigError } from './config.js';
import { BUILTIN_MODELS, buildRouting, costOf, credentialWarnings, ModelChoiceError } from './models.js';

describe('model catalogue and routing', () => {
  it('routes each task to its own model, else the default, else Claude Opus 5.5', () => {
    const routing = buildRouting({ author: { provider: 'openai-compatible', baseUrl: 'http://ollama:11434/v1', model: 'qwen3' } }, {});
    assert.ok(routing.clientFor('author') instanceof OpenAiCompatibleProvider);
    assert.ok(routing.clientFor('heal') instanceof ClaudeProvider);
    assert.equal(routing.routeFor('triage').name, 'claude-opus-5-5');
    assert.deepEqual(routing.describe(), [
      'default: claude-opus-5-5 (claude claude-opus-5-5)',
      'author: author-route (openai-compatible qwen3 at http://ollama:11434/v1)',
      'heal: as default',
      'triage: as default',
    ]);
  });

  it('offers built-in models, with NVIDIA Nemotron 3.5 Super free and keyed by NVIDIA_API_KEY', () => {
    const routing = buildRouting({}, { NVIDIA_API_KEY: 'nvapi-test' });
    const nvidia = routing.models().find((m) => m.name === 'nvidia-nemotron-3.5-super');
    assert.deepEqual(nvidia, {
      name: 'nvidia-nemotron-3.5-super',
      label: 'Nemotron 3.5 Super on NVIDIA',
      provider: 'openai-compatible',
      model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      baseUrl: 'https://integrate.api.nvidia.com/v1',
      price: { input: 0, output: 0 },
      keyEnv: 'NVIDIA_API_KEY',
      available: true,
      builtIn: true,
    });
    assert.equal(routing.models().find((m) => m.name === 'claude-opus-5-5')?.available, false, 'no Anthropic key here');
    assert.deepEqual(Object.keys(BUILTIN_MODELS), ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'nvidia-nemotron-3.5-super']);
  });

  it('routes by catalogue name, and file models can replace built-in prices', () => {
    const routing = buildRouting(
      { default: 'nvidia-nemotron-3.5-super', author: 'cheap' },
      {},
      { models: { cheap: { provider: 'claude', model: 'claude-haiku-5-5', price: { input: 0.1, output: 0.5 } }, 'claude-opus-5-5': { provider: 'claude', price: { input: 3, output: 15 } } } },
    );
    assert.equal(routing.routeFor('heal').name, 'nvidia-nemotron-3.5-super');
    assert.deepEqual(routing.routeFor('author').price, { input: 0.1, output: 0.5 });
    assert.deepEqual(routing.models().find((m) => m.name === 'claude-opus-5-5')?.price, { input: 3, output: 15 });
    assert.throws(() => buildRouting({ author: 'gpt-9' }, {}), /routes\.author: there is no model named "gpt-9"\. Known models: claude-opus-5-5/);
  });

  it('changes routes while running, tells the caller, and refuses unknown models', () => {
    const saved: unknown[] = [];
    const routing = buildRouting({}, {}, { onChange: (r) => saved.push(r) });
    assert.deepEqual(routing.select('author', 'nvidia-nemotron-3.5-super'), { default: 'claude-opus-5-5', author: 'nvidia-nemotron-3.5-super', heal: null, triage: null });
    assert.equal(routing.routeFor('author').name, 'nvidia-nemotron-3.5-super');
    assert.equal(saved.length, 1);
    routing.select('author', null);
    assert.equal(routing.routeFor('author').name, 'claude-opus-5-5');
    assert.throws(() => routing.select('author', 'gpt-9'), (e: unknown) => e instanceof ModelChoiceError && /no model named "gpt-9"\. Choose one of:/.test(e.message));
    assert.throws(() => routing.select('default', null), /The default route needs a model/);
  });

  it('applies saved choices over the file, and skips ones that no longer exist', () => {
    const routing = buildRouting({ author: 'claude-sonnet-5-5' }, {}, { selected: { author: 'nvidia-nemotron-3.5-super', heal: 'gone-model' } });
    assert.equal(routing.routeFor('author').name, 'nvidia-nemotron-3.5-super');
    assert.equal(routing.routeFor('heal').name, 'claude-opus-5-5');
    assert.match(routing.warnings[0] ?? '', /sends heal to "gone-model", which is no longer in the catalogue/);
  });

  it('stops at startup for a model that cannot work', () => {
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

  it('warns about keys the current routes need', () => {
    assert.match(credentialWarnings(buildRouting({}, {})).join('\n'), /ANTHROPIC_API_KEY is not set, so calls routed to claude-opus-5-5 \(default\) will fail/);
    assert.deepEqual(credentialWarnings(buildRouting({}, { ANTHROPIC_API_KEY: 'k' })), []);
    assert.match(credentialWarnings(buildRouting({ default: 'nvidia-nemotron-3.5-super' }, {})).join('\n'), /NVIDIA_API_KEY is not set, so calls routed to nvidia-nemotron-3.5-super \(default\) will fail\. Set it on the gateway/);
  });

  it('prices tokens in US dollars per million', () => {
    assert.equal(costOf({ input: 4, output: 20 }, 1_000_000, 500_000), 14);
    assert.equal(costOf({ input: 0, output: 0 }, 5000, 5000), 0);
    assert.equal(costOf(undefined, 5000, 5000), undefined);
  });
});
