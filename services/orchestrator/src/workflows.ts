/**
 * Temporal workflows (ADR 0017). Workflow code is deterministic and holds no execution logic: it loops over the
 * flow's steps, sends each to the queue of its channel, and makes sure cleanup runs after a cancellation.
 */
import {
  ActivityCancellationType,
  ActivityFailure,
  CancellationScope,
  ChildWorkflowCancellationType,
  condition,
  executeChild,
  isCancellation,
  proxyActivities,
  sleep,
  TimeoutFailure,
  uuid4,
  workflowInfo,
} from '@temporalio/workflow';
import {
  QUEUES,
  queueForChannel,
  type FlowActivities,
  type FlowPlan,
  type FlowRunInput,
  type FlowRunOutput,
  type ScheduledRunInput,
  type ScheduledRunOutput,
  type StepActivities,
  type StepReport,
  type SuiteRunInput,
  type SuiteRunOutput,
} from './types.js';

/** Added to a step's own time budget for the activity's start-to-close timeout (loading state, writing results). */
const MARGIN_MS = 60_000;
/** How long a web step waits for the worker that holds the run's browser before treating the browser as lost. */
const BROWSER_OWNER_WAIT_MS = 60_000;
/** How long a step waits for any worker on its queue before it ends in error naming the queue. */
const QUEUE_WAIT_MS = 10 * 60_000;
/** How often a run of a pool flow looks for a free row while every row is held (ADR 0047). */
const POOL_POLL_MS = 15_000;
/** How often a held pool lease is renewed; a lease lasts 5 minutes without renewal. */
const LEASE_RENEW_MS = 60_000;

const flows = proxyActivities<FlowActivities>({
  taskQueue: QUEUES.flows,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 10, nonRetryableErrorTypes: ['InvalidRunState'] },
});

function isScheduleToStartTimeout(e: unknown): boolean {
  return e instanceof ActivityFailure && e.cause instanceof TimeoutFailure && e.cause.timeoutType === 'SCHEDULE_TO_START';
}

/**
 * Leases a row for a run of a pool flow (ADR 0047). While every row is held it waits on a durable timer, looking
 * again every 15 seconds, up to the flow's `wait`. Returns the lease id, or the flow run's output when no row came
 * free in time (it then ran no step). A cancellation while waiting ends the flow run without a row.
 */
async function leaseRow(runFlowId: string, waitMs: number): Promise<string | FlowRunOutput> {
  const deadline = Date.now() + waitMs;
  try {
    for (;;) {
      const outcome = await flows.leaseRow(runFlowId);
      if (outcome.leaseId !== undefined) return outcome.leaseId;
      const left = deadline - Date.now();
      if (left <= 0) return await flows.failPoolWait(runFlowId);
      await sleep(Math.min(POOL_POLL_MS, left));
    }
  } catch (e) {
    if (!isCancellation(e)) throw e;
    await CancellationScope.nonCancellable(() => flows.finishFlow({ runFlowId, cancelled: true }));
    throw e;
  }
}

/**
 * Renews the lease every minute until the returned function is called, which stops renewing and frees the lease.
 * Renewing goes on after a cancellation, since teardown steps still use the row.
 */
function holdLease(leaseId: string): () => Promise<void> {
  let held = true;
  const renewing = CancellationScope.nonCancellable(async () => {
    while (!(await condition(() => !held, LEASE_RENEW_MS))) {
      try {
        await flows.renewLease(leaseId);
      } catch {
        // Tried again at the next renewal; the lease lasts 5 minutes.
      }
    }
  });
  return async () => {
    held = false;
    await CancellationScope.nonCancellable(async () => {
      await renewing;
      await flows.releaseLease(leaseId);
    });
  };
}

/**
 * Runs one flow (or one data row) one activity per step. The workflow id is chosen by the caller. A run of a pool
 * flow first leases its row, holds it while its steps run, and frees it after teardown.
 */
export async function flowRun(input: FlowRunInput): Promise<FlowRunOutput> {
  const plan = await flows.planFlow(input.runFlowId);
  if (!plan.pool) return await runPlannedFlow(input, plan);
  const leased = await leaseRow(input.runFlowId, plan.pool.waitMs);
  if (typeof leased !== 'string') return leased;
  const release = holdLease(leased);
  try {
    return await runPlannedFlow(input, plan);
  } finally {
    await release();
  }
}

