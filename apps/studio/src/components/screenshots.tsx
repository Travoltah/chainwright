'use client';
/** Approving and dismissing a screenshot review (build plan 16.1c). */
import { useActionState } from 'react';
import { useFormStatus } from 'react-dom';
import type { FormState } from '../lib/forms';
import { approveScreenshot, dismissScreenshot } from '../server/actions';

const initial: FormState = {};

function Submit({ children, busy, className }: { children: React.ReactNode; busy: string; className: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className={className} disabled={pending} aria-busy={pending}>
      {pending ? busy : children}
    </button>
  );
}

export function ScreenshotActions({ project, review, approve, dismiss }: { project: string; review: string; approve: boolean; dismiss: boolean }) {
  const [approved, approveAction] = useActionState(approveScreenshot, initial);
  const [dismissed, dismissAction] = useActionState(dismissScreenshot, initial);
  const problems = [...(approved.errors?.general ?? []), ...(dismissed.errors?.general ?? [])];
  return (
    <div className="stack">
      <div className="actions">
        {approve ? (
          <form action={approveAction}>
            <input type="hidden" name="project" value={project} />
            <input type="hidden" name="review" value={review} />
            <Submit className="btn primary" busy="Approving…">
              Approve as the baseline
            </Submit>
          </form>
        ) : null}
        {dismiss ? (
          <form action={dismissAction}>
            <input type="hidden" name="project" value={project} />
            <input type="hidden" name="review" value={review} />
            <Submit className="btn" busy="Dismissing…">
              Dismiss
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
