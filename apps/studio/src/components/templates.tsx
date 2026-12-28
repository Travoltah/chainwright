'use client';
/** The form of "New test from a template" (build plan 13.3): one field per parameter, and the file to save as. */
import { useActionState, useState } from 'react';
import type { FormState } from '../lib/forms';
import type { TemplateField } from '../lib/templates';
import { makeFromTemplate } from '../server/actions';
import { describedBy, Field, Problems, Submit } from './forms';

const initial: FormState = {};

export function TemplateForm({ project, template, title, fields, file }: { project: string; template: string; title: string; fields: TemplateField[]; file: string }) {
  const [state, action] = useActionState(makeFromTemplate, initial);
  const [values, setValues] = useState<Record<string, string>>(() => ({ ...Object.fromEntries(fields.map((f) => [f.name, f.start])), file }));
  const f = state.errors?.fields ?? {};
  const bind = (name: string) => ({ name, value: values[name] ?? '', onChange: (e: { target: { value: string } }) => setValues({ ...values, [name]: e.target.value }) });
  return (
    <form action={action} className="card" noValidate aria-label={`New test from ${title}`}>
      <Problems errors={state.errors} />
      <input type="hidden" name="project" value={project} />
      <input type="hidden" name="template" value={template} />
      {fields.map((field) => (
        <Field key={field.id} id={field.id} label={field.required ? `${field.label} (needed)` : field.label} hint={field.hint} error={f[field.name]}>
          {field.kind === 'choice' ? (
            <select id={field.id} {...bind(field.name)} aria-invalid={Boolean(f[field.name])} aria-describedby={describedBy(field.id, f[field.name], true)}>
              {field.choices.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          ) : (
            <input
              id={field.id}
              {...bind(field.name)}
              inputMode={field.kind === 'number' ? 'decimal' : undefined}
              placeholder={field.placeholder}
              autoComplete="off"
              required={field.required}
              aria-invalid={Boolean(f[field.name])}
              aria-describedby={describedBy(field.id, f[field.name], true)}
            />
          )}
        </Field>
      ))}
      <Field id="tp-file" label="Save as" hint="The test's file in the project folder; it must end in .flow.yaml." error={f['file']}>
        <input id="tp-file" {...bind('file')} className="mono" autoComplete="off" required aria-invalid={Boolean(f['file'])} aria-describedby={describedBy('tp-file', f['file'], true)} />
      </Field>
      <div className="actions">
        <Submit busy="Making the test…">Make the test</Submit>
      </div>
    </form>
  );
}
