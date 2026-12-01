import type { HealthReport } from './health.js';
import type { WebhookScheme } from './webhooks.js';

/**
 * The connector interface (ADR 0029). A connector links Chainwright to one outside service and offers up to four
 * capabilities: triggers (outside events start runs), sources (read specs, stories, designs), sinks (write
 * results, defects, statuses) and notify (send messages). Sinks and notify are only ever called by the outbox, so
 * every outside write is retried and never duplicated.
 */

/** How a connector signs in to its service. Only secret names are listed; the values live in the secret store. */
export type ConnectorAuth =
  | { kind: 'oauth2'; authorizeUrl: string; tokenUrl: string; scopes: string[]; secrets: string[] }
  | { kind: 'api-token'; secrets: string[] }
  | { kind: 'app'; secrets: string[] }
  | { kind: 'none' };

/** What every handler gets: secrets by name, a logger and a signal that is aborted when the work should stop. */
export interface ConnectorContext {
  /** The connector's settings for one project, for example the Jira site and project key. Never secret values. */
  settings: Record<string, unknown>;
  /** Reads a secret by the name listed in the connector's auth. Undefined when it is not set. */
  secret(name: string): Promise<string | undefined>;
  log(message: string, details?: Record<string, unknown>): void;
  signal?: AbortSignal;
}

/** An inbound webhook as it arrived: headers in lower case and the body exactly as sent (signatures cover the bytes). */
export interface RawRequest {
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

/** A webhook that has passed signature verification, with its body parsed. */
export interface WebhookEvent {
  /** The event name from the service, for example `pull_request` from GitHub's `x-github-event` header. */
  name: string;
  /** The service's id for this delivery, when it sends one; repeats of the same delivery share it. */
  deliveryId?: string;
  headers: RawRequest['headers'];
  body: unknown;
}

/** What a trigger decided about an event: start a run, or ignore it and say why. */
export type TriggerDecision =
  | {
      action: 'run';
      /** Which flows to run, as the API's run selection (folders, tags or files). */
      selection: Record<string, unknown>;
      environment?: string;
      /** Where the result is reported back, for example a commit status; passed to the connector's sinks later. */
      reportTo?: Record<string, unknown>;
    }
  | { action: 'ignore'; reason: string };

export type TriggerHandler = (event: WebhookEvent, ctx: ConnectorContext) => Promise<TriggerDecision>;

/** One item a source returns: a story, a spec or a design frame, with a link back to where it came from. */
export interface SourceItem {
  id: string;
  title: string;
  url?: string;
  content: unknown;
}

export type SourceHandler = (query: Record<string, unknown>, ctx: ConnectorContext) => Promise<SourceItem[]>;

/** One delivery of an outbox entry to a sink. */
export interface SinkDelivery {
  payload: Record<string, unknown>;
  /** The same on every retry of this entry; pass it to services that accept one, and use it to look for an earlier write. */
  idempotencyKey: string;
  /** 1 on the first try. */
  attempt: number;
}

/** Writes to the outside service. What it returns (for example `{ issueKey: "PAY-12" }`) is stored with the entry. */
export type SinkHandler = (delivery: SinkDelivery, ctx: ConnectorContext) => Promise<Record<string, unknown> | void>;

export interface Connector {
  /** Lower-case letters, digits and dashes, for example `jira` or `github`. */
  id: string;
  /** The name people see, for example `Jira`. */
  name: string;
  auth: ConnectorAuth;
  /** How the service signs its webhooks. Required when the connector has triggers. */
  webhook?: WebhookScheme;
  triggers?: Record<string, TriggerHandler>;
  sources?: Record<string, SourceHandler>;
  sinks?: Record<string, SinkHandler>;
  /** Sends a message; delivered through the outbox like a sink named `notify`. */
  notify?: SinkHandler;
  /** Checks that the service answers and the credentials work. Wrapped by `checkHealth`, which adds a timeout. */
  health(ctx: ConnectorContext): Promise<HealthReport>;
}

export const CAPABILITIES = ['triggers', 'sources', 'sinks', 'notify'] as const;
export type Capability = (typeof CAPABILITIES)[number];

export class ConnectorDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConnectorDefinitionError';
  }
}

const ID = /^[a-z][a-z0-9-]{1,39}$/;
const NAME = /^[a-z][a-z0-9_-]{0,39}$/;

/** The capabilities a connector offers, in a fixed order. */
export function capabilitiesOf(c: Connector): Capability[] {
  return CAPABILITIES.filter((k) => (k === 'notify' ? Boolean(c.notify) : Object.keys(c[k] ?? {}).length > 0));
}

/** Checks a connector's shape and returns it unchanged; mistakes are reported in plain words when it loads. */
export function defineConnector<C extends Connector>(c: C): C {
  const label = c.id ? `Connector "${c.id}"` : 'A connector';
  if (!ID.test(c.id)) throw new ConnectorDefinitionError(`${label} needs an id of 2 to 40 lower-case letters, digits and dashes, starting with a letter.`);
  if (!c.name?.trim()) throw new ConnectorDefinitionError(`${label} needs a name for people to read.`);
  if (capabilitiesOf(c).length === 0) throw new ConnectorDefinitionError(`${label} offers nothing: add at least one trigger, source, sink or notify.`);
  for (const k of ['triggers', 'sources', 'sinks'] as const) {
    for (const name of Object.keys(c[k] ?? {})) {
      if (!NAME.test(name)) throw new ConnectorDefinitionError(`${label} has a ${k.slice(0, -1)} named "${name}"; use lower-case letters, digits, dashes and underscores.`);
    }
  }
  if (c.sinks && 'notify' in c.sinks) throw new ConnectorDefinitionError(`${label} has a sink named "notify"; that name is kept for the notify capability.`);
  if (Object.keys(c.triggers ?? {}).length > 0 && !c.webhook) {
    throw new ConnectorDefinitionError(`${label} has triggers but no webhook scheme, so its webhooks could not be verified. Add \`webhook\`.`);
  }
  if (c.auth.kind !== 'none' && c.auth.secrets.length === 0) {
    throw new ConnectorDefinitionError(`${label} signs in with ${c.auth.kind} but lists no secret names.`);
  }
  return c;
}

/** The connectors one process knows, by id. */
export class ConnectorRegistry {
  private readonly byId = new Map<string, Connector>();

  constructor(connectors: Connector[] = []) {
    for (const c of connectors) this.register(c);
  }

  register(c: Connector): void {
    defineConnector(c);
    if (this.byId.has(c.id)) throw new ConnectorDefinitionError(`Two connectors use the id "${c.id}"; each needs its own.`);
    this.byId.set(c.id, c);
  }

  get(id: string): Connector | undefined {
    return this.byId.get(id);
  }

  list(): Connector[] {
    return [...this.byId.values()];
  }

  /** The handler the outbox calls for one entry: a sink by name, or `notify`. */
  sink(connectorId: string, operation: string): SinkHandler | undefined {
    const c = this.byId.get(connectorId);
    if (!c) return undefined;
    return operation === 'notify' ? c.notify : c.sinks?.[operation];
  }
}
