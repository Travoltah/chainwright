'use client';
/**
 * The visual builder (build plan slice 4.6): a test as a diagram next to its YAML. Edits in either show in the other:
 * the YAML text is the single source of truth, the diagram is drawn from it, and changes made in the diagram are
 * written back into the text keeping its comments (ADR 0028).
 */
import '@xyflow/react/dist/style.css';
import {
  applyNodeChanges,
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  type Edge as FlowEdge,
  type Node,
  type NodeChange,
  type NodeProps,
} from '@xyflow/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addStep,
  edges as edgesOf,
  edit,
  LANE_TITLE,
  LANE_X,
  layout,
  moveTo,
  NODE_WIDTH,
  readDiagram,
  shiftStep,
  stepAtOffset,
  stepRanges,
  toPhase,
  type Diagram,
  type DiagramStep,
} from '../lib/builder';
import { CHANNELS, PHASES, type Phase } from '../lib/editor';
import { channelName } from '../lib/flows';
import { requestLinkText, saveHint, savedText, type GitProvider, type PullRequestRef } from '../lib/repository';
import { saveFlow } from '../server/actions';

interface Props {
  project: string;
  file: string;
  start: { content: string; hash: string };
  canWrite: boolean;
  /** Set when the project takes its tests from a Git host: saves become pull requests into this branch (ADR 0031). */
  linked?: { branch: string; provider?: GitProvider };
  /** The person's open pull request the test was loaded from. */
  pullRequest?: PullRequestRef | null;
}

type StepData = { step: DiagramStep; number: number };
type LaneData = { phase: Phase; empty: boolean };
type Message = { tone: 'notice' | 'problem'; text: string; lines?: string[]; link?: { href: string; text: string } } | null;

const LINE_HEIGHT = 20;

function StepNode({ data, selected }: NodeProps<Node<StepData>>) {
  const { step, number } = data;
  return (
    <div className={`bnode${selected ? ' on' : ''}${step.errors > 0 ? ' bad' : ''}`} style={{ width: NODE_WIDTH }}>
      <Handle type="target" position={Position.Top} isConnectable={false} />
      <div className="bnode-top">
        <span className="n">{number}</span>
        <span className={`ch ${step.channel}`}>{channelName(step.channel)}</span>
        {step.errors > 0 ? (
          <span className="pill bad">{step.errors === 1 ? '1 problem' : `${step.errors} problems`}</span>
        ) : step.written ? (
          <span className="pill good">Written</span>
        ) : (
          <span className="pill muted">Plain English only</span>
        )}
      </div>
      <p className="bnode-title">{step.title}</p>
      {step.summary.map((s) => (
        <p key={s} className="bnode-sum mono">
          {s}
        </p>
      ))}
      {step.checks > 0 || step.saves.length > 0 || step.runAlways ? (
        <p className="bnode-meta">
          {[step.checks > 0 ? `${step.checks} ${step.checks === 1 ? 'check' : 'checks'}` : '', step.saves.length > 0 ? `saves ${step.saves.join(', ')}` : '', step.runAlways ? 'runs even after a failure' : '']
            .filter(Boolean)
            .join(' · ')}
        </p>
      ) : null}
      <Handle type="source" position={Position.Bottom} isConnectable={false} />
    </div>
  );
}

function LaneNode({ data }: NodeProps<Node<LaneData>>) {
  return (
    <div className="blane" style={{ width: NODE_WIDTH }}>
      <b>{LANE_TITLE[data.phase]}</b>
      {data.empty ? <span className="hint">Drag a step here</span> : null}
    </div>
  );
}

const NODE_TYPES = { step: StepNode, lane: LaneNode };

/**
 * Where the diagram starts: all three columns from the top when they fit at a readable size; on a narrow screen,
 * the Steps column at full width (pan sideways for the other two).
 */
function startView(width: number): { x: number; y: number; zoom: number } {
  const pad = 12;
  const all = LANE_X.teardown + NODE_WIDTH;
  const zoom = Math.min(1, (width - 2 * pad) / all);
  if (zoom >= 0.7) return { x: pad, y: pad, zoom };
  const one = Math.min(1, (width - 2 * pad) / NODE_WIDTH);
  return { x: pad - LANE_X.steps * one, y: pad, zoom: one };
}

