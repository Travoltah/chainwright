import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ClaudeProvider, OpenAiCompatibleProvider } from '@chainwright/llm';
import { GatewayConfigError } from './config.js';
import { BUILTIN_MODELS, buildRouting, costOf, credentialWarnings, ModelChoiceError, readySummary } from './models.js';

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
      group: 'NVIDIA',
      note: 'Free for development on build.nvidia.com, about 40 requests a minute. Not for production.',
      keyEnv: 'NVIDIA_API_KEY',
      available: true,
      builtIn: true,
    });
    assert.equal(routing.models().find((m) => m.name === 'claude-opus-5-5')?.available, false, 'no Anthropic key here');
    assert.deepEqual(Object.keys(BUILTIN_MODELS).slice(0, 4), ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'nvidia-nemotron-3.5-super']);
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

  it('says at startup how many models are ready and which keys would add more', () => {
    const total = Object.keys(BUILTIN_MODELS).length;
    const nvidia = Object.values(BUILTIN_MODELS).filter((m) => m.apiKeyEnv === 'NVIDIA_API_KEY').length;
    assert.equal(
      readySummary(buildRouting({}, { NVIDIA_API_KEY: 'nvapi-x' })),
      `Models: ${nvidia} of ${total} ready to choose on the dashboard. Set ANTHROPIC_API_KEY, GEMINI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY, XAI_API_KEY on the gateway to use more.`,
    );
  });

  it('lists a model from the gateway file under its own group, the group of the built-in model it replaces, or "From the gateway file"', () => {
    const routing = buildRouting({}, {}, { models: { gpu: { provider: 'openai-compatible', baseUrl: 'http://gpu:8000/v1', model: 'm', group: 'Our GPU box', note: 'Office hours only.' }, plain: { provider: 'openai-compatible', baseUrl: 'http://x/v1', model: 'm' } } });
    const byName = new Map(routing.models().map((m) => [m.name, m]));
    assert.equal(byName.get('gpu')?.group, 'Our GPU box');
    assert.equal(byName.get('gpu')?.note, 'Office hours only.');
    assert.equal(byName.get('plain')?.group, 'From the gateway file');
    const replaced = buildRouting({}, {}, { models: { 'gemini-3.8-flash': { provider: 'openai-compatible', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.8-flash', apiKeyEnv: 'GEMINI_API_KEY', price: { input: 0.825, output: 4.125 } } } });
    const paid = replaced.models().find((m) => m.name === 'gemini-3.8-flash');
    assert.equal(paid?.group, 'Google Gemini', 'keeps its group');
    assert.equal(paid?.note, undefined, 'drops the free-tier note');
  });

  it('prices tokens in US dollars per million', () => {
    assert.equal(costOf({ input: 4, output: 20 }, 1_000_000, 500_000), 14);
    assert.equal(costOf({ input: 0, output: 0 }, 5000, 5000), 0);
    assert.equal(costOf(undefined, 5000, 5000), undefined);
  });
});
