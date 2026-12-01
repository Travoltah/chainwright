import type { Connector, ConnectorContext } from './connector.js';
import { wait } from './wait.js';

/**
 * Health checks (ADR 0029). Each connector says whether its service answers and its credentials work; `checkHealth`
 * adds a time limit, turns errors into plain messages and warns before a token runs out, for the Integrations screen.
 */

export const HEALTH_STATES = ['ok', 'degraded', 'down'] as const;
export type HealthState = (typeof HEALTH_STATES)[number];

/** What a connector's own `health()` returns. */
export interface HealthReport {
  state: HealthState;
  /** One plain sentence, for example "Signed in to acme.atlassian.net as the Chainwright bot." */
  message: string;
  /** When the credentials stop working, when the service says. */
  tokenExpiresAt?: Date | string;
}

/** A finished check, as stored and shown. */
export interface HealthStatus {
  connector: string;
  state: HealthState;
  message: string;
  checkedAt: string;
  tookMs: number;
  tokenExpiresAt?: string;
}

export interface HealthOptions {
  /** How long the service may take to answer. Default 10 seconds. */
  timeoutMs?: number;
  /** Warn this many days before the token runs out. Default 7. */
  warnDays?: number;
  now?: () => Date;
}

const DAY = 24 * 60 * 60 * 1000;

function day(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Runs a connector's health check with a time limit. Never throws: a failure is a `down` status saying why. */
export async function checkHealth(connector: Connector, ctx: ConnectorContext, options: HealthOptions = {}): Promise<HealthStatus> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const warnDays = options.warnDays ?? 7;
  const now = options.now ?? (() => new Date());
  const started = now();
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  ctx.signal?.addEventListener('abort', onOuterAbort, { once: true });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${connector.name} did not answer within ${wait(timeoutMs)}.`));
      controller.abort();
    }, timeoutMs);
  });

  let report: HealthReport;
  try {
    report = await Promise.race([connector.health({ ...ctx, signal: controller.signal }), timeout]);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    report = { state: 'down', message: `${connector.name} could not be checked: ${why}` };
  } finally {
    clearTimeout(timer);
    ctx.signal?.removeEventListener('abort', onOuterAbort);
  }

  const checkedAt = now();
  const status: HealthStatus = {
    connector: connector.id,
    state: report.state,
    message: report.message,
    checkedAt: checkedAt.toISOString(),
    tookMs: Math.max(0, checkedAt.getTime() - started.getTime()),
  };
  if (report.tokenExpiresAt !== undefined) {
    const expires = new Date(report.tokenExpiresAt);
    if (!Number.isNaN(expires.getTime())) {
      status.tokenExpiresAt = expires.toISOString();
      const left = expires.getTime() - checkedAt.getTime();
      if (left <= 0) {
        status.state = 'down';
        status.message = `The ${connector.name} credentials ran out on ${day(expires)}. Connect ${connector.name} again to renew them.`;
      } else if (left <= warnDays * DAY && status.state === 'ok') {
        status.state = 'degraded';
        status.message = `${report.message} The credentials run out on ${day(expires)}; connect ${connector.name} again before then.`;
      }
    }
  }
  return status;
}