function nodesFor(diagram: Diagram, selected: string | null, movable: boolean): Node[] {
  const lanes: Node<LaneData>[] = PHASES.map((phase) => ({
    id: `lane:${phase}`,
    type: 'lane',
    position: { x: LANE_X[phase], y: 0 },
    data: { phase, empty: !diagram.steps.some((s) => s.phase === phase) },
    draggable: false,
    selectable: false,
    focusable: false,
  }));
  const at = new Map(layout(diagram.steps).map((p) => [p.node, p]));
  const steps: Node<StepData>[] = diagram.steps.map((step, i) => ({
    id: step.node,
    type: 'step',
    position: { x: at.get(step.node)?.x ?? 0, y: at.get(step.node)?.y ?? 0 },
    data: { step, number: i + 1 },
    selected: step.node === selected,
    draggable: movable,
    ariaLabel: `Step ${i + 1}, ${channelName(step.channel)}: ${step.title}`,
  }));
  return [...lanes, ...steps];
}

function edgesFor(diagram: Diagram): FlowEdge[] {
  return edgesOf(diagram.steps).map((e) => ({
    id: e.id,
    source: e.from,
    target: e.to,
    type: 'smoothstep',
    markerEnd: { type: MarkerType.ArrowClosed },
    className: e.always ? 'always' : '',
    focusable: false,
  }));
}