/** Runs the planned steps of one flow run, then its cleanup. */
async function runPlannedFlow(input: FlowRunInput, plan: FlowPlan): Promise<FlowRunOutput> {
  const { runFlowId } = input;
  const heartbeatTimeout = input.heartbeatTimeoutMs ?? 30_000;
  const queueWait = input.queueWaitMs ?? QUEUE_WAIT_MS;

  /** `waitMs`: how long the step may wait for a worker on the queue (unlimited when left out). */
  const steps = (taskQueue: string, budgetMs: number, waitMs?: number): StepActivities =>
    proxyActivities<StepActivities>({
      taskQueue,
      startToCloseTimeout: budgetMs + MARGIN_MS,
      heartbeatTimeout,
      ...(waitMs !== undefined ? { scheduleToStartTimeout: waitMs } : {}),
      // Temporal retries only infrastructure failures; a failed check is a result, not an error.
      retry: { maximumAttempts: 5, initialInterval: '1 second', nonRetryableErrorTypes: ['InvalidRunState'] },
      // Let a cancelled step record its result before the workflow moves on to cleanup.
      cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
    });

  let browserQueue: string | undefined;
  let browserLost = false;
  let cancelled = false;

  /** Attempts made by the step at the current position, while it waits to be tried again. */
  let attempt = 0;

  /** One call of runStep for the step at this position, sent to the right queue. */
  const callStep = async (position: number, budgetMs: number, channel: string): Promise<StepReport> => {
    const web = channel === 'web';
    const input = { runFlowId, position, cancelled, ...(attempt > 0 ? { attempt } : {}) };
    if (web && browserLost) return await steps(QUEUES.flows, budgetMs).runStep({ ...input, browserLost: true });
    const owned = web && browserQueue !== undefined;
    const queue = owned && browserQueue !== undefined ? browserQueue : queueForChannel(channel);
    try {
      const report = await steps(queue, budgetMs, owned ? BROWSER_OWNER_WAIT_MS : queueWait).runStep(input);
      if (report.workerQueue !== undefined) browserQueue = report.workerQueue;
      return report;
    } catch (e) {
      if (!isScheduleToStartTimeout(e)) throw e;
      if (owned) {
        // The worker that held the browser is gone: this and later web steps end in error; cleanup still runs.
        browserLost = true;
        browserQueue = undefined;
        return await steps(QUEUES.flows, budgetMs).runStep({ ...input, browserLost: true });
      }
      // No worker serves the step's queue (for example CW_WORKER_QUEUES without telco): the step ends in error.
      return await steps(QUEUES.flows, budgetMs).runStep({ ...input, unservedQueue: queue });
    }
  };

  const runOne = async (position: number): Promise<void> => {
    const planned = plan.steps[position];
    if (!planned) return;
    for (;;) {
      const report = await callStep(position, planned.budgetMs, planned.channel);
      if (report.retryInMs === undefined) break;
      attempt = report.attempts ?? attempt + 1;
      // A durable timer: no worker is held while the step waits to be tried again, and a cancellation ends it.
      await sleep(report.retryInMs);
    }
    attempt = 0;
  };

  let position = 0;
  let cancellation: unknown;
  try {
    for (; position < plan.steps.length; position++) await runOne(position);
  } catch (e) {
    if (!isCancellation(e)) throw e;
    cancelled = true;
    cancellation = e;
  }

  const output = await CancellationScope.nonCancellable(async () => {
    // After a cancellation, finish the remaining positions: main steps are skipped, teardown runs.
    // The step that was running when the cancellation came is safe to ask for again (runStep is idempotent).
    for (; position < plan.steps.length; position++) await runOne(position);
    if (browserQueue !== undefined) {
      try {
        await steps(browserQueue, 0, BROWSER_OWNER_WAIT_MS).endRun(runFlowId);
      } catch {
        // The worker is gone; it closes idle browsers itself.
      }
    }
    return await flows.finishFlow({ runFlowId, cancelled });
  });
  if (cancelled) throw cancellation;
  return output;
}

/**
 * Starts `run(i)` for i = 0..count-1, keeping up to `limit` running; each free slot takes the next one in order.
 * Once one throws (an error or a cancellation), or `stop()` says so, none starts; the error is passed on after the
 * running ones end. With a limit of 1 it is a plain loop, so its commands match histories from before it existed.
 */
