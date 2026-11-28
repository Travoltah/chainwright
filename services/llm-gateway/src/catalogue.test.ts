import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OpenAiCompatibleProvider } from '@chainwright/llm';
import { BUILTIN_MODELS } from './catalogue.js';
import { MODEL_NAME_PATTERN, parseGatewayFile } from './config.js';
import { buildRouting } from './models.js';

const entries = Object.entries(BUILTIN_MODELS);

/** Each group's models use one key variable and one API address. */
const GROUPS: Record<string, { key: string; baseUrl?: string }> = {
  Anthropic: { key: 'ANTHROPIC_API_KEY' },
  NVIDIA: { key: 'NVIDIA_API_KEY', baseUrl: 'https://integrate.api.nvidia.com/v1' },
  'Google Gemini': { key: 'GEMINI_API_KEY', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  Groq: { key: 'GROQ_API_KEY', baseUrl: 'https://api.groq.com/openai/v1' },
  OpenRouter: { key: 'OPENROUTER_API_KEY', baseUrl: 'https://openrouter.ai/api/v1' },
  xAI: { key: 'XAI_API_KEY', baseUrl: 'https://api.x.ai/v1' },
};

describe('built-in model catalogue', () => {
  it('offers free and low-cost models from several providers', () => {
    const free = entries.filter(([, m]) => m.price?.input === 0 && m.price.output === 0);
    assert.ok(entries.length >= 30, `${entries.length} models`);
    assert.ok(free.length >= 12, `${free.length} free models`);
    for (const group of Object.keys(GROUPS)) assert.ok(entries.some(([, m]) => m.group === group), group);
    assert.ok(!entries.some(([, m]) => m.model === 'openai/gpt-oss-120b' && m.group === 'NVIDIA'), 'NVIDIA retired gpt-oss-120b');
  });

  it('gives every model a valid name, a unique label, a group, a price and the right key and address', () => {
    const labels = new Set<string>();
    for (const [name, m] of entries) {
      assert.match(name, MODEL_NAME_PATTERN, name);
      assert.ok(m.label && !labels.has(m.label), `${name}: label "${m.label}" missing or used twice`);
      labels.add(m.label);
      const group = GROUPS[m.group ?? ''];
      assert.ok(group, `${name}: unknown group ${m.group}`);
      assert.ok(m.price, `${name}: no price`);
      if (m.provider === 'claude') continue;
      assert.equal(m.apiKeyEnv, group.key, name);
      assert.equal(m.baseUrl, group.baseUrl, name);
      assert.ok(m.model, `${name}: no model id`);
    }
  });

  it('says what to know about every free model and every paid-only provider', () => {
    for (const [name, m] of entries) {
      const free = m.price?.input === 0 && m.price.output === 0;
      if (free || m.group === 'xAI') assert.ok(m.note && m.note.length > 20, `${name}: needs a note`);
    }
    assert.match(BUILTIN_MODELS['gemini-3.8-flash']?.note ?? '', /Google uses free-tier prompts/);
    assert.match(BUILTIN_MODELS['openrouter-gemma-4-31b-free']?.note ?? '', /may train on prompts/);
  });

  it('is accepted by the gateway file schema, so an entry can be copied into models: and edited', () => {
    const yaml = ['models:', ...entries.map(([name, m]) => `  ${name}: ${JSON.stringify(m)}`), ''].join('\n');
    assert.equal(Object.keys(parseGatewayFile(yaml).models).length, entries.length);
  });

  it('builds a client for every model without any key set', () => {
    const routing = buildRouting({}, {});
    assert.equal(routing.models().length, entries.length);
    assert.equal(routing.models().filter((m) => m.available).length, 0);
    const router = buildRouting({ default: 'openrouter-nemotron-3-ultra-free' }, { OPENROUTER_API_KEY: 'sk-or-x' });
    assert.ok(router.clientFor('author') instanceof OpenAiCompatibleProvider);
    assert.equal(router.clientFor('author').model, 'nvidia/nemotron-3-ultra-550b-a55b:free');
  });
});
