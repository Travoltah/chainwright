/** A wait in plain words: "250 ms", "1 second", "90 seconds". */
export function wait(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = Math.round(ms / 1000);
  return s === 1 ? '1 second' : `${s} seconds`;
}