async function pool(count: number, limit: number, run: (i: number) => Promise<void>, stop: () => boolean = () => false): Promise<void> {
  let next = 0;
  let thrown = false;
  const slot = async (): Promise<void> => {
    while (next < count && !thrown && !stop()) {
      try {
        await run(next++);
      } catch (e) {
        thrown = true;
        throw e;
      }
    }
  };
  const ended = await Promise.allSettled(Array.from({ length: Math.max(1, Math.min(limit, count)) }, slot));
  const failure = ended.find((e): e is PromiseRejectedResult => e.status === 'rejected');
  if (failure) throw failure.reason;
}

/**
 * Runs a whole run: one flowRun child per flow, and per data row for flows with a dataset, one after another
 * (ADR 0012, ADR 0013). The rows of a flow with parallelRows run up to that many at once (ADR 0034), and with
 * parallelFlows up to that many flows run at once (ADR 0036). With failFast no flow starts after one fails; the
 * running ones finish. A cancellation reaches the running children, which still run their cleanup; the run is
 * then finished as cancelled.
 */
export async function suiteRun(input: SuiteRunInput): Promise<SuiteRunOutput> {
  const parentId = workflowInfo().workflowId;
  let cancelled = false;
  let cancellation: unknown;
  let failed = false;
  const runGroup = async (g: number): Promise<void> => {
    const group = input.groups[g] ?? [];
    const statuses: string[] = [];
    // Up to parallelRows rows run at once; each free slot takes the next row.
    await pool(group.length, input.parallelRows?.[g] ?? 1, async (r) => {
      const out = await executeChild(flowRun, {
        workflowId: `${parentId}/flow-${g + 1}${group.length > 1 ? `-row-${r + 1}` : ''}`,
        args: [
          {
            runFlowId: group[r] ?? '',
            ...(input.heartbeatTimeoutMs !== undefined ? { heartbeatTimeoutMs: input.heartbeatTimeoutMs } : {}),
            ...(input.queueWaitMs !== undefined ? { queueWaitMs: input.queueWaitMs } : {}),
          },
        ],
        cancellationType: ChildWorkflowCancellationType.WAIT_CANCELLATION_COMPLETED,
      });
      statuses.push(out.status);
    });
    if (input.failFast && statuses.includes('failed')) failed = true;
  };
  try {
    await pool(input.groups.length, input.parallelFlows ?? 1, runGroup, () => failed);
  } catch (e) {
    if (!isCancellation(e)) throw e;
    cancelled = true;
    cancellation = e;
  }
  const output = await CancellationScope.nonCancellable(() =>
    flows.finishRun({ runId: input.runId, name: input.name, problems: input.problems, cancelled }),
  );
  if (cancelled) throw cancellation;
  return output;
}

/** The message of a failed activity or child workflow, without Temporal's wrapping. */
function reasonOf(e: unknown): string {
  const cause = e instanceof Error && e.cause instanceof Error ? e.cause : e;
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Started by a Temporal schedule each time it fires (slice 2.8, ADR 0019). Stores a fresh run from the schedule's
 * selection and runs it as a suiteRun child whose workflow id is the run id, so the run can be read, followed
 * and cancelled like any other. Waits for the run, so the schedule's overlap policy skips a firing while the
 * previous run is still going.
 */
export async function scheduledRun(input: ScheduledRunInput): Promise<ScheduledRunOutput> {
  const runId = uuid4();
  const problem = (e: unknown): string => `The scheduled run stopped because of a problem in Chainwright, not in the system under test: ${reasonOf(e)}`;
  let start;
  try {
    start = await flows.startScheduledRun({ scheduleId: input.scheduleId, runId });
  } catch (e) {
    await flows.failRun({ runId, reason: problem(e) });
    return { runId, status: 'error' };
  }
  if (start.status !== 'ready') return { runId: start.runId ?? null, status: start.runId !== undefined ? 'error' : 'not_run' };

  try {
    const out = await executeChild(suiteRun, {
      workflowId: runId,
      args: [start.run],
      cancellationType: ChildWorkflowCancellationType.WAIT_CANCELLATION_COMPLETED,
    });
    return { runId, status: out.status };
  } catch (e) {
    // Cancelled through the API: suiteRun has already stored the run as cancelled.
    if (isCancellation(e)) return { runId, status: 'cancelled' };
    await CancellationScope.nonCancellable(() => flows.failRun({ runId, reason: problem(e) }));
    return { runId, status: 'error' };
  }
}
