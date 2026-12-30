/**
 * Recording in the studio (build plan 17.2b, ADR 0060): the API runs the browser; the studio shows its pictures and
 * sends what the person does. These helpers turn clicks on the picture and key presses into the API's input.
 */

/** Keys the API's recording browser accepts by name (RECORDING_KEYS in the engine). */
export const RECORDING_KEYS = ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'] as const;

export type RecordingInput = { type: 'click'; x: number; y: number } | { type: 'type'; text: string } | { type: 'press'; key: string } | { type: 'scroll'; dy: number };

/** A recording as the API describes it. */
export interface RecordingView {
  id: string;
  environment: string;
  url: string;
  width: number;
  height: number;
  lines: string[];
  secrets: string[];
  startedAt: string;
}

/**
 * Where a click on the picture lands in the page: the point in the shown picture (`shown` is its size on screen)
 * scaled to the page's CSS pixels, kept inside the page.
 */
export function pagePoint(at: { x: number; y: number }, shown: { width: number; height: number }, page: { width: number; height: number }): { x: number; y: number } {
  const sx = shown.width > 0 ? page.width / shown.width : 1;
  const sy = shown.height > 0 ? page.height / shown.height : 1;
  const clamp = (v: number, max: number) => Math.min(Math.max(0, v), Math.max(0, max - 1));
  return { x: Math.round(clamp(at.x * sx, page.width)), y: Math.round(clamp(at.y * sy, page.height)) };
}

/**
 * What a key press in the studio sends: a character to type, a named key to press, or nothing (shortcuts with Ctrl,
 * Cmd or Alt stay with the studio's own browser).
 */
export function keyInput(e: { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean }): { type: 'type'; text: string } | { type: 'press'; key: string } | undefined {
  if (e.ctrlKey || e.metaKey || e.altKey) return undefined;
  if (e.key.length === 1) return { type: 'type', text: e.key };
  if ((RECORDING_KEYS as readonly string[]).includes(e.key)) return { type: 'press', key: e.key };
  return undefined;
}

/**
 * Joins typed characters that follow each other into one input, so a word is one request; keys and clicks keep
 * their place.
 */
export function mergeTyping(queue: readonly RecordingInput[]): RecordingInput[] {
  const out: RecordingInput[] = [];
  for (const input of queue) {
    const last = out[out.length - 1];
    if (input.type === 'type' && last?.type === 'type') out[out.length - 1] = { type: 'type', text: last.text + input.text };
    else out.push(input);
  }
  return out;
}

/** The file a recording is saved to: a name with .flow.yaml added when it has no ending, or a plain-words problem. */
export function recordingFile(name: string): { file: string } | { problem: string } {
  let file = name.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!file) return { problem: 'Name the test file, for example sign-in.flow.yaml.' };
  if (!/\.flow\.ya?ml$/.test(file)) file = `${file.replace(/\.ya?ml$/, '')}.flow.yaml`;
  if (file.split('/').some((part) => part === '..' || part === '')) return { problem: 'The file name cannot go outside the project folder.' };
  if (!/^[A-Za-z0-9 _./-]+$/.test(file)) return { problem: 'Use letters, digits, spaces, "-", "_", "." and "/" in the file name.' };
  return { file };
}
