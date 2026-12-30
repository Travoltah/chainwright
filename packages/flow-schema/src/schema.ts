/**
 * Schema for Chainwright flow files (`*.flow.yaml`).
 *
 * A flow is one business process tested end to end. It has optional `setup`
 * steps, the main `steps`, and `teardown` steps that always run. Every step
 * runs on one channel and is either:
 *  - explicit: it carries the channel details (an HTTP request, a SQL query, ...), or
 *  - intent-only: it carries a plain-English `intent` that the AI author compiles later.
 *
 * The full reference lives in docs/reference/flow-format.md. Keep the two in sync.
 */
import { z } from 'zod';
import { parseDuration } from './duration.js';

export const CHANNELS = ['web', 'api', 'db', 'ussd', 'sms', 'mobile', 'perf'] as const;
export type Channel = (typeof CHANNELS)[number];

export const CHANNEL_LABELS: Record<Channel, string> = {
  web: 'Web',
  api: 'API',
  db: 'Database',
  ussd: 'USSD',
  sms: 'SMS',
  mobile: 'Mobile',
  perf: 'Performance',
};

export const STEP_ID_PATTERN = /^[a-z][a-z0-9_]*$/;
export const FLOW_ID_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;
export const DURATION_PATTERN = /^\d+(\.\d+)?(ms|s|m)$/;
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The most data rows a flow may run at the same time (`parallelRows`). */
export const MAX_PARALLEL_ROWS = 16;

const Duration = z.string().regex(DURATION_PATTERN, 'Use a duration such as 500ms, 30s or 2m');

const common = {
  id: z
    .string()
    .regex(STEP_ID_PATTERN, 'Step ids start with a lowercase letter and use only lowercase letters, digits and underscores'),
  /** Plain-English sentence shown in the business view. */
  name: z.string().min(1).optional(),
  /** Plain-English description of what the step should do; compiled by the AI author. */
  intent: z.string().min(1).optional(),
  /**
   * The expected result in plain English, as a business tester writes it (for example in a sheet, build plan 15.1).
   * The AI author turns it into checks; it never runs by itself.
   */
  expected: z.string().min(1).optional(),
  /** Values to save from the step output, by name. */
  extract: z
    .record(z.string().regex(NAME_PATTERN, 'Extract names must be identifiers such as txnRef'), z.string().min(1))
    .optional(),
  /** Checks on the step output: path -> expected value or matcher. */
  assert: z.record(z.string().min(1), z.unknown()).optional(),
  timeout: Duration.optional(),
  retry: z
    .strictObject({
      attempts: z.number().int().min(1).max(10),
      delay: Duration.optional(),
    })
    .optional(),
  /** Run this step even when an earlier step failed. Teardown steps always run. */
  runAlways: z.boolean().optional(),
};

const HttpMethod = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

const HttpRequest = z.strictObject({
  method: HttpMethod.default('GET'),
  url: z.string().min(1),
  headers: z.record(z.string(), z.string()).optional(),
  query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  body: z.unknown().optional(),
});

export const ApiStepSchema = z.strictObject({
  ...common,
  channel: z.literal('api'),
  request: HttpRequest.optional(),
});

export const DbStepSchema = z.strictObject({
  ...common,
  channel: z.literal('db'),
  /** Named connection configured by an admin; defaults to "default". */
  connection: z.string().min(1).optional(),
  query: z.string().min(1).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
});

/** The most rows a dataset from a database query may have; each row is a separate run. */
export const MAX_QUERY_ROWS = 500;

/**
 * A dataset read from a database when the run starts: one row per result row. Read-only (SELECT or WITH only).
 * `params` may use ${env.*}, ${secrets.*} and context values.
 */
export const DataQuerySchema = z.strictObject({
  /** Named connection from the environment's databases:, as for database steps; defaults to "default". */
  connection: z.string().min(1).optional(),
  query: z.string().min(1, 'Give the data query a SELECT statement'),
  params: z.record(z.string(), z.unknown()).optional(),
});

export type DataQuery = z.output<typeof DataQuerySchema>;

/** Data set names: lower-case letters, digits, "-" and "_", starting with a letter or digit (ADR 0047). */
export const DATA_SET_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const DATA_SET_NAME_RULE = 'Data set names use lower-case letters, digits, "-" and "_" (at most 64), such as customers or agents_ke';

/**
 * A data set by name (ADR 0047): stored in the project for runs through the API, or `<name>.csv`, `.yaml`, `.yml`
 * or `.json` in the `--data-sets` folder for `cw run`.
 */
export const DataSetRefSchema = z.strictObject({
  set: z.string().regex(DATA_SET_NAME, DATA_SET_NAME_RULE),
});

export type DataSetRef = z.output<typeof DataSetRefSchema>;

