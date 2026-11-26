/**
 * Temporal workflows (ADR 0017). Workflow code is deterministic and holds no execution logic: it loops over the
 * flow's steps, sends each to the queue of its channel, and makes sure cleanup runs after a cancellation.
 */
import {
  ActivityCancellationType,
  ActivityFailure,
  CancellationScope,
  isCancellation,
  proxyActivities,
  TimeoutFailure,
} from '@temporalio/workflow';
import { QUEUES, queueForChannel, type FlowActivities, type FlowRunInput, type FlowRunOutput, type StepActivities } from './types.js';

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

  const runOne = async (position: number): Promise<void> => {
    const planned = plan.steps[position];
    if (!planned) return;
    const web = planned.channel === 'web';
    if (web && browserLost) {
      await steps(QUEUES.flows, planned.budgetMs, false).runStep({ runFlowId, position, cancelled, browserLost: true });
      return;
    }
    const owned = web && browserQueue !== undefined;
    const queue = owned && browserQueue !== undefined ? browserQueue : queueForChannel(planned.channel);
    try {
      const report = await steps(queue, planned.budgetMs, owned).runStep({ runFlowId, position, cancelled });
      if (report.workerQueue !== undefined) browserQueue = report.workerQueue;
    } catch (e) {
      if (!(owned && isScheduleToStartTimeout(e))) throw e;
      // The worker that held the browser is gone: this and later web steps end in error; cleanup still runs.
      browserLost = true;
      browserQueue = undefined;
      await steps(QUEUES.flows, planned.budgetMs, false).runStep({ runFlowId, position, cancelled, browserLost: true });
    }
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
