/**
 * Run events for `GET /v1/runs/:runId/events` (build plan slice 1.8, ADR 0016 decision 6).
 *
 * Event ids are worked out from the run itself, so a live stream and a replay from the database give the same
 * ids for the same events, and `Last-Event-ID` works across both:
 *   run:queued 0, run:started 1, step:start 2 + 2p, step:end 3 + 2p (p = step position), run:finished 2 + 2n.
 */
import { Injectable } from '@nestjs/common';
import type { Run, RunStep } from '../db/types.js';

export type RunEventType = 'run:queued' | 'run:started' | 'step:start' | 'step:end' | 'run:finished';

export interface RunStreamEvent {
  id: number;
  type: RunEventType;
  data: Record<string, unknown>;
}

/** Where a step sits in the run; sent with step:start and step:end. */
export interface StepPlace {
  position: number;
  file: string | null;
  flowId: string;
  row: number | null;
  rowLabel: string | null;
  phase: string;
  stepId: string;
  label: string | null;
  channel: string;
}

/** A finished step as streamed: no evidence (read it with GET /v1/runs/:runId). Already masked. */
export interface StepOutcome extends StepPlace {
  status: string;
  attempts: number;
  durationMs: number;
  message: string | null;
  assertions: unknown[];
  extracted: Record<string, unknown>;
}

export const EVENT_ID = {
  queued: 0,
  started: 1,
  stepStart: (position: number): number => 2 + 2 * position,
  stepEnd: (position: number): number => 3 + 2 * position,
  finished: (steps: number): number => 2 + 2 * steps,
} as const;

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

export const queuedEvent = (runId: string, queuedAt: Date): RunStreamEvent => ({
  id: EVENT_ID.queued,
  type: 'run:queued',
  data: { runId, status: 'queued', queuedAt: queuedAt.toISOString() },
});

export const startedEvent = (runId: string, startedAt: Date): RunStreamEvent => ({
  id: EVENT_ID.started,
  type: 'run:started',
  data: { runId, status: 'running', startedAt: startedAt.toISOString() },
});

export const stepStartEvent = (place: StepPlace): RunStreamEvent => ({
  id: EVENT_ID.stepStart(place.position),
  type: 'step:start',
  data: { ...place },
});

export const stepEndEvent = (outcome: StepOutcome): RunStreamEvent => ({
  id: EVENT_ID.stepEnd(outcome.position),
  type: 'step:end',
  data: { ...outcome },
});

export const finishedEvent = (run: Pick<Run, 'id' | 'status' | 'finished_at' | 'message' | 'summary'>, steps: number): RunStreamEvent => ({
  id: EVENT_ID.finished(steps),
  type: 'run:finished',
  data: { runId: run.id, status: run.status, finishedAt: iso(run.finished_at), message: run.message, summary: run.summary },
});

export function outcomeOf(s: RunStep): StepOutcome {
  const outputs = s.outputs as { assertions?: unknown[]; extracted?: Record<string, unknown> };
  return {
    position: s.position,
    file: s.flow_file,
    flowId: s.flow_id,
    row: s.row_number,
    rowLabel: s.row_label,
    phase: s.phase,
    stepId: s.step_id,
    label: s.label,
    channel: s.channel,
    status: s.status,
    attempts: s.attempts,
    durationMs: s.duration_ms,
    message: s.message,
    assertions: outputs.assertions ?? [],
    extracted: outputs.extracted ?? {},
  };
}

/** The events of a run as stored, for clients that connect after it finished (or to another API instance). */
export function storedEvents(run: Run, steps: RunStep[]): RunStreamEvent[] {
  const events: RunStreamEvent[] = [queuedEvent(run.id, run.queued_at)];
  if (run.started_at !== null) events.push(startedEvent(run.id, run.started_at));
  for (const s of steps) {
    const outcome = outcomeOf(s);
    const { status: _s, attempts: _a, durationMs: _d, message: _m, assertions: _as, extracted: _e, ...place } = outcome;
    events.push(stepStartEvent(place), stepEndEvent(outcome));
  }
  if (run.finished_at !== null) events.push(finishedEvent(run, steps.length));
  return events;
}

type Listener = (event: RunStreamEvent) => void;

interface LiveRun {
  events: RunStreamEvent[];
  listeners: Set<Listener>;
}

/**
 * Events of runs executing in this process. A run is here from the moment it starts until its run:finished
 * event, which is published after the database has the final result; later clients replay from the database.
 */
@Injectable()
export class RunEventHub {
  private readonly live = new Map<string, LiveRun>();

  open(runId: string): void {
    this.live.set(runId, { events: [], listeners: new Set() });
  }

  publish(runId: string, event: RunStreamEvent): void {
    const run = this.live.get(runId);
    if (!run) return;
    run.events.push(event);
    for (const listener of run.listeners) listener(event);
    if (event.type === 'run:finished') this.live.delete(runId);
  }

  /** Closes a run that ended without run:finished (it should not happen); clients fall back to the database. */
  close(runId: string): void {
    this.live.delete(runId);
  }

  /**
   * Returns the events so far and calls `listener` for each later one, or null when the run is not live here.
   * Call the returned function to stop listening.
   */
  subscribe(runId: string, listener: Listener): { past: RunStreamEvent[]; stop: () => void } | null {
    const run = this.live.get(runId);
    if (!run) return null;
    run.listeners.add(listener);
    return { past: [...run.events], stop: () => run.listeners.delete(listener) };
  }
}
