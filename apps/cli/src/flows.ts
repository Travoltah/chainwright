/** Loading flow files with their datasets, shared by validate, list and run. The work is done by the engine. */
import { resolve } from 'node:path';
import { loadFlowFile as loadFromEngine, type LoadedFlow } from '@chainwright/engine';
import type { Io } from './shared.js';

/** The folder `data: { set: name }` reads `<name>.csv`, `.yaml`, `.yml` or `.json` from, unless --data-sets says otherwise. */
export const DEFAULT_DATA_SETS = 'data-sets';

export { channelsOf, listingOf, summariseErrors, type LoadedFlow } from '@chainwright/engine';

/**
 * Reads and validates a flow file and its dataset; paths in messages are relative to the current folder. Data sets
 * (`data: { set }`) come from `dataSets` (--data-sets), relative to the current folder.
 */
export function loadFlowFile(file: string, io: Io, dataSets = DEFAULT_DATA_SETS): Promise<LoadedFlow> {
  return loadFromEngine(file, io.cwd, { dataSets: resolve(io.cwd, dataSets), dataSetsLabel: dataSets });
}
