'use client';
/**
 * Recording in the studio (build plan 17.2b, ADR 0060): the API's browser shown live, with clicks, typing, keys and
 * scrolling sent to it, the recorded actions listed, and finishing into a test file.
 */
import { useActionState, useCallback, useEffect, useRef, useState } from 'react';
import { useFormStatus } from 'react-dom';
import type { FormState } from '../lib/forms';
import { keyInput, mergeTyping, pagePoint, type RecordingInput } from '../lib/recorder';
import { discardRecording, finishRecording, readRecording, sendRecordingInput, startRecording } from '../server/actions';

const initial: FormState = {};

function Submit({ children, busy, className = 'btn primary' }: { children: React.ReactNode; busy: string; className?: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className={className} disabled={pending} aria-busy={pending}>
      {pending ? busy : children}
    </button>
  );
}

function Problems({ state }: { state: FormState }) {
  return (
    <>
      {(state.errors?.general ?? []).map((m) => (
        <p key={m} className="err" role="alert">
          {m}
        </p>
      ))}
    </>
  );
}

/** Where a recording starts: the environment whose site it records on, and the page. */
export function StartRecordingForm({ project, environments }: { project: string; environments: string[] }) {
  const [state, action] = useActionState(startRecording, initial);
  return (
    <form action={action} className="stack">
      <input type="hidden" name="project" value={project} />
      <label className="field">
        <span>Environment</span>
        <select id="record-env" name="environment" defaultValue={state.values?.['environment'] ?? environments[0] ?? ''} required>
          {environments.map((e) => (
            <option key={e} value={e}>
              {e}
            </option>
          ))}
        </select>
        <span className="hint">The browser opens on this environment&apos;s site (its web.baseUrl).</span>
      </label>
      <label className="field">
        <span>Start page</span>
        <input id="record-url" name="url" placeholder="/ (the site's start page)" defaultValue={state.values?.['url'] ?? ''} />
        <span className="hint">A path such as /login, or an address on the environment&apos;s site.</span>
      </label>
      <Problems state={state} />
      <div className="actions">
        <Submit busy="Opening the browser…">Start recording</Submit>
      </div>
    </form>
  );
}

