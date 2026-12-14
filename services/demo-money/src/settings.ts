/** Settings from environment variables, shared by Demo Money and Demo Jira. */
import { readFileSync } from 'node:fs';

/** A setting from `NAME`, or from the file named by `NAME_FILE` (a trailing line break is removed). */
export function setting(name: string): string | undefined {
  const file = process.env[`${name}_FILE`];
  if (file) {
    try {
      return readFileSync(file, 'utf8').replace(/\r?\n$/, '');
    } catch {
      console.error(`Could not read ${name}_FILE (${file}). Create the file, or set ${name} instead.`);
      process.exit(1);
    }
  }
  return process.env[name];
}

/** A setting that must be there; stops with what to set when it is not. `where` names the file that lists them. */
export function required(name: string, service: string, where: string): string {
  const v = setting(name);
  if (!v) {
    console.error(`Set ${name} (or ${name}_FILE) before starting ${service} (see ${where}).`);
    process.exit(1);
  }
  return v;
}
