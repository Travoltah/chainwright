/**
 * Temporal workflows (ADR 0017). Workflow code is deterministic and holds no execution logic: it loops over the
 * flow's steps, sends each to the queue of its channel, and makes sure cleanup runs after a cancellation.
 */
import {
  ActivityCancellationType,
  ActivityFailure,
  CancellationScope,
  ChildWorkflowCancellationType,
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

const flows = proxyActivities<FlowActivities>({
  taskQueue: QUEUES.flows,
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 10, nonRetryableErrorTypes: ['InvalidRunState'] },
});

function isScheduleToStartTimeout(e: unknown): boolean {
  return e instanceof ActivityFailure && e.cause instanceof TimeoutFailure && e.cause.timeoutType === 'SCHEDULE_TO_START';
}

/** Runs one flow (or one data row) one activity per step. The workflow id is chosen by the caller. */
export async function flowRun(input: FlowRunInput): Promise<FlowRunOutput> {
  const { runFlowId } = input;
  const heartbeatTimeout = input.heartbeatTimeoutMs ?? 30_000;
  const plan = await flows.planFlow(runFlowId);

  const steps = (taskQueue: string, budgetMs: number, waitForOwner: boolean): StepActivities =>
    proxyActivities<StepActivities>({
      taskQueue,
      startToCloseTimeout: budgetMs + MARGIN_MS,
      heartbeatTimeout,
      ...(waitForOwner ? { scheduleToStartTimeout: BROWSER_OWNER_WAIT_MS } : {}),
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
    if (web && browserLost) return await steps(QUEUES.flows, budgetMs, false).runStep({ ...input, browserLost: true });
    const owned = web && browserQueue !== undefined;
    const queue = owned && browserQueue !== undefined ? browserQueue : queueForChannel(channel);
    try {
      const report = await steps(queue, budgetMs, owned).runStep(input);
      if (report.workerQueue !== undefined) browserQueue = report.workerQueue;
      return report;
    } catch (e) {
      if (!(owned && isScheduleToStartTimeout(e))) throw e;
      // The worker that held the browser is gone: this and later web steps end in error; cleanup still runs.
      browserLost = true;
      browserQueue = undefined;
      return await steps(QUEUES.flows, budgetMs, false).runStep({ ...input, browserLost: true });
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
        await steps(browserQueue, 0, true).endRun(runFlowId);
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
 * Runs a whole run: one flowRun child per flow, and per data row for flows with a dataset, one after another
 * (ADR 0012, ADR 0013); the rows of a flow with parallelRows run up to that many at once (ADR 0034).
 * With failFast it stops after the first flow that fails. A cancellation reaches the running children, which
 * still run their cleanup; the run is then finished as cancelled.
 */
export async function suiteRun(input: SuiteRunInput): Promise<SuiteRunOutput> {
  const parentId = workflowInfo().workflowId;
  let cancelled = false;
  let cancellation: unknown;
  try {
    for (let g = 0; g < input.groups.length; g++) {
      const group = input.groups[g] ?? [];
      const statuses: string[] = [];
      const runRow = async (r: number): Promise<void> => {
        const out = await executeChild(flowRun, {
          workflowId: `${parentId}/flow-${g + 1}${group.length > 1 ? `-row-${r + 1}` : ''}`,
          args: [{ runFlowId: group[r] ?? '', ...(input.heartbeatTimeoutMs !== undefined ? { heartbeatTimeoutMs: input.heartbeatTimeoutMs } : {}) }],
          cancellationType: ChildWorkflowCancellationType.WAIT_CANCELLATION_COMPLETED,
        });
        statuses.push(out.status);
      };
      // Up to parallelRows rows run at once (ADR 0034); each free slot takes the next row. Once a row ends in an
      // error or a cancellation no new row starts, and the error is passed on after the running rows end.
      const limit = Math.max(1, Math.min(input.parallelRows?.[g] ?? 1, group.length));
      let next = 0;
      let stopped = false;
      const slot = async (): Promise<void> => {
        while (next < group.length && !stopped) {
          try {
            await runRow(next++);
          } catch (e) {
            stopped = true;
            throw e;
          }
        }
      };
      const ended = await Promise.allSettled(Array.from({ length: limit }, slot));
      const failure = ended.find((e): e is PromiseRejectedResult => e.status === 'rejected');
      if (failure) throw failure.reason;
      if (input.failFast && statuses.includes('failed')) break;
    }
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
