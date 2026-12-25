/**
 * The run request body. Choosing the flows (paths, tags, rows) lives in @chainwright/runs, shared with the
 * orchestrator, which prepares runs started by schedules the same way.
 */
import { HEAL_MODES, MAX_PARALLEL_FLOWS, type HealMode } from '@chainwright/engine';
import { z } from 'zod';

export { prepareRun, type PreparedRun, type RunSelection } from '@chainwright/runs';

export const RelativePath = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine((p) => !/^([\/]|[A-Za-z]:)/.test(p) && !p.split(/[\/]/).includes('..'), 'paths are relative to the project\'s flows folder, without ".." segments');

/** Body of `POST /v1/projects/:projectId/runs`. */
export const StartRunBody = z.strictObject({
  /** Files or folders inside the project's flows folder. Default: the whole folder. */
  paths: z.array(RelativePath).min(1).max(100).optional(),
  /** Each entry is one group of tags, for example "smoke,payments"; a flow must match every group. */
  tags: z.array(z.string()).max(20).optional(),
  excludeTags: z.array(z.string()).max(20).optional(),
  /** Environment name. Without one, flows run with no env, data defaults, databases or web settings. */
  environment: z.string().min(1).optional(),
  /** Run only this dataset row (1-based). Needs a selection of exactly one flow with a dataset. */
  row: z.number().int().min(1).optional(),
  failFast: z.boolean().optional(),
  /** How many flows may run at the same time (1 to 16; ADR 0036). Default 1: one after another. */
  parallelFlows: z.number().int().min(1).max(MAX_PARALLEL_FLOWS).optional(),
  /** Answer when the run has finished instead of straight away. */
  wait: z.boolean().optional(),
  /** The seed for generated values (ADR 0047), for example from an earlier run's result. Default: a new one. */
  seed: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'seed is 1 to 64 letters, digits, "-" and "_", such as the seed in an earlier run\'s result').optional(),
  /**
   * What a web action does when its element is missing (ADR 0048): off, suggest (name the likely element; the step
   * still errors) or use (try it; the step passes, healed). Wins over each environment's web.heal.
   */
  heal: z.enum(HEAL_MODES as [HealMode, ...HealMode[]]).optional(),
});
export type StartRunBody = z.infer<typeof StartRunBody>;
