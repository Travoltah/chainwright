import { EngineError } from './errors.js';
import { getPath } from './path.js';
import type { StepOutput } from './adapters/types.js';

/**
 * Applies one extract rule to a step's output.
 *  - "regex:<pattern>"  first capture group (or whole match) from the output text
 *  - "path:<path>", "$.a.b" or "a.b[0]"  value at that path in the output data
 */
export function runExtract(spec: string, output: StepOutput): unknown {
  if (spec.startsWith('regex:')) {
    const pattern = spec.slice('regex:'.length);
    let re: RegExp;
    try {
      re = new RegExp(pattern);
    } catch (e) {
      throw new EngineError(`Invalid pattern ${pattern}: ${(e as Error).message}`);
    }
    const text = output.text ?? JSON.stringify(output.data);
    const m = re.exec(text);
    if (!m) throw new EngineError(`Pattern ${pattern} did not match the output`);
    return m[1] ?? m[0];
  }
  const path = spec.startsWith('path:') ? spec.slice('path:'.length) : spec;
  const found = getPath(output.data, path);
  if (!found.found) throw new EngineError(`Nothing found at "${path}" in the output`);
  return found.value;
}
