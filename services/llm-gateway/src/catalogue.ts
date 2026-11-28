/**
 * The built-in model catalogue (ADR 0024, ADR 0025). Prices are US dollars per million input and output tokens for
 * the tier the entry describes, as listed in November 2026: 0 for free tiers. Free tiers are rate-limited and some
 * providers use free-tier prompts to train their models; `note` says so and the dashboard shows it. Override an
 * entry, or add models, under `models:` in the gateway file.
 */
import type { ModelEntry } from './config.js';

const NVIDIA = 'https://integrate.api.nvidia.com/v1';
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/openai';
const GROQ = 'https://api.groq.com/openai/v1';
const OPENROUTER = 'https://openrouter.ai/api/v1';
const XAI = 'https://api.x.ai/v1';

const FREE = { input: 0, output: 0 };

const NVIDIA_NOTE = 'Free for development on build.nvidia.com, about 40 requests a minute. Not for production.';
const GEMINI_NOTE =
  'Free tier with small daily limits (about 20 requests a day on Flash, more on Flash-Lite). Google uses free-tier prompts to improve its products; redaction still applies.';
const GROQ_NOTE = 'Free tier, about 30 requests a minute and 1,000 a day.';
const OPENROUTER_FREE_NOTE =
  'Free on OpenRouter: 20 requests a minute, 50 a day (1,000 a day after buying $10 of credit). Free providers may train on prompts; redaction still applies.';

function nvidia(model: string, label: string, note = NVIDIA_NOTE): ModelEntry {
  return { provider: 'openai-compatible', baseUrl: NVIDIA, model, apiKeyEnv: 'NVIDIA_API_KEY', label, group: 'NVIDIA', price: FREE, note };
}

function gemini(model: string, label: string, paid: string): ModelEntry {
  return {
    provider: 'openai-compatible',
    baseUrl: GEMINI,
    model,
    apiKeyEnv: 'GEMINI_API_KEY',
    label,
    group: 'Google Gemini',
    price: FREE,
    note: `${GEMINI_NOTE} With billing on, it costs ${paid} per million tokens: set that price under models:.`,
  };
}

function groq(model: string, label: string): ModelEntry {
  return { provider: 'openai-compatible', baseUrl: GROQ, model, apiKeyEnv: 'GROQ_API_KEY', label, group: 'Groq', price: FREE, note: GROQ_NOTE };
}

function openrouter(model: string, label: string, price: { input: number; output: number }, options: { object?: boolean; note?: string } = {}): ModelEntry {
  const free = price.input === 0 && price.output === 0;
  return {
    provider: 'openai-compatible',
    baseUrl: OPENROUTER,
    model,
    apiKeyEnv: 'OPENROUTER_API_KEY',
    // Models that OpenRouter does not list with structured outputs get a JSON object with the schema in the prompt.
    ...(options.object ? { jsonMode: 'object' as const } : {}),
    label,
    group: 'OpenRouter',
    price,
    ...(options.note ? { note: options.note } : free ? { note: OPENROUTER_FREE_NOTE } : {}),
  };
}

function xai(model: string, label: string, price: { input: number; output: number }): ModelEntry {
  return {
    provider: 'openai-compatible',
    baseUrl: XAI,
    model,
    apiKeyEnv: 'XAI_API_KEY',
    label,
    group: 'xAI',
    price,
    note: 'Paid only: the xAI API has no free tier. For a free model, choose NVIDIA, Gemini, Groq or an OpenRouter free model.',
  };
}

