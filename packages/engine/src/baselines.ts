/**
 * Where visual checks keep their baselines (build plan 16.1, ADR 0056). `cw run` keeps them as PNG files next to the
 * flow: `<flow folder>/screenshots/<flow id>/<name>-<browser>.png`, reviewed in Git like the flow itself.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';

/** One baseline: the flow (its file and id), the screenshot's name, and the browser it was taken in. */
export interface BaselineKey {
  file: string;
  flowId: string;
  name: string;
  /** The browser (chromium, firefox, webkit, or an installed one such as msedge): each renders a little differently. */
  variant: string;
}

export interface Baselines {
  /** The baseline PNG, or undefined when there is none yet. */
  get(key: BaselineKey): Promise<Buffer | undefined>;
  /** Present when the run writes new baselines (`cw run --update-screenshots`); answers where it wrote it. */
  put?(key: BaselineKey, png: Buffer): Promise<string>;
  /** How to make a new baseline when there is none, as a sentence; default: with cw run --update-screenshots. */
  howToApprove?: string;
  /** How to replace a baseline that differs, as the end of a sentence ("if the change is intended, ..."). */
  howToUpdate?: string;
}

/** The baseline file for a key, under `root` (the folder flow files are relative to). */
export function baselinePath(root: string, key: BaselineKey): string {
  return resolve(root, dirname(key.file), 'screenshots', key.flowId, `${key.name}-${key.variant}.png`);
}

/** Baselines as files next to the flows; with `update`, checks that differ or have no baseline write one. */
export function fileBaselines(root: string, options: { update?: boolean } = {}): Baselines {
  const get = async (key: BaselineKey): Promise<Buffer | undefined> => {
    try {
      return await readFile(baselinePath(root, key));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw e;
    }
  };
  if (!options.update) return { get };
  return {
    get,
    put: async (key, png) => {
      const path = baselinePath(root, key);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, png);
      return relative(root, path).split('\\').join('/');
    },
  };
}
