import type { RandomSource } from '../host-file.js';

/** What a step is given beside its input: the deploy it is part of, and what a test fixes. */
export interface StepContext {
  /** The deploy's ID, `<app>-<YYYYMMDD>-<HHMMSS>`. */
  readonly id: string;
  /** Who deploys, as a name for the deploy's log. */
  readonly actor: string;
  /** Waits for this many milliseconds. */
  readonly wait: (ms: number) => Promise<void>;
  /** Where the end of the instance names comes from. Defaults to `node:crypto`. */
  readonly random?: RandomSource | undefined;
}
