/**
 * Where secret values come from (build plan slice 1.9, ADR 0016 decision 7). Values are resolved in the process
 * that runs flows and are masked in everything the engine returns. Behaviour is documented in
 * docs/architecture/engine.md ("Secrets").
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Flow } from '@chainwright/flow-schema';
import { EngineError } from './errors.js';

/** Secret names: lowercase letters, digits and underscores, so a name is always a safe file name. */
export const SECRET_NAME = /^[a-z0-9_]+$/;

export interface SecretProvider {
  /** Values for the names this provider has. Names it does not have are left out; the step that needs one fails. */
  resolve(names: readonly string[]): Promise<Record<string, string>>;
  /** How to provide a secret that is missing, in plain words, for example "Set CW_SECRET_PIN." */
  missingHint(name: string): string;
}

/** The CLI's way: `CW_SECRET_PIN=1234` gives the secret `pin`. */
export class EnvSecretProvider implements SecretProvider {
  constructor(private readonly env: Record<string, string | undefined>) {}

  async resolve(names: readonly string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const name of names) {
      const value = this.env[`CW_SECRET_${name.toUpperCase()}`];
      if (value !== undefined && value !== '') out[name] = value;
    }
    return out;
  }

  missingHint(name: string): string {
    return `Set the CW_SECRET_${name.toUpperCase()} environment variable.`;
  }
}

/**
 * One file per secret in a folder, named after the secret (for example `login_pin`), as with Docker and
 * Kubernetes secrets. One trailing line break is ignored; an empty file counts as missing.
 */
export class FolderSecretProvider implements SecretProvider {
  constructor(readonly dir: string) {}

  async resolve(names: readonly string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const name of new Set(names)) {
      if (!SECRET_NAME.test(name)) continue;
      let text: string;
      try {
        text = await readFile(join(this.dir, name), 'utf8');
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'EISDIR') continue;
        throw new EngineError(`Cannot read the secret file for "${name}" in ${this.dir} (${code ?? 'unknown error'}). Check its permissions.`);
      }
      const value = text.replace(/\r?\n$/, '');
      if (value !== '') out[name] = value;
    }
    return out;
  }

  missingHint(name: string): string {
    return `Add a file named "${name}" holding the value to the secrets folder (${this.dir}).`;
  }
}

/** Every `${secrets.name}` a flow refers to, sorted. */
export function secretNamesIn(flow: Flow): string[] {
  const names = new Set<string>();
  for (const match of JSON.stringify(flow).matchAll(/\$\{\s*secrets\.([A-Za-z0-9_]+)/g)) {
    if (match[1]) names.add(match[1]);
  }
  return [...names].sort();
}
