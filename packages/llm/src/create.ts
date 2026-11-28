/** Builds an LlmClient from plain settings (CLI options, gateway routes). */
import { ClaudeProvider } from './claude.js';
import { GatewayClient } from './gateway.js';
import { OpenAiCompatibleProvider } from './openai-compatible.js';
import { LlmError, type LlmClient } from './types.js';

export const PROVIDERS = ['claude', 'openai-compatible'] as const;
export type ProviderName = (typeof PROVIDERS)[number];

export interface LlmSettings {
  /** Default `claude`. */
  provider?: ProviderName;
  model?: string;
  /** Required for `openai-compatible`. */
  baseUrl?: string;
  /** Send every call through the LLM gateway at this URL; it chooses provider and model. */
  gateway?: string;
  /** With `gateway`: the project the calls are for (budgets, audit log). */
  project?: string;
}

/**
 * Credentials come from the environment, never from settings: ANTHROPIC_API_KEY (or an `ant auth login`
 * profile) for Claude, OPENAI_API_KEY for an OpenAI-compatible server, CW_GATEWAY_TOKEN for the gateway.
 */
export function createLlmClient(settings: LlmSettings, env: Record<string, string | undefined> = process.env): LlmClient {
  if (settings.gateway) {
    if (settings.provider || settings.model || settings.baseUrl) {
      throw new LlmError('bad_request', "The LLM gateway chooses the provider and model for each task, so leave out the provider, model and base URL; change the gateway's routes instead.", 'gateway');
    }
    const token = env.CW_GATEWAY_TOKEN?.trim();
    return new GatewayClient({ url: settings.gateway, ...(token ? { token } : {}), ...(settings.project ? { project: settings.project } : {}) });
  }
  if (settings.project) {
    throw new LlmError('bad_request', 'A project is only used with the LLM gateway, which keeps budgets and the audit log per project. Add --gateway, or leave out --project.', settings.provider ?? 'claude');
  }
  const provider = settings.provider ?? 'claude';
  if (provider === 'claude') {
    if (settings.baseUrl) {
      throw new LlmError('bad_request', 'A base URL is only used with the openai-compatible provider. For Claude through a proxy, set ANTHROPIC_BASE_URL.', provider);
    }
    return new ClaudeProvider(settings.model ? { model: settings.model } : {});
  }
  if (!settings.baseUrl || !settings.model) {
    throw new LlmError(
      'bad_request',
      'The openai-compatible provider needs a base URL and a model, for example --base-url http://localhost:11434/v1 --model qwen3.',
      provider,
    );
  }
  const apiKey = env.OPENAI_API_KEY;
  return new OpenAiCompatibleProvider({ baseUrl: settings.baseUrl, model: settings.model, ...(apiKey ? { apiKey } : {}) });
}