/** The live recording: the page picture, what has been recorded, and finishing. */
export function LiveRecording({ project, recording, width, height, lines: firstLines, files }: { project: string; recording: string; width: number; height: number; lines: string[]; files: string[] }) {
  const [picture, setPicture] = useState<{ src: string; width: number; height: number } | undefined>();
  const [lines, setLines] = useState(firstLines);
  const [secrets, setSecrets] = useState<string[]>([]);
  const [live, setLive] = useState<'connecting' | 'live' | 'ended'>('connecting');
  const [problem, setProblem] = useState<string | undefined>();
  const [state, finish] = useActionState(finishRecording, initial);
  const queue = useRef<RecordingInput[]>([]);
  const sending = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const size = { width: picture?.width ?? width, height: picture?.height ?? height };

  const refresh = useCallback(async () => {
    const now = await readRecording(project, recording);
    if (now) {
      setLines(now.lines);
      setSecrets(now.secrets);
    }
  }, [project, recording]);

  // The stream says once that a field is being typed into, so the list is also read again shortly after input
  // reaches the browser; the page reports what it did a moment after the input.
  const later = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const refreshSoon = useCallback(() => {
    if (later.current) clearTimeout(later.current);
    later.current = setTimeout(() => void refresh(), 300);
  }, [refresh]);

  /** Sends what is waiting, in order, one batch at a time. */
  const flush = useCallback(async () => {
    if (sending.current || queue.current.length === 0) return;
    sending.current = true;
    const batch = mergeTyping(queue.current.splice(0));
    try {
      const answer = await sendRecordingInput(project, recording, batch);
      if (!answer.ok) {
        setProblem(answer.problem);
        if (answer.gone) setLive('ended');
      } else {
        setProblem(undefined);
        refreshSoon();
      }
    } finally {
      sending.current = false;
      if (queue.current.length > 0) void flush();
    }
  }, [project, recording, refreshSoon]);

  const send = useCallback(
    (input: RecordingInput, soon = false) => {
      queue.current.push(input);
      if (timer.current) clearTimeout(timer.current);
      // Typing waits a moment so a word goes as one request; anything else goes now.
      if (soon) timer.current = setTimeout(() => void flush(), 150);
      else void flush();
    },
    [flush],
  );

  useEffect(() => {
    const source = new EventSource(`/stream/recordings/${encodeURIComponent(project)}/${encodeURIComponent(recording)}`);
    source.addEventListener('frame', (e) => {
      const f = JSON.parse((e as MessageEvent<string>).data) as { image: string; width: number; height: number };
      setPicture({ src: `data:image/jpeg;base64,${f.image}`, width: f.width, height: f.height });
      setLive('live');
    });
    source.addEventListener('action', () => void refresh());
    source.addEventListener('end', () => {
      setLive('ended');
      source.close();
    });
    source.onerror = () => {
      if (source.readyState === EventSource.CLOSED) setLive('ended');
    };
    return () => source.close();
  }, [project, recording, refresh]);

  // The first action is the goto the recording started with.
  const recorded = Math.max(0, lines.filter((l) => l.startsWith('- ')).length - 1);
  return (
    <div className="recorder">
      <section className="card">
        <div className="cardhead">
          <div>
            <h2>The page</h2>
            <p className="hint">Click the picture to use the page, and type while it has focus. Enter, Tab, Escape and the arrow keys work too; scroll with the mouse wheel.</p>
          </div>
          <span className={`pill ${live === 'live' ? 'good' : live === 'ended' ? 'bad' : ''}`} data-testid="recording-status">
            {live === 'live' ? 'Recording' : live === 'ended' ? 'Closed' : 'Connecting…'}
          </span>
        </div>
        {live === 'ended' ? (
          <p className="problem" role="alert">
            This recording is closed (finished, discarded, or idle for 10 minutes). Start a new one to record again.
          </p>
        ) : null}
        <div
          className="screen"
          role="application"
          aria-label="The recording browser's page"
          tabIndex={0}
          data-testid="recording-screen"
          onKeyDown={(e) => {
            const input = keyInput(e);
            if (!input) return;
            e.preventDefault();
            send(input, input.type === 'type');
          }}
          onWheel={(e) => send({ type: 'scroll', dy: Math.max(-5000, Math.min(5000, Math.round(e.deltaY))) })}
        >
          {picture ? (
            // eslint-disable-next-line @next/next/no-img-element -- a live picture from the API
            <img
              src={picture.src}
              alt="The page in the recording browser"
              draggable={false}
              style={{ width: '100%', height: 'auto', display: 'block', cursor: 'pointer' }}
              onClick={(e) => {
                const box = e.currentTarget.getBoundingClientRect();
                e.currentTarget.parentElement?.focus();
                send({ type: 'click', ...pagePoint({ x: e.clientX - box.left, y: e.clientY - box.top }, { width: box.width, height: box.height }, size) });
              }}
            />
          ) : (
            <p className="hint">Waiting for the first picture of the page…</p>
          )}
        </div>
        {problem ? (
          <p className="err" role="alert">
            {problem}
          </p>
        ) : null}
      </section>

      <section className="card">
        <h2>Recorded {recorded === 1 ? '1 action' : `${recorded} actions`}</h2>
        <pre className="code" data-testid="recorded-lines">
          {lines.join('\n')}
        </pre>
        {secrets.length ? <p className="hint">Typed values that look like secrets are not kept; the step uses {secrets.map((s) => `\${secrets.${s}}`).join(', ')}.</p> : null}
        <form action={finish} className="stack">
          <input type="hidden" name="project" value={project} />
          <input type="hidden" name="recording" value={recording} />
          <label className="field">
            <span>Save in the test file</span>
            <input id="record-file" name="file" list="record-files" placeholder="sign-in.flow.yaml" defaultValue={state.values?.['file'] ?? ''} required />
            <datalist id="record-files">
              {files.map((f) => (
                <option key={f} value={f} />
              ))}
            </datalist>
            <span className="hint">A new file becomes a new test; an existing test gets the recording as its last step.</span>
            {state.errors?.fields['file'] ? <span className="err">{state.errors.fields['file']}</span> : null}
          </label>
          <label className="field">
            <span>Step id (optional)</span>
            <input id="record-step" name="step" placeholder="recorded" defaultValue={state.values?.['step'] ?? ''} />
          </label>
          <Problems state={state} />
          <div className="actions">
            <Submit busy="Saving…">Finish and save</Submit>
          </div>
        </form>
        <form action={discardRecording}>
          <input type="hidden" name="project" value={project} />
          <input type="hidden" name="recording" value={recording} />
          <Submit className="btn link" busy="Discarding…">
            Discard the recording
          </Submit>
        </form>
      </section>
    </div>
  );
}
