/** Loading flow files with their datasets, shared by validate, list and run. The work is done by the engine. */
import { loadFlowFile as loadFromEngine, type LoadedFlow } from '@chainwright/engine';
import type { Io } from './shared.js';

export { channelsOf, listingOf, summariseErrors, type LoadedFlow } from '@chainwright/engine';

/** Reads and validates a flow file and its dataset; paths in messages are relative to the current folder. */
export function loadFlowFile(file: string, io: Io): Promise<LoadedFlow> {
  return loadFromEngine(file, io.cwd);
}
