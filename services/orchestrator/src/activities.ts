/** Activities: the only place the orchestrator runs flows. They call the engine (ADR 0010, ADR 0017). */
import { ApplicationFailure } from '@temporalio/activity';
import {
  createDefaultAdapters,
  parseDatabases,
  parseWebConfig,
  runFlow,
  secretNamesIn,
  type SecretProvider,
} from '@chainwright/engine';
import { parseFlow } from '@chainwright/flow-schema';
import type { FlowActivities, FlowRunInput, FlowRunOutput } from './types.js';

export interface ActivityOptions {
  /** Where secret values come from, in this worker's process. */
  secrets?: SecretProvider;
}

/** Used when CW_SECRETS_DIR is not set: no secret values, and a message saying how to add them. */
export const workerWithoutSecrets: SecretProvider = {
  resolve: async () => ({}),
  missingHint: () => 'This worker has no secrets folder. Set CW_SECRETS_DIR to a folder with one file per secret, named after the secret, and restart the worker.',
};

function invalid(message: string): ApplicationFailure {
  return ApplicationFailure.create({ type: 'InvalidFlow', message, nonRetryable: true });
}

export function createActivities(options: ActivityOptions = {}): FlowActivities {
  const secretProvider = options.secrets ?? workerWithoutSecrets;
  return {
    async runWholeFlow(input: FlowRunInput): Promise<FlowRunOutput> {
      const parsed = parseFlow(input.flowSource);
      if (!parsed.flow) {
        const first = parsed.issues.find((i) => i.level === 'error');
        throw invalid(`${input.file} cannot run: ${first ? `${first.path ? `${first.path}: ` : ''}${first.message}` : 'it has errors'}`);
      }
      const flow = parsed.flow;
      if (flow.data !== undefined) {
        throw invalid(`${input.file} has a data: section. Runs with data rows go through the orchestrator from slice 2.6; run it with the in-process executor until then.`);
      }

      const names = [...new Set([...(input.secretNames ?? []), ...secretNamesIn(flow)])].sort();
      const secrets = await secretProvider.resolve(names);
      let databases;
      let web;
      try {
        databases = parseDatabases(input.databases);
        web = parseWebConfig(input.web);
      } catch (e) {
        throw invalid(`The environment for ${input.file} is not valid: ${(e as Error).message}`);
      }
      const adapters = createDefaultAdapters({ databases, web, secrets });
      try {
        const result = await runFlow(flow, {
          env: input.env ?? {},
          data: input.data ?? {},
          secrets,
          adapters,
          missingSecretHint: (name) => secretProvider.missingHint(name),
        });
        return {
          runId: input.runId,
          flowId: result.flowId,
          status: result.status,
          durationMs: result.durationMs,
          steps: result.steps.map((s) => ({
            id: s.id,
            phase: s.phase,
            status: s.status,
            attempts: s.attempts,
            durationMs: s.durationMs,
            ...(s.message !== undefined ? { message: s.message } : {}),
          })),
        };
      } finally {
        await adapters.close();
      }
    },
  };
}