/** The most rows one flow may lease from a pool (`take`). */
export const MAX_POOL_TAKE = 16;
/** How long a flow waits for a free pool row when it sets no `wait`. */
export const DEFAULT_POOL_WAIT = '10m';
/** The longest a flow may wait for a free pool row (`wait`). */
export const MAX_POOL_WAIT_MS = 60 * 60_000;
const TAKE_RULE = `take must be a whole number from 1 to ${MAX_POOL_TAKE}`;
const WAIT_RULE = 'wait must be a duration of at most 60m, such as 30s or 10m';

/**
 * A pool (ADR 0047): a data set whose rows are leased, one flow run at a time. The flow runs `take` times, each run
 * on a row no other run holds, waiting up to `wait` for one to come free.
 */
export const DataPoolSchema = z.strictObject({
  pool: z.string().regex(DATA_SET_NAME, DATA_SET_NAME_RULE),
  // refine rather than .int(): inside the data union, .int() fails as a type mismatch and hides this message.
  take: z.number(TAKE_RULE).min(1, TAKE_RULE).max(MAX_POOL_TAKE, TAKE_RULE).refine(Number.isInteger, TAKE_RULE).default(1),
  wait: z
    .string(WAIT_RULE)
    .regex(DURATION_PATTERN, WAIT_RULE)
    .refine((v) => !DURATION_PATTERN.test(v) || parseDuration(v) <= MAX_POOL_WAIT_MS, WAIT_RULE)
    .default(DEFAULT_POOL_WAIT),
});

export type DataPool = z.output<typeof DataPoolSchema>;

/** True when a flow's data: leases rows from a pool (`data: { pool: agents }`). */
export function isDataPool(data: Flow['data']): data is DataPool {
  return typeof data === 'object' && data !== null && !Array.isArray(data) && 'pool' in data;
}

/** True when a flow's data: is a database query rather than a file, inline rows or a data set. */
export function isDataQuery(data: Flow['data']): data is DataQuery {
  return typeof data === 'object' && data !== null && !Array.isArray(data) && 'query' in data;
}

/** True when a flow's data: names a data set (`data: { set: customers }`). */
export function isDataSetRef(data: Flow['data']): data is DataSetRef {
  return typeof data === 'object' && data !== null && !Array.isArray(data) && 'set' in data;
}

export const UssdStepSchema = z.strictObject({
  ...common,
  channel: z.literal('ussd'),
  /** The code to dial, such as "*123#". Defaults to the environment's ussd.serviceCode (ADR 0044). */
  session: z.string().min(1).optional(),
  /** The phone number dialling. Defaults to the environment's ussd.msisdn. */
  msisdn: z.union([z.string().min(1), z.number()]).transform(String).optional(),
  inputs: z.array(z.union([z.string(), z.number()]).transform(String)).optional(),
  expect: z.strictObject({ finalScreen: z.string().optional() }).optional(),
});

export const SmsStepSchema = z.strictObject({
  ...common,
  channel: z.literal('sms'),
  waitFor: z
    .strictObject({
      to: z.string().min(1),
      from: z.string().optional(),
      contains: z.string().optional(),
      timeout: Duration.optional(),
    })
    .optional(),
});

const UiAction = z.record(z.string(), z.unknown());

export const WebStepSchema = z.strictObject({
  ...common,
  channel: z.literal('web'),
  actions: z.array(UiAction).optional(),
});

export const MobileStepSchema = z.strictObject({
  ...common,
  channel: z.literal('mobile'),
  /** Single-key maps, or the bare words launch and hideKeyboard (ADR 0061). */
  actions: z.array(z.union([z.string(), UiAction])).optional(),
});

/** The limits a load test must stay within (ADR 0063): response times at most, errors at most, throughput at least. */
const PerfThresholds = z.strictObject(
  {
    avg: Duration.optional(),
    p50: Duration.optional(),
    p90: Duration.optional(),
    p95: Duration.optional(),
    p99: Duration.optional(),
    max: Duration.optional(),
    errors: z
      .string({ error: 'Write errors as a percentage of requests, such as 1% or 0.5%' })
      .regex(/^\d+(\.\d+)?%$/, 'Write errors as a percentage of requests, such as 1% or 0.5%')
      .optional(),
    throughput: z
      .string({ error: 'Write throughput as requests a second, such as 20/s' })
      .regex(/^\d+(\.\d+)?\/s$/, 'Write throughput as requests a second, such as 20/s')
      .optional(),
  },
  {
    error: (issue) =>
      issue.code === 'unrecognized_keys'
        ? `Thresholds are avg, p50, p90, p95, p99 and max (response times), errors (a percentage) and throughput (requests a second); "${issue.keys.join('", "')}" is not one of them`
        : undefined,
  },
);

