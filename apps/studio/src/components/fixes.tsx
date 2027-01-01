'use client';
/** Accepting and rejecting a proposed fix in the review queue (build plan 12.4c). */
import { useActionState } from 'react';
import { useFormStatus } from 'react-dom';
import type { FormState } from '../lib/forms';
import { acceptFix, rejectFix } from '../server/actions';

const initial: FormState = {};

function Submit({ children, busy, className }: { children: React.ReactNode; busy: string; className: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className={className} disabled={pending} aria-busy={pending}>
      {pending ? busy : children}
    </button>
  );
}

/** `request` is what the project's Git host calls a pull request, when the project takes its tests from one. */
export function FixActions({ project, proposal, accept, reject, request }: { project: string; proposal: string; accept: boolean; reject: boolean; request: string | null }) {
  const [accepted, acceptAction] = useActionState(acceptFix, initial);
  const [rejected, rejectAction] = useActionState(rejectFix, initial);
  const problems = [...(accepted.errors?.general ?? []), ...(rejected.errors?.general ?? [])];
  return (
    <div className="stack">
      <div className="actions">
        {accept ? (
          <form action={acceptAction}>
            <input type="hidden" name="project" value={project} />
            <input type="hidden" name="proposal" value={proposal} />
            <Submit className="btn primary" busy="Accepting…">
              {request ? `Accept as a ${request}` : 'Accept fix'}
            </Submit>
          </form>
        ) : null}
        {reject ? (
          <form action={rejectAction}>
            <input type="hidden" name="project" value={project} />
            <input type="hidden" name="proposal" value={proposal} />
            <Submit className="btn" busy="Rejecting…">
              Reject
            </Submit>
          </form>
        ) : null}
      </div>
      {problems.map((m) => (
        <p key={m} className="err" role="alert">
          {m}
        </p>
      ))}
    </div>
  );
}
