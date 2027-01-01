'use client';
/**
 * The plain-English editor (build plan slice 4.5): write a test as sentences, have the AI Author write each step,
 * answer its questions, and save. No YAML needed (ADR 0027).
 */
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import {
  applyDraft,
  CHANNELS,
  checkDraft,
  EXPLORE_NOTE,
  fileFor,
  flowIdFor,
  newKey,
  readDraft,
  stepIdFor,
  withAnswer,
  type EditorDraft,
  type EditorStep,
  type Phase,
} from '../lib/editor';
import { channelName } from '../lib/flows';
import { aiSteps, requestLinkText, saveHint, savedText, type GitProvider, type PullRequestRef } from '../lib/repository';
import { authorStep, saveFlow, type AuthorStepResult } from '../server/actions';

const SECTION: Record<Phase, { title: string; hint: string; add: string }> = {
  setup: { title: 'Before the test', hint: 'Preparation, such as noting a balance first.', add: 'Add a step before the test' },
  steps: { title: 'Steps', hint: 'What the test does and checks, in order.', add: 'Add a step' },
  teardown: { title: 'Afterwards', hint: 'Clean-up that always runs, such as reversing a payment.', add: 'Add a clean-up step' },
};

const SKELETON = 'flow: New test\nid: new-test\nsteps: []\n';

interface Props {
  project: string;
  mode: 'new' | 'edit';
  /** The file being edited, or the folder a new test goes in. */
  file?: string;
  folder?: string;
  start?: { content: string; hash: string };
  environments: string[];
  canAuthor: boolean;
  idPrefix: string;
  /** Set when the project takes its tests from a Git host: saves become pull requests into this branch (ADR 0031). */
  linked?: { branch: string; provider?: GitProvider };
  /** The person's open pull request the test was loaded from. */
  pullRequest?: PullRequestRef | null;
}

type Message = { tone: 'notice' | 'problem'; text: string; lines?: string[]; link?: { href: string; text: string } } | null;

function blankStep(phase: Phase, taken: string[]): EditorStep {
  return { key: newKey(), phase, origId: null, id: stepIdFor('step', taken), channel: 'api', sentence: '', sentenceIsName: false, written: false };
}

/** Keeps the page's step keys when the draft is read again from new text (after the Author or a save). */
function rekey(next: EditorDraft, prev: EditorDraft): EditorDraft {
  const keyOf = new Map(prev.steps.map((s) => [s.id, s.key]));
  return { ...next, steps: next.steps.map((s) => ({ ...s, key: keyOf.get(s.id) ?? s.key })) };
}

