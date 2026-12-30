/**
 * Recording sessions (build plan 17.2, ADR 0060): the API runs a headless browser that an Author uses from the studio.
 * Pictures of the page stream out as server-sent events; clicks, typing, keys and scrolling come back; what the
 * person does is recorded as web actions, like `cw record`. Finishing returns the flow file with the recorded step,
 * which the studio saves through PUT .../flows/source like any edit. Sessions live in this API process.
 *
 * - POST   /v1/projects/:projectId/recordings                 start one (flows.write, an environment with web.baseUrl)
 * - GET    /v1/projects/:projectId/recordings/:id             where it is and what has been recorded
 * - GET    /v1/projects/:projectId/recordings/:id/events      server-sent events: frame, action, end
 * - POST   /v1/projects/:projectId/recordings/:id/input       a click, typing, a key or a scroll
 * - POST   /v1/projects/:projectId/recordings/:id/finish      the flow file with the recorded step; closes the browser
 * - DELETE /v1/projects/:projectId/recordings/:id             closes the browser without keeping anything
 */
import { randomUUID } from 'node:crypto';
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Res, type OnModuleDestroy } from '@nestjs/common';
import type { Response } from 'express';
import { chromiumInstalled, parseWebConfig, RECORDING_KEYS, RecordingSession, type RecordedEvent, type RecordingFrame } from '@chainwright/engine';
import { actionsYaml, describeTarget, RecordedFlowError, recordedFlowText, STEP_ID_PATTERN, type RecordedAction, type Target } from '@chainwright/flow-schema';
import { projectFlows } from '@chainwright/runs';
import { z } from 'zod';
import { writeAudit } from '../audit.js';
import { RequireAction } from '../auth/permissions.js';
import { CurrentPrincipal, type Principal } from '../auth/principal.js';
import type { ApiConfig } from '../config.js';
import type { Db } from '../db/database.js';
import { ApiError } from '../errors.js';
import { API_CONFIG, DATABASE } from '../injection.js';
import { ZodPipe } from '../validation.js';
import { checkFlowPath, hashOf, MAX_FLOW_BYTES, readFlowSource } from './flow-file.js';
import { findProject } from './lookup.js';

/** Each recording keeps a browser open in this process; this many may be open at once. */
export const MAX_RECORDINGS = 2;
/** A recording nobody has used for this long is closed. */
export const RECORDING_IDLE_MS = 10 * 60_000;
/** No recording stays open longer than this. */
export const RECORDING_MAX_MS = 60 * 60_000;

export const StartRecordingBody = z.strictObject({
  /** The environment whose web: settings (base address, browser, viewport, locale) the browser uses. */
  environment: z.string().min(1).max(63),
  /** Where to start: a path such as /login, or an address on the environment's base address. Default: the base address. */
  url: z.string().min(1).max(2000).optional(),
});
type StartRecordingBody = z.infer<typeof StartRecordingBody>;

export const RecordingInputBody = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('click'), x: z.number().min(0).max(4000), y: z.number().min(0).max(4000) }),
  z.strictObject({ type: z.literal('type'), text: z.string().min(1).max(1000) }),
  z.strictObject({ type: z.literal('press'), key: z.enum(RECORDING_KEYS) }),
  z.strictObject({ type: z.literal('scroll'), dy: z.number().min(-5000).max(5000) }),
]);
type RecordingInputBody = z.infer<typeof RecordingInputBody>;

export const FinishRecordingBody = z.strictObject({
  /** The flow file to record into, in the project folder: a new file, or one whose steps get the recorded step. */
  file: z.string().min(1).max(300),
  /** The new step's id. Default: recorded, then recorded_2, … */
  step: z.string().regex(STEP_ID_PATTERN, 'Step ids start with a lowercase letter and use only lowercase letters, digits and underscores').optional(),
  /** The file's text as the studio has it (an open pull request, say); without it the project folder's copy is used. */
  base: z.string().max(MAX_FLOW_BYTES).optional(),
});
type FinishRecordingBody = z.infer<typeof FinishRecordingBody>;

export interface RecordingView {
  id: string;
  environment: string;
  /** The address the page is on now. */
  url: string;
  width: number;
  height: number;
  /** The recorded actions so far, starting with the goto, as YAML lines and as data. */
  lines: string[];
  actions: RecordedAction[];
  /** Secret names used for typed values that looked like secrets. */
  secrets: string[];
  startedAt: string;
}

export interface FinishedRecording {
  file: string;
  /** The whole flow file with the recorded step: save it with PUT .../flows/source and this `hash`. */
  content: string;
  /** The hash of the file it was added to, or null for a new file. */
  hash: string | null;
  created: boolean;
  stepId: string;
  secrets: string[];
  actions: number;
}