export const BUILTIN_MODELS: Record<string, ModelEntry> = {
  // Anthropic
  'claude-opus-5-5': { provider: 'claude', model: 'claude-opus-5-5', label: 'Claude Opus 5.5', group: 'Anthropic', price: { input: 4, output: 20 } },
  'claude-sonnet-5-5': { provider: 'claude', model: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', group: 'Anthropic', price: { input: 2, output: 10 } },
  'claude-haiku-5-5': { provider: 'claude', model: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', group: 'Anthropic', price: { input: 0.1, output: 0.5 } },

  // NVIDIA, free (NVIDIA_API_KEY). openai/gpt-oss-120b was retired on 2026-09-03.
  'nvidia-nemotron-3.5-super': nvidia('nvidia/nemotron-3.5-super-vl-120b-a12b', 'Nemotron 3.5 Super on NVIDIA'),
  'nvidia-nemotron-3-ultra': nvidia('nvidia/nemotron-3-ultra-550b-a55b', 'Nemotron 3 Ultra on NVIDIA'),
  'nvidia-nemotron-3.5-lightning': nvidia('nvidia/nemotron-3.5-lightning-30b-a3b', 'Nemotron 3.5 Lightning on NVIDIA'),
  'nvidia-mistral-large-4': nvidia('mistralai/mistral-large-4-1t-a52b', 'Mistral Large 4 on NVIDIA', `${NVIDIA_NOTE} Slower: about 25 seconds for a short answer.`),
  'nvidia-kimi-k3.1-pro': nvidia('moonshotai/kimi-k3.1-pro', 'Kimi K3.1 Pro on NVIDIA', `${NVIDIA_NOTE} Very slow on the free tier: a short answer can take over 2 minutes.`),

  // Google Gemini, free tier (GEMINI_API_KEY)
  'gemini-3.8-flash': gemini('gemini-3.8-flash', 'Gemini 3.8 Flash', '$0.825 in / $4.125 out'),
  'gemini-3.5-flash-lite': gemini('gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite', '$0.30 in / $2.50 out'),
  'gemini-3.1-flash-lite': gemini('gemini-3.1-flash-lite', 'Gemini 3.1 Flash-Lite', '$0.25 in / $1.50 out'),

  // Groq, free tier (GROQ_API_KEY)
  'groq-gpt-oss-120b': groq('openai/gpt-oss-120b', 'gpt-oss-120b on Groq'),
  'groq-gpt-oss-20b': groq('openai/gpt-oss-20b', 'gpt-oss-20b on Groq'),

  // OpenRouter (OPENROUTER_API_KEY): free models first, then low-cost ones
  'openrouter-nemotron-3.5-super-free': openrouter('nvidia/nemotron-3.5-super-vl:free', 'Nemotron 3.5 Super (free) on OpenRouter', FREE),
  'openrouter-nemotron-3-ultra-free': openrouter('nvidia/nemotron-3-ultra-550b-a55b:free', 'Nemotron 3 Ultra (free) on OpenRouter', FREE, { object: true }),
  'openrouter-gemma-4-31b-free': openrouter('google/gemma-4-31b-it:free', 'Gemma 4 31B (free) on OpenRouter', FREE, { object: true }),
  'openrouter-ernie-5.5-flash-free': openrouter('baidu/ernie-5.5-flash-preview:free', 'ERNIE 5.5 Flash preview (free) on OpenRouter', FREE),
  'openrouter-deepseek-v4.1-flash': openrouter('deepseek/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash', { input: 0.051, output: 0.567 }),
  'openrouter-deepseek-v4-pro': openrouter('deepseek/deepseek-v4-pro', 'DeepSeek V4 Pro', { input: 0.89, output: 1.507 }),
  'openrouter-qwen3.8-flash': openrouter('qwen/qwen3.8-flash', 'Qwen 3.8 Flash', { input: 0.15, output: 0.47 }),
  'openrouter-qwen3.7-plus': openrouter('qwen/qwen3.7-plus', 'Qwen 3.7 Plus', { input: 0.32, output: 1.28 }),
  'openrouter-glm-5.3': openrouter('z-ai/glm-5.3', 'GLM 5.3', { input: 0.07, output: 1.4 }),
  'openrouter-glm-5.3-flash': openrouter('z-ai/glm-5.3-flash', 'GLM 5.3 Flash', { input: 0.15, output: 0.5 }),
  'openrouter-gpt-5-nano': openrouter('openai/gpt-5-nano', 'GPT-5 nano', { input: 0.05, output: 0.4 }),
  'openrouter-gpt-5.6-luna': openrouter('openai/gpt-5.6-luna', 'GPT-5.6 Luna', { input: 0.2, output: 1.2 }),
  'openrouter-mistral-small': openrouter('mistralai/mistral-small-2603', 'Mistral Small (2603)', { input: 0.15, output: 0.6 }),
  'openrouter-mistral-large-4': openrouter('mistralai/mistral-large-4-0', 'Mistral Large 4', { input: 0.7, output: 2.1 }),
  'openrouter-gemini-3.8-flash': openrouter('google/gemini-3.8-flash', 'Gemini 3.8 Flash on OpenRouter', { input: 0.825, output: 4.125 }),
  'openrouter-grok-4.3': openrouter('x-ai/grok-4.3', 'Grok 4.3 on OpenRouter', { input: 1.25, output: 2.5 }),
  'openrouter-llama-4-scout': openrouter('meta-llama/llama-4-scout', 'Llama 4 Scout', { input: 0.1, output: 0.3 }),

  // xAI Grok, paid (XAI_API_KEY)
  'xai-grok-4.3': xai('grok-4.3', 'Grok 4.3', { input: 1.25, output: 2.5 }),
  'xai-grok-4.7': xai('grok-4.7', 'Grok 4.7', { input: 2, output: 6 }),
};