export function FlowEditor({ project, mode, file: startFile, folder = '', start, environments, canAuthor, idPrefix, linked, pullRequest = null }: Props) {
  const router = useRouter();
  const [working, setWorking] = useState(start?.content ?? SKELETON);
  const [saved, setSaved] = useState<{ file: string; hash: string; content: string } | null>(start && startFile ? { file: startFile, ...start } : null);
  const [draft, setDraft] = useState<EditorDraft>(() =>
    start ? readDraft(start.content) : { name: '', id: '', description: '', tags: [], steps: [blankStep('steps', [])] },
  );
  const [file, setFile] = useState(startFile ?? '');
  const [edited, setEdited] = useState<{ id: boolean; file: boolean; stepIds: Set<string> }>({ id: mode === 'edit', file: mode === 'edit', stepIds: new Set() });
  const [results, setResults] = useState<Record<string, AuthorStepResult>>({});
  // Steps the Author wrote since the last save; a pull request with any is labelled for review (ADR 0031).
  const [aiWritten, setAiWritten] = useState<Record<string, AuthorStepResult>>({});
  const [pr, setPr] = useState<PullRequestRef | null>(pullRequest);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [environment, setEnvironment] = useState(environments[0] ?? '');
  // Run the earlier steps against the environment so web steps are written against real pages (ADR 0039).
  const [explore, setExplore] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<Message>(null);
  const [problems, setProblems] = useState<Record<string, string>>({});

  // A new test's id and file follow its name until someone changes them.
  const shown: EditorDraft = useMemo(() => (edited.id ? draft : { ...draft, id: draft.name ? flowIdFor(draft.name, idPrefix) : '' }), [draft, edited.id, idPrefix]);
  const shownFile = edited.file ? file : draft.name ? fileFor(folder, draft.name) : '';
  const preview = useMemo(() => {
    try {
      return applyDraft(working, shown).source;
    } catch {
      return working;
    }
  }, [shown, working]);
  const dirty = saved ? preview !== saved.content : true;

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (dirty && !busy) e.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, busy]);

  const taken = (except?: string) => draft.steps.filter((s) => s.key !== except).map((s) => s.id);
  const update = (key: string, change: Partial<EditorStep>) =>
    setDraft((d) => ({
      ...d,
      steps: d.steps.map((s) => {
        if (s.key !== key) return s;
        const next = { ...s, ...change };
        // A new step's id follows its sentence until someone edits the id.
        if (change.sentence !== undefined && s.origId === null && !edited.stepIds.has(s.key)) next.id = stepIdFor(change.sentence || 'step', taken(s.key));
        return next;
      }),
    }));
  const move = (key: string, by: -1 | 1) =>
    setDraft((d) => {
      const steps = [...d.steps];
      const i = steps.findIndex((s) => s.key === key);
      const step = steps[i];
      let j = i + by;
      while (step && steps[j] && steps[j]?.phase !== step.phase) j += by;
      if (!step || !steps[j]) return d;
      steps[i] = steps[j] as EditorStep;
      steps[j] = step;
      return { ...d, steps };
    });

  function check(): boolean {
    const found = checkDraft(shown);
    if (mode === 'new' && !saved && !/^[^\s].*\.flow\.ya?ml$/.test(shownFile)) found['file'] = 'Give the file a name ending in .flow.yaml, for example payments/cash-out.flow.yaml.';
    setProblems(found);
    if (Object.keys(found).length > 0) {
      setMessage({ tone: 'problem', text: Object.keys(found).length === 1 ? 'There is a problem to fix.' : `There are ${Object.keys(found).length} problems to fix.`, lines: Object.values(found) });
      return false;
    }
    return true;
  }

  /** Has the Author write the given steps (default: every step still in plain English only), one at a time. */
  async function askAuthor(only?: string[], from?: EditorDraft) {
    const d = from ?? shown;
    if (!check()) return;
    let applied;
    try {
      applied = applyDraft(working, d);
    } catch (e) {
      setMessage({ tone: 'problem', text: (e as Error).message });
      return;
    }
    const ids = (only ?? applied.toWrite).filter((id) => d.steps.some((s) => s.id === id && s.sentence.trim()));
    if (ids.length === 0) {
      setMessage({ tone: 'notice', text: 'Every step is written already. Change a sentence to have the Author write that step again.' });
      return;
    }
    setMessage(null);
    let content = applied.source;
    const target = saved?.file ?? shownFile;
    let model = '';
    for (const [i, id] of ids.entries()) {
      const step = d.steps.find((s) => s.id === id);
      const exploring = explore && environment ? ' (running the earlier steps to find its page)' : '';
      setBusy(`The Author is writing step ${i + 1} of ${ids.length}${exploring}: ${step?.sentence ?? id}`);
      const answer = await authorStep({ project, file: target, content, stepId: id, ...(environment ? { environment, explore } : {}) });
      if (!answer.ok) {
        setMessage({ tone: 'problem', text: answer.problem });
        break;
      }
      content = answer.source;
      const result = answer.results[0];
      // The model that answered (through the gateway, the gateway's own label is less useful).
      model = result?.model ?? answer.model;
      if (result) {
        setResults((r) => ({ ...r, [id]: result }));
        setAiWritten((r) => ({ ...r, [id]: result }));
      }
    }
    setBusy(null);
    setWorking(content);
    setDraft((prev) => rekey(readDraft(content), prev));
    setEdited((e) => ({ ...e, id: true }));
    if (model) setMessage((m) => m ?? { tone: 'notice', text: `The Author (${model}) has gone through the steps. Check them, answer any questions, then save.` });
  }

  async function answerQuestion(step: EditorStep) {
    const answer = answers[step.key]?.trim();
    if (!answer) return;
    const next = { ...shown, steps: shown.steps.map((s) => (s.key === step.key ? { ...s, sentence: withAnswer(s.sentence, answer) } : s)) };
    setDraft(next);
    setAnswers((a) => ({ ...a, [step.key]: '' }));
    await askAuthor([step.id], next);
  }

  async function save() {
    if (!check()) return;
    const content = preview;
    const target = saved?.file ?? shownFile;
    setBusy('Saving…');
    const ai = linked ? aiSteps(aiWritten, readDraft(content).steps.filter((s) => s.written).map((s) => s.id)) : undefined;
    const answer = await saveFlow({ project, file: target, content, hash: saved?.hash ?? null, ...(ai ? { ai } : {}) });
    setBusy(null);
    if (!answer.ok) {
      setMessage({
        tone: 'problem',
        text: answer.problem,
        ...(answer.issues ? { lines: answer.issues.map((i) => `${i.line ? `Line ${i.line}: ` : ''}${i.message}`) } : {}),
      });
      return;
    }
    setSaved({ file: answer.file, hash: answer.hash, content: answer.content });
    setWorking(answer.content);
    setDraft((prev) => rekey(readDraft(answer.content), prev));
    setEdited({ id: true, file: true, stepIds: new Set() });
    setFile(answer.file);
    setAiWritten({});
    if (answer.pullRequest) setPr(answer.pullRequest);
    const waiting = readDraft(answer.content).steps.filter((s) => !s.written).length;
    setMessage({
      tone: 'notice',
      text: `${savedText(answer.file, answer.pullRequest, linked?.provider)}${waiting > 0 ? ` ${waiting === 1 ? 'One step is' : `${waiting} steps are`} still in plain English only; ask the Author to write ${waiting === 1 ? 'it' : 'them'} before running the test.` : ''}`,
      ...(answer.pullRequest ? { link: { href: answer.pullRequest.url, text: requestLinkText(answer.pullRequest.number, linked?.provider) } } : {}),
    });
    if (mode === 'new') router.replace(`/projects/${encodeURIComponent(project)}/editor?file=${encodeURIComponent(answer.file)}`);
  }

  const viewHref = saved ? `/projects/${encodeURIComponent(project)}/tests/${saved.file.split('/').map(encodeURIComponent).join('/')}` : null;
  let number = 0;

  return (
    <div className="stack wide editor">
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

      <section className="card" aria-label="About this test">
        <div className="field wide">
          <label htmlFor="flow-name">Test name</label>
          <input id="flow-name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="Agent cash-out, end to end" aria-invalid={Boolean(problems['name'])} />
          {problems['name'] ? <span className="err">{problems['name']}</span> : null}
        </div>
        <div className="field wide">
          <label htmlFor="flow-desc">What it checks</label>
          <input id="flow-desc" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} placeholder="A customer withdraws cash at an agent; the balance, SMS and portal agree." />
        </div>
        <div className="row">
          <div className="field">
            <label htmlFor="flow-tags">Tags</label>
            <input
              id="flow-tags"
              value={draft.tags.join(', ')}
              onChange={(e) => setDraft({ ...draft, tags: e.target.value.split(',').map((t) => t.trim()).filter(Boolean) })}
              placeholder="payments, smoke"
            />
          </div>
          <details className="adv">
            <summary className="hint">Id and file</summary>
            <div className="row">
              <div className="field">
                <label htmlFor="flow-id">Test id</label>
                <input
                  id="flow-id"
                  className="mono"
                  value={shown.id}
                  onChange={(e) => {
                    setEdited((x) => ({ ...x, id: true }));
                    setDraft({ ...draft, id: e.target.value });
                  }}
                  aria-invalid={Boolean(problems['id'])}
                />
                {problems['id'] ? <span className="err">{problems['id']}</span> : null}
              </div>
              <div className="field">
                <label htmlFor="flow-file">File</label>
                <input
                  id="flow-file"
                  className="mono"
                  value={saved?.file ?? shownFile}
                  readOnly={Boolean(saved)}
                  onChange={(e) => {
                    setEdited((x) => ({ ...x, file: true }));
                    setFile(e.target.value);
                  }}
                  aria-invalid={Boolean(problems['file'])}
                />
                {problems['file'] ? <span className="err">{problems['file']}</span> : <span className="hint">{saved ? 'Saved files keep their name.' : 'Inside the project’s tests folder.'}</span>}
              </div>
            </div>
          </details>
        </div>
      </section>

      {(['setup', 'steps', 'teardown'] as const).map((phase) => {
        const steps = draft.steps.filter((s) => s.phase === phase);
        if (phase !== 'steps' && steps.length === 0) {
          return (
            <p key={phase}>
              <button type="button" className="btn sm link" onClick={() => setDraft({ ...draft, steps: phase === 'setup' ? [blankStep('setup', taken()), ...draft.steps] : [...draft.steps, blankStep('teardown', taken())] })}>
                + {SECTION[phase].add}
              </button>
            </p>
          );
        }
        return (
          <section className="card" key={phase} aria-labelledby={`h-${phase}`}>
            <div className="cardhead">
              <h2 id={`h-${phase}`}>{SECTION[phase].title}</h2>
              <span className="hint">{SECTION[phase].hint}</span>
            </div>
            {problems['steps'] && phase === 'steps' ? <p className="err">{problems['steps']}</p> : null}
            <ol className="sentences">
              {steps.map((step) => {
                number += 1;
                const result = results[step.id];
                const problem = problems[step.key];
                return (
                  <li key={step.key} className={`sent${result?.status === 'needs_info' ? ' asks' : ''}`}>
                    <div className="sentrow">
                      <span className="n" aria-hidden="true">
                        {number}
                      </span>
                      <label className="sr-only" htmlFor={`ch-${step.key}`}>
                        Channel of step {number}
                      </label>
                      <select id={`ch-${step.key}`} value={step.channel} onChange={(e) => update(step.key, { channel: e.target.value })}>
                        {CHANNELS.map((c) => (
                          <option key={c} value={c}>
                            {channelName(c)}
                          </option>
                        ))}
                      </select>
                      <label className="sr-only" htmlFor={`s-${step.key}`}>
                        Step {number}, in plain English
                      </label>
                      <textarea
                        id={`s-${step.key}`}
                        className="sentence"
                        rows={2}
                        value={step.sentence}
                        onChange={(e) => update(step.key, { sentence: e.target.value })}
                        placeholder="Dial *123#, choose Withdraw cash, enter agent 40211, amount 500 and the customer PIN"
                        aria-invalid={Boolean(problem)}
                      />
                      <div className="sentactions">
                        <button type="button" className="btn sm link" onClick={() => move(step.key, -1)} aria-label={`Move step ${number} up`}>
                          ↑
                        </button>
                        <button type="button" className="btn sm link" onClick={() => move(step.key, 1)} aria-label={`Move step ${number} down`}>
                          ↓
                        </button>
                        <button type="button" className="btn sm link danger" onClick={() => setDraft({ ...draft, steps: draft.steps.filter((s) => s.key !== step.key) })} aria-label={`Remove step ${number}`}>
                          Remove
                        </button>
                      </div>
                    </div>
                    <div className="sentmeta">
                      {problem ? <span className="err">{problem}</span> : null}
                      {result?.status === 'compiled' || (!result && step.written) ? (
                        <span className="pill good">Written{result?.confidence !== undefined ? `, ${Math.round(result.confidence * 100)}% sure` : ''}</span>
                      ) : result?.status === 'failed' ? (
                        <span className="pill bad">The Author could not write it</span>
                      ) : result?.status === 'needs_info' ? (
                        <span className="pill warn">The Author has a question</span>
                      ) : (
                        <span className="pill muted">Plain English only</span>
                      )}
                      <span className="hint mono">{step.id}</span>
                      <details className="adv inline">
                        <summary className="hint">Rename</summary>
                        <input
                          aria-label={`Id of step ${number}`}
                          className="mono"
                          value={step.id}
                          onChange={(e) => {
                            setEdited((x) => ({ ...x, stepIds: new Set([...x.stepIds, step.key]) }));
                            update(step.key, { id: e.target.value });
                          }}
                        />
                      </details>
                    </div>
                    {result?.grounding ? <p className="hint grounding">Page used: {result.grounding}</p> : null}
                    {result?.notes ? <p className="hint">{result.notes}</p> : null}
                    {result?.status === 'needs_info' ? (
                      <div className="question">
                        {result.questions.map((q) => (
                          <p key={q}>
                            <b>{q}</b>
                          </p>
                        ))}
                        <div className="row">
                          <label className="sr-only" htmlFor={`a-${step.key}`}>
                            Your answer
                          </label>
                          <input id={`a-${step.key}`} value={answers[step.key] ?? ''} onChange={(e) => setAnswers({ ...answers, [step.key]: e.target.value })} placeholder="Your answer" />
                          <button type="button" className="btn sm" disabled={!canAuthor || Boolean(busy) || !(answers[step.key] ?? '').trim()} onClick={() => answerQuestion(step)}>
                            Add to the sentence and ask again
                          </button>
                        </div>
                      </div>
                    ) : null}
                    {result?.status === 'failed' && result.errors.length > 0 ? (
                      <div className="problem">
                        <ul>
                          {result.errors.map((e) => (
                            <li key={e}>{e}</li>
                          ))}
                        </ul>
                        <p className="hint">Make the sentence more specific and ask again.</p>
                      </div>
                    ) : null}
                    {result?.yaml ? (
                      <details className="adv">
                        <summary className="hint">What the Author wrote</summary>
                        <pre className="code">{result.yaml}</pre>
                        {result.warnings.length > 0 ? <p className="hint">{result.warnings.join(' ')}</p> : null}
                      </details>
                    ) : null}
                  </li>
                );
              })}
            </ol>
            <div>
              <button type="button" className="btn sm" onClick={() => setDraft({ ...draft, steps: [...draft.steps, blankStep(phase, taken())] })}>
                {SECTION[phase].add}
              </button>
            </div>
          </section>
        );
      })}

      <section className="card editorbar" aria-label="Write and save">
        {busy ? (
          <p className="busy" role="status">
            <span className="spin" aria-hidden="true" /> {busy}
          </p>
        ) : null}
        <div className="actions">
          {canAuthor ? (
            <>
              {environments.length > 0 ? (
                <label className="check">
                  Use names from
                  <select value={environment} onChange={(e) => setEnvironment(e.target.value)} aria-label="Environment whose setting names the Author may use">
                    {environments.map((e) => (
                      <option key={e} value={e}>
                        {e}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              {environments.length > 0 ? (
                <label className="check" title={EXPLORE_NOTE}>
                  <input type="checkbox" checked={explore} onChange={(e) => setExplore(e.target.checked)} /> Explore the real pages
                </label>
              ) : null}
              <button type="button" className="btn" disabled={Boolean(busy)} onClick={() => askAuthor()}>
                Ask the Author to write the steps
              </button>
            </>
          ) : null}
          <button type="button" className="btn primary" disabled={Boolean(busy) || (!dirty && Boolean(saved))} onClick={save}>
            {saved ? (dirty ? 'Save changes' : 'Saved') : 'Save test'}
          </button>
          {viewHref && saved ? (
            <>
              <a className="btn link" href={viewHref}>
                View the test
              </a>
              <a className="btn link" href={`/projects/${encodeURIComponent(project)}/builder?file=${encodeURIComponent(saved.file)}`}>
                Open in the visual builder
              </a>
            </>
          ) : null}
        </div>
        <p className="hint">
          The Author writes each step through the AI gateway; check what it wrote before saving.
          {explore && environment ? ` Exploring "${environment}": ${EXPLORE_NOTE}` : ''} {saveHint(saved?.file, linked, pr)}
          {pr ? (
            <>
              {' '}
              <a href={pr.url} target="_blank" rel="noreferrer">
                Pull request #{pr.number}
              </a>
            </>
          ) : null}
        </p>
        <details className="adv">
          <summary className="hint">See the file that will be saved</summary>
          <pre className="code">{preview}</pre>
        </details>
      </section>
    </div>
  );
}