export const PerfStepSchema = z.strictObject({
  ...common,
  channel: z.literal('perf'),
  profile: z
    .strictObject({
      /** Virtual users at the peak, each sending the request again and again. */
      users: z.number().int().min(1).max(10_000),
      /** How long the peak lasts. */
      duration: Duration,
      /** How long it takes to go from no users to `users`. */
      rampUp: Duration.optional(),
      /** Each user's pause between requests. */
      thinkTime: Duration.optional(),
      thresholds: PerfThresholds.optional(),
    })
    .optional(),
  /** The request each user sends, written out or copied from an API step of the flow: { from: <step id> }. */
  request: z
    .union([HttpRequest, z.strictObject({ from: z.string().regex(STEP_ID_PATTERN, 'from names an API step of this flow by its id') })])
    .optional(),
  /** A response with another status counts as an error. Without it, statuses of 400 and above do. */
  expect: z
    .strictObject({ status: z.union([z.number().int().min(100).max(599), z.array(z.number().int().min(100).max(599)).min(1)]) })
    .optional(),
});

export const StepSchema = z.discriminatedUnion(
  'channel',
  [ApiStepSchema, DbStepSchema, UssdStepSchema, SmsStepSchema, WebStepSchema, MobileStepSchema, PerfStepSchema],
  {
    error: (issue) =>
      issue.code === 'invalid_union' ? `channel must be one of: ${CHANNELS.join(', ')}` : undefined,
  },
);

export const FlowSchema = z.strictObject({
  flow: z.string().min(1, 'Give the flow a name'),
  id: z
    .string()
    .regex(FLOW_ID_PATTERN, 'Flow ids use lowercase words separated by dots or hyphens, such as payments.cash-out'),
  description: z.string().optional(),
  tags: z.array(z.string().min(1)).default([]),
  /** Link to the requirement this flow covers, such as JIRA:PAY-412. */
  requirement: z.string().optional(),
  /**
   * Test data; the flow runs once per row. A file next to the flow ("datasets/subscribers.csv",
   * "datasets/subscribers.yaml#active_wallet"), an inline list of rows, a database query run when the run starts,
   * a data set by name (`{ set: customers }`, ADR 0047), or a pool whose rows are leased (`{ pool: agents }`).
   */
  data: z
    .union([
      z.string().min(1),
      z.array(z.record(z.string(), z.unknown()), 'data must be a dataset file name, a list of rows, a query or a data set').min(1, 'data needs at least one row'),
      DataSetRefSchema,
      DataPoolSchema,
      DataQuerySchema,
    ], { error: 'data must be a dataset file name, a list of rows, a data set ({ set: customers }), a pool ({ pool: agents }) or a database query ({ query: ... })' })
    .optional(),
  /**
   * How many data rows may run at the same time (1 to 16). Default 1: rows run one after another. Only set it when
   * rows do not touch the same records, since rows that run together see each other's changes.
   */
  parallelRows: z
    .number('parallelRows must be a whole number from 1 to 16')
    .int('parallelRows must be a whole number from 1 to 16')
    .min(1, 'parallelRows must be a whole number from 1 to 16')
    .max(MAX_PARALLEL_ROWS, 'parallelRows must be a whole number from 1 to 16')
    .optional(),
  /** Named values available to every step as ${name}. */
  context: z.record(z.string().regex(NAME_PATTERN, 'Context names must be identifiers'), z.unknown()).default({}),
  setup: z.array(StepSchema).default([]),
  steps: z.array(StepSchema).min(1, 'A flow needs at least one step'),
  teardown: z.array(StepSchema).default([]),
});

export type Flow = z.output<typeof FlowSchema>;
export type Step = z.output<typeof StepSchema>;
export type ApiStep = z.output<typeof ApiStepSchema>;
export type DbStep = z.output<typeof DbStepSchema>;
export type UssdStep = z.output<typeof UssdStepSchema>;
export type SmsStep = z.output<typeof SmsStepSchema>;
export type WebStep = z.output<typeof WebStepSchema>;
export type MobileStep = z.output<typeof MobileStepSchema>;
export type PerfStep = z.output<typeof PerfStepSchema>;
export type Phase = 'setup' | 'steps' | 'teardown';

/** What an explicit step must carry, per channel. Used in validation messages. */
export const COMPILED_FIELDS: Record<Channel, string> = {
  api: 'a request',
  db: 'a query',
  ussd: 'a session or inputs',
  sms: 'a waitFor block',
  web: 'actions',
  mobile: 'actions',
  perf: 'a profile and a request',
};

/** True when the step has the concrete channel details needed to run without the AI author. */
export function isCompiled(step: Step): boolean {
  switch (step.channel) {
    case 'api':
      return step.request !== undefined;
    case 'db':
      return step.query !== undefined;
    case 'ussd':
      return step.session !== undefined || step.inputs !== undefined;
    case 'sms':
      return step.waitFor !== undefined;
    case 'web':
    case 'mobile':
      return (step.actions?.length ?? 0) > 0;
    case 'perf':
      return step.profile !== undefined && step.request !== undefined;
  }
}