export function FlowBuilder({ project, file, start, canWrite, linked, pullRequest = null }: Props) {
  const [text, setText] = useState(start.content);
  const [pr, setPr] = useState<PullRequestRef | null>(pullRequest);
  const [saved, setSaved] = useState({ hash: start.hash, content: start.content });
  const [history, setHistory] = useState<string[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [message, setMessage] = useState<Message>(null);
  const [busy, setBusy] = useState(false);
  const [newSentence, setNewSentence] = useState('');
  const [newChannel, setNewChannel] = useState('api');
  const textarea = useRef<HTMLTextAreaElement>(null);
  const canvas = useRef<HTMLDivElement>(null);

  const diagram = useMemo(() => readDiagram(text), [text]);
  // While the YAML cannot be read, the diagram keeps its last good state and cannot be changed.
  const [good, setGood] = useState<Diagram>(diagram);
  useEffect(() => {
    if (diagram.draft) setGood(diagram);
  }, [diagram]);
  const frozen = !diagram.draft;
  const movable = canWrite && !frozen;
  const ranges = useMemo(() => (frozen ? [] : stepRanges(text, diagram.steps)), [text, diagram, frozen]);

  const [nodes, setNodes] = useState<Node[]>(() => nodesFor(good, null, movable));
  const resetNodes = useCallback(() => setNodes(nodesFor(good, selected, movable)), [good, selected, movable]);
  useEffect(resetNodes, [resetNodes]);
  const flowEdges = useMemo(() => edgesFor(good), [good]);

  const dirty = text !== saved.content;
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (dirty) e.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  /** A change made in the diagram, written into the YAML. */
  function change(fn: Parameters<typeof edit>[1], select?: string | null) {
    if (!movable) return;
    const next = edit(text, fn);
    if (next !== text) {
      setHistory((h) => [...h.slice(-49), text]);
      setText(next);
    } else {
      resetNodes();
    }
    if (select !== undefined) setSelected(select);
  }

  /** Scrolls the YAML to a step and selects its text, without taking the keyboard from where it is. */
  function showInText(node: string, focus = false) {
    const r = ranges.find((x) => x.node === node);
    const el = textarea.current;
    if (!r || !el) return;
    if (focus) el.focus();
    el.setSelectionRange(r.start, r.end);
    el.scrollTop = Math.max(0, (r.line - 2) * LINE_HEIGHT);
  }

  function goToLine(line: number) {
    const el = textarea.current;
    if (!el) return;
    const lines = text.split('\n');
    const start = lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
    el.focus();
    el.setSelectionRange(start, start + (lines[line - 1]?.length ?? 0));
    el.scrollTop = Math.max(0, (line - 3) * LINE_HEIGHT);
  }

  function select(node: string | null) {
    setSelected(node);
    if (node) showInText(node);
  }

  /** The cursor in the YAML selects the step it is in. */
  function followCursor() {
    const el = textarea.current;
    if (!el || frozen) return;
    const node = stepAtOffset(ranges, el.selectionStart);
    if (node && node !== selected) setSelected(node);
  }

  function onNodesChange(changes: NodeChange[]) {
    // Removing is handled by onNodesDelete (it changes the YAML); selection is ours.
    setNodes((ns) => applyNodeChanges(changes.filter((c) => c.type === 'position' || c.type === 'dimensions'), ns));
  }

  async function save() {
    setBusy(true);
    const answer = await saveFlow({ project, file, content: text, hash: saved.hash });
    setBusy(false);
    if (!answer.ok) {
      setMessage({
        tone: 'problem',
        text: answer.problem,
        ...(answer.issues ? { lines: answer.issues.map((i) => `${i.line ? `Line ${i.line}: ` : ''}${i.message}`) } : {}),
      });
      return;
    }
    setSaved({ hash: answer.hash, content: answer.content });
    setText(answer.content);
    setHistory([]);
    if (answer.pullRequest) setPr(answer.pullRequest);
    const waiting = readDiagram(answer.content).steps.filter((s) => !s.written).length;
    setMessage({
      tone: 'notice',
      ...(answer.pullRequest ? { link: { href: answer.pullRequest.url, text: requestLinkText(answer.pullRequest.number, linked?.provider) } } : {}),
      text: `${savedText(answer.file, answer.pullRequest, linked?.provider)}${waiting > 0 ? ` ${waiting === 1 ? 'One step is' : `${waiting} steps are`} still in plain English only; open the plain-English editor to have the Author write ${waiting === 1 ? 'it' : 'them'}.` : ''}`,
    });
  }

  function undo() {
    const prev = history[history.length - 1];
    if (prev === undefined) return;
    setHistory((h) => h.slice(0, -1));
    setText(prev);
  }

  function add() {
    const sentence = newSentence.trim();
    if (!sentence) return;
    const after = good.steps.find((s) => s.node === selected);
    let id = '';
    change((d) => {
      const r = addStep(d, after?.phase ?? 'steps', sentence, newChannel, after?.id);
      id = r.id;
      return r.draft;
    });
    setNewSentence('');
    if (id) setSelected(id);
  }

  const current = good.steps.find((s) => s.node === selected) ?? null;
  const currentNumber = current ? good.steps.indexOf(current) + 1 : 0;
  const errors = diagram.issues.filter((i) => i.level === 'error');
  const base = `/projects/${encodeURIComponent(project)}`;
  const fileHref = file.split('/').map(encodeURIComponent).join('/');

  return (
    <div className="stack wide">
      {message ? (
        <div className={message.tone} role={message.tone === 'problem' ? 'alert' : 'status'}>
          <b>{message.text}</b>
          {message.link ? (
            <>
              {' '}
              <a href={message.link.href} target="_blank" rel="noreferrer">
                {message.link.text}
              </a>
            </>
          ) : null}
          {message.lines && message.lines.length > 0 ? (
            <ul>
              {message.lines.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      <div className="builder">
        <section className="card bcanvas-card" aria-label="Diagram">
          <div className="cardhead">
            <h2>Diagram</h2>
            <span className="hint">{movable ? 'Drag a step to reorder it or move it to another section.' : frozen ? 'Fix the YAML to change the diagram again.' : 'Read only.'}</span>
          </div>
          {frozen ? (
            <p className="problem" role="alert">
              The YAML cannot be read, so the diagram shows the last version that could. {diagram.unreadable}
            </p>
          ) : null}
          <div className={`bcanvas${frozen ? ' frozen' : ''}`} ref={canvas}>
            <ReactFlow
              nodes={nodes}
              edges={flowEdges}
              nodeTypes={NODE_TYPES}
              onNodesChange={onNodesChange}
              onNodeClick={(_, n) => n.type === 'step' && select(n.id)}
              onPaneClick={() => setSelected(null)}
              onNodeDragStop={(_, n) => change((d, s) => moveTo(d, s, n.id, n.position.x, n.position.y), n.id)}
              onNodesDelete={(ns) => {
                const gone = new Set(ns.map((n) => n.id));
                change((d, s) => ({ ...d, steps: d.steps.filter((_, i) => !gone.has(s[i]?.node ?? '')) }), null);
              }}
              nodesConnectable={false}
              nodesDraggable={movable}
              elementsSelectable
              deleteKeyCode={movable ? ['Delete'] : null}
              colorMode="system"
              onInit={(rf) => rf.setViewport(startView(canvas.current?.clientWidth ?? 800))}
              // Scrolling pans down a long test; ctrl+scroll or the buttons zoom.
              panOnScroll
              minZoom={0.3}
              maxZoom={1.5}
              proOptions={{ hideAttribution: true }}
            >
              <Background gap={20} />
              <Controls showInteractive={false} />
            </ReactFlow>
          </div>

          {current ? (
            <StepPanel
              key={`${current.node}|${current.title}|${current.channel}|${current.phase}`}
              step={current}
              number={currentNumber}
              canChange={movable}
              issues={diagram.issues.filter((i) => i.step === good.steps.indexOf(current))}
              onChange={(patch, nextId) =>
                change((d, s) => {
                  const i = s.findIndex((x) => x.node === current.node);
                  return { ...d, steps: d.steps.map((st, j) => (j === i ? { ...st, ...patch } : st)) };
                }, nextId ?? current.node)
              }
              onShift={(by) => change((d, s) => shiftStep(d, s, current.node, by))}
              onPhase={(phase) => change((d, s) => toPhase(d, s, current.node, phase))}
              onRemove={() => change((d, s) => ({ ...d, steps: d.steps.filter((_, i) => s[i]?.node !== current.node) }), null)}
              onShowText={() => showInText(current.node, true)}
              onLine={goToLine}
            />
          ) : (
            <p className="hint">Select a step to change it. Its lines are highlighted in the YAML; putting the cursor in the YAML selects the step here.</p>
          )}

          {movable ? (
            <div className="baddrow">
              <label className="sr-only" htmlFor="b-new">
                New step, in plain English
              </label>
              <input
                id="b-new"
                value={newSentence}
                onChange={(e) => setNewSentence(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') add();
                }}
                placeholder={current ? `New step after step ${currentNumber}, in plain English` : 'New step at the end, in plain English'}
              />
              <label className="sr-only" htmlFor="b-new-ch">
                Channel of the new step
              </label>
              <select id="b-new-ch" value={newChannel} onChange={(e) => setNewChannel(e.target.value)}>
                {CHANNELS.map((c) => (
                  <option key={c} value={c}>
                    {channelName(c)}
                  </option>
                ))}
              </select>
              <button type="button" className="btn sm" disabled={!newSentence.trim()} onClick={add}>
                Add the step
              </button>
            </div>
          ) : null}
        </section>

        <section className="card byaml-card" aria-labelledby="h-yaml">
          <div className="cardhead">
            <h2 id="h-yaml">YAML</h2>
            <span className="hint">{errors.length === 0 ? 'A valid test.' : `${errors.length === 1 ? '1 problem' : `${errors.length} problems`} to fix before saving.`}</span>
          </div>
          <label className="sr-only" htmlFor="b-yaml">
            The test as YAML
          </label>
          <textarea
            id="b-yaml"
            ref={textarea}
            className="byaml mono"
            value={text}
            readOnly={!canWrite}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            wrap="off"
            onChange={(e) => setText(e.target.value)}
            onClick={followCursor}
            onKeyUp={followCursor}
          />
          {diagram.issues.length > 0 ? (
            <ul className="bissues">
              {diagram.issues.map((i, n) => (
                <li key={`${n}-${i.message}`} className={i.level}>
                  {i.line ? (
                    <button type="button" className="btn sm link" onClick={() => goToLine(i.line ?? 1)}>
                      Line {i.line}
                    </button>
                  ) : null}{' '}
                  {i.message}
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      </div>

      <section className="card editorbar" aria-label="Save">
        <div className="actions">
          {canWrite ? (
            <>
              <button type="button" className="btn primary" disabled={busy || !dirty} onClick={save}>
                {busy ? 'Saving…' : dirty ? 'Save changes' : 'Saved'}
              </button>
              <button type="button" className="btn" disabled={history.length === 0} onClick={undo}>
                Undo the last diagram change
              </button>
              <a className="btn link" href={`${base}/editor?file=${encodeURIComponent(file)}`}>
                Edit in plain English
              </a>
            </>
          ) : null}
          <a className="btn link" href={`${base}/tests/${fileHref}`}>
            View the test
          </a>
        </div>
        {canWrite ? (
          <p className="hint">
            {saveHint(file, linked, pr)}
            {pr ? (
              <>
                {' '}
                <a href={pr.url} target="_blank" rel="noreferrer">
                  Pull request #{pr.number}
                </a>
              </>
            ) : null}
          </p>
        ) : null}
      </section>
    </div>
  );
}

interface PanelProps {
  step: DiagramStep;
  number: number;
  canChange: boolean;
  issues: { level: string; message: string; line: number | null }[];
  onChange: (patch: { sentence?: string; channel?: string; id?: string }, nextNode?: string) => void;
  onShift: (by: -1 | 1) => void;
  onPhase: (phase: Phase) => void;
  onRemove: () => void;
  onShowText: () => void;
  onLine: (line: number) => void;
}

function StepPanel({ step, number, canChange, issues, onChange, onShift, onPhase, onRemove, onShowText, onLine }: PanelProps) {
  const [sentence, setSentence] = useState(step.title === step.id ? '' : step.title);
  const [id, setId] = useState(step.id);
  const sentenceChanged = sentence.trim() !== '' && sentence.trim() !== step.title;
  return (
    <div className="bpanel" aria-label={`Step ${number}`}>
      <div className="cardhead">
        <h3>Step {number}</h3>
        <button type="button" className="btn sm link" onClick={onShowText}>
          Show in the YAML
        </button>
      </div>
      <div className="field wide">
        <label htmlFor="bp-sentence">What it does, in plain English</label>
        <textarea id="bp-sentence" rows={2} value={sentence} readOnly={!canChange} onChange={(e) => setSentence(e.target.value)} />
        {sentenceChanged ? (
          <div className="row">
            <button type="button" className="btn sm" onClick={() => onChange({ sentence: sentence.trim() })}>
              Apply
            </button>
            <span className="hint">{step.written ? 'A new sentence removes the written part, so the Author writes the step again (a hand-written step labelled by name keeps it).' : ''}</span>
          </div>
        ) : null}
      </div>
      <div className="row">
        <div className="field">
          <label htmlFor="bp-channel">Channel</label>
          <select id="bp-channel" value={step.channel} disabled={!canChange} onChange={(e) => onChange({ channel: e.target.value })}>
            {CHANNELS.map((c) => (
              <option key={c} value={c}>
                {channelName(c)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="bp-id">Step name (id)</label>
          <input
            id="bp-id"
            className="mono"
            value={id}
            readOnly={!canChange}
            onChange={(e) => setId(e.target.value)}
            onBlur={() => id.trim() && id.trim() !== step.id && onChange({ id: id.trim() }, id.trim())}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && id.trim() && id.trim() !== step.id) onChange({ id: id.trim() }, id.trim());
            }}
          />
        </div>
        <div className="field">
          <label htmlFor="bp-phase">Section</label>
          <select id="bp-phase" value={step.phase} disabled={!canChange} onChange={(e) => onPhase(e.target.value as Phase)}>
            {PHASES.map((p) => (
              <option key={p} value={p}>
                {LANE_TITLE[p]}
              </option>
            ))}
          </select>
        </div>
      </div>
      {step.written && canChange ? <p className="hint">Changing the channel removes the written part too. Change the details themselves in the YAML.</p> : null}
      {issues.length > 0 ? (
        <ul className="bissues">
          {issues.map((i) => (
            <li key={i.message} className={i.level}>
              {i.line ? (
                <button type="button" className="btn sm link" onClick={() => onLine(i.line ?? 1)}>
                  Line {i.line}
                </button>
              ) : null}{' '}
              {i.message}
            </li>
          ))}
        </ul>
      ) : null}
      {canChange ? (
        <div className="actions">
          <button type="button" className="btn sm" onClick={() => onShift(-1)}>
            Move up
          </button>
          <button type="button" className="btn sm" onClick={() => onShift(1)}>
            Move down
          </button>
          <button type="button" className="btn sm danger" onClick={onRemove}>
            Remove the step
          </button>
        </div>
      ) : null}
    </div>
  );
}