interface Live {
  id: string;
  projectId: string;
  actor: string;
  environment: string;
  session: RecordingSession;
  startedAt: Date;
  idle: NodeJS.Timeout;
  max: NodeJS.Timeout;
  ended: Set<() => void>;
}

/** The open recordings of this process, by id. */
const live = new Map<string, Live>();
let starting = 0;

/** One event in a line, as the studio lists them: `click button "Save"`. */
export function recordedEventLine(e: RecordedEvent): string {
  const t = e.target ? describeTarget(e.target as Target) : 'the page';
  if (e.kind === 'fill') return `type into ${t}`;
  if (e.kind === 'press') return `press ${e.key} in ${t}`;
  if (e.kind === 'select') return `choose "${e.option}" in ${t}`;
  return `${e.kind} ${t}`;
}

@Controller('projects/:projectId/recordings')
export class RecordingsController implements OnModuleDestroy {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await Promise.all([...live.values()].map((r) => this.close(r)));
  }

  @Post()
  @RequireAction('flows.write')
  async start(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Body(new ZodPipe(StartRecordingBody)) body: StartRecordingBody): Promise<RecordingView> {
    const project = await findProject(this.db, ref, principal);
    const env = await this.db.selectFrom('environments').select(['config']).where('project_id', '=', project.id).where('name', '=', body.environment).executeTakeFirst();
    if (!env) throw new ApiError(404, 'environment_not_found', `Environment "${body.environment}" does not exist in project "${project.slug}".`);
    let web;
    try {
      web = parseWebConfig((env.config as { web?: unknown }).web);
    } catch (e) {
      throw new ApiError(400, 'invalid_environment', `Environment "${body.environment}" has invalid web settings: ${(e as Error).message}`);
    }
    if (!web.baseUrl) {
      throw new ApiError(400, 'record_needs_base_url', `Environment "${body.environment}" has no web.baseUrl. Recording starts on the environment's site: add its address as web.baseUrl.`);
    }
    // The browser runs inside the API's network, so it only starts on the environment's own site.
    const url = body.url ?? web.baseUrl;
    let start: URL;
    try {
      start = new URL(url, web.baseUrl);
    } catch {
      throw new ApiError(400, 'record_bad_url', `"${url}" is not an address. Use a path such as /login, or an address on ${web.baseUrl}.`);
    }
    if (start.origin !== new URL(web.baseUrl).origin) {
      throw new ApiError(400, 'record_other_site', `Recording starts on the environment's site, ${new URL(web.baseUrl).origin}. Use a path such as /login.`);
    }
    if (web.browser !== 'chromium' && !web.channel) {
      throw new ApiError(400, 'record_browser', `Recording in the studio uses Chromium; environment "${body.environment}" uses ${web.browser}. Record with cw record on your machine instead.`);
    }
    if (!(await chromiumInstalled())) {
      throw new ApiError(503, 'record_unavailable', 'Recording needs Chromium on the API server, and this server has none. Use the API image, or record with cw record on your machine.');
    }
    if (live.size + starting >= MAX_RECORDINGS) {
      throw new ApiError(429, 'record_busy', `${MAX_RECORDINGS} recordings are already open on this API. Finish one, or try again in a few minutes.`);
    }
    starting++;
    let session: RecordingSession;
    try {
      session = await RecordingSession.open({ url: start.href, web });
    } catch (e) {
      throw new ApiError(502, 'record_failed', `The recording browser could not open ${start.href}: ${(e as Error).message.split('\n')[0]}`);
    } finally {
      starting--;
    }
    const id = randomUUID();
    const r: Live = {
      id,
      projectId: project.id,
      actor: principal.actor,
      environment: body.environment,
      session,
      startedAt: new Date(),
      idle: setTimeout(() => void this.close(r), RECORDING_IDLE_MS),
      max: setTimeout(() => void this.close(r), RECORDING_MAX_MS),
      ended: new Set(),
    };
    r.idle.unref();
    r.max.unref();
    live.set(id, r);
    await writeAudit(this.db, principal, {
      action: 'flow.record',
      targetType: 'project',
      targetId: project.slug,
      details: { project: project.slug, recording: id, environment: body.environment, url: start.href },
    });
    return this.view(r);
  }

  @Get(':recordingId')
  async get(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Param('recordingId') id: string): Promise<RecordingView> {
    return this.view(await this.find(principal, ref, id));
  }

  @Get(':recordingId/events')
  async events(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Param('recordingId') id: string, @Res() res: Response): Promise<void> {
    const r = await this.find(principal, ref, id);
    res.status(200);
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    res.setHeader('cache-control', 'no-cache, no-transform');
    res.setHeader('connection', 'keep-alive');
    res.setHeader('x-accel-buffering', 'no');
    res.flushHeaders();
    const write = (event: string, data: unknown): void => {
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const frame = (f: RecordingFrame): void => write('frame', f);
    const latest = r.session.latestFrame();
    if (latest) frame(latest);
    const stopFrames = r.session.onFrame(frame);
    // Typing arrives a character at a time; the stream says once that a field is being typed into.
    let typingInto: string | undefined;
    const stopEvents = r.session.onEvent((e) => {
      const into = e.kind === 'fill' ? JSON.stringify(e.target) : undefined;
      if (into !== undefined && into === typingInto) return;
      typingInto = into;
      write('action', { line: recordedEventLine(e) });
    });
    const keepAlive = setInterval(() => {
      if (!res.writableEnded) res.write(': keep-alive\n\n');
    }, 15_000);
    const end = (): void => {
      stopFrames();
      stopEvents();
      clearInterval(keepAlive);
      r.ended.delete(onEnd);
      if (!res.writableEnded) res.end();
    };
    const onEnd = (): void => {
      write('end', {});
      end();
    };
    r.ended.add(onEnd);
    res.on('close', end);
  }

  @Post(':recordingId/input')
  @HttpCode(204)
  async input(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Param('recordingId') id: string, @Body(new ZodPipe(RecordingInputBody)) body: RecordingInputBody): Promise<void> {
    const r = await this.find(principal, ref, id);
    try {
      if (body.type === 'click') await r.session.click(body.x, body.y);
      else if (body.type === 'type') await r.session.type(body.text);
      else if (body.type === 'press') await r.session.press(body.key);
      else await r.session.scroll(body.dy);
    } catch (e) {
      throw new ApiError(409, 'record_input_failed', `The recording browser could not do that: ${(e as Error).message.split('\n')[0]}`);
    }
  }

  @Post(':recordingId/finish')
  @HttpCode(200)
  async finish(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Param('recordingId') id: string, @Body(new ZodPipe(FinishRecordingBody)) body: FinishRecordingBody): Promise<FinishedRecording> {
    const r = await this.find(principal, ref, id);
    const project = await findProject(this.db, ref, principal);
    const file = checkFlowPath(body.file);
    const recording = r.session.recording();
    if (recording.actions.length <= 1) {
      throw new ApiError(409, 'record_empty', 'Nothing has been recorded after opening the page yet. Click or type in the page first.');
    }
    let existing = body.base;
    if (existing === undefined) {
      const { folder, root } = await projectFlows(this.config, project);
      existing = await readFlowSource(folder, root, file).then(
        (s) => s.content,
        (e: unknown) => {
          if (e instanceof ApiError && e.status === 404) return undefined;
          throw e;
        },
      );
    }
    let made: { text: string; stepId: string };
    try {
      made = recordedFlowText({ ...(existing !== undefined ? { existing } : {}), file, ...(body.step ? { stepId: body.step } : {}), actions: recording.actions, today: new Date().toISOString().slice(0, 10) });
    } catch (e) {
      if (e instanceof RecordedFlowError) throw new ApiError(400, 'record_unwritable', e.message);
      throw e;
    }
    // The recording stays open until it is written into something, so a mistake in the file name loses nothing.
    await this.close(r);
    return {
      file,
      content: made.text,
      hash: existing !== undefined ? hashOf(existing) : null,
      created: existing === undefined,
      stepId: made.stepId,
      secrets: recording.secrets,
      actions: recording.actions.length,
    };
  }

  @Delete(':recordingId')
  @HttpCode(204)
  async discard(@CurrentPrincipal() principal: Principal, @Param('projectId') ref: string, @Param('recordingId') id: string): Promise<void> {
    await this.close(await this.find(principal, ref, id));
  }

  /** A recording of this project that the caller started; others' recordings are not found. */
  private async find(principal: Principal, ref: string, id: string): Promise<Live> {
    const project = await findProject(this.db, ref, principal);
    const r = live.get(id);
    if (!r || r.projectId !== project.id || r.actor !== principal.actor) {
      throw new ApiError(404, 'recording_not_found', 'That recording is not open on this API. It may have finished, been idle for 10 minutes, or been started by someone else; start a new one.');
    }
    r.idle.refresh();
    return r;
  }

  private async close(r: Live): Promise<void> {
    if (live.get(r.id) !== r) return;
    live.delete(r.id);
    clearTimeout(r.idle);
    clearTimeout(r.max);
    [...r.ended].forEach((f) => f());
    await r.session.close();
  }

  private view(r: Live): RecordingView {
    const recording = r.session.recording();
    const frame = r.session.latestFrame();
    return {
      id: r.id,
      environment: r.environment,
      url: r.session.url(),
      width: frame?.width ?? 0,
      height: frame?.height ?? 0,
      lines: actionsYaml(recording.actions).split('\n'),
      actions: recording.actions,
      secrets: recording.secrets,
      startedAt: r.startedAt.toISOString(),
    };
  }
}
