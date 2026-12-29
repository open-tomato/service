/** The name of a deploy step. */
export type StepName = 'check' | 'build-base' | 'build' | 'publish' | 'switch';

/** One thing a step looked at, and what it found. */
export interface Finding {
  /** Short name of what was looked at, such as `registry-login`. */
  readonly name: string;
  /** `gap` stops a deploy; `warning` is reported and lets it go on. */
  readonly status: 'ok' | 'gap' | 'warning';
  /** What was found, in one sentence; a failed build adds the end of its output. Never holds a credential or a file's contents. */
  readonly detail: string;
  /** What the operator does to close a gap or clear a warning. */
  readonly fix?: string;
}

/** What one step did. */
export interface StepRecord {
  readonly step: StepName;
  /** `skipped` means the step's work was already done, so a deploy goes on. */
  readonly status: 'done' | 'skipped' | 'failed';
  /** The step's outcome in one line. */
  readonly summary: string;
  readonly findings: readonly Finding[];
  /** Full names of the images the step handled; empty when it handled none. */
  readonly images: readonly string[];
}

/** What one deploy did, step by step. */
export interface DeployRecord {
  /** The deploy's ID, from {@link deployId}; it opens with `unknown` when the app's ID cannot be used. */
  readonly id: string;
  /** The app's ID, or empty when it cannot be used. */
  readonly app: string;
  /** The tag, or empty when it cannot be used or a rollback found none. */
  readonly tag: string;
  readonly status: 'done' | 'failed';
  /** The step that stopped the deploy, or `null` when none failed. */
  readonly failedStep: StepName | null;
  /** The steps that ran, in order; a step after the failed one is absent. */
  readonly steps: readonly StepRecord[];
}

/**
 * Names a deploy after its app and the second it started, in UTC.
 *
 * @param app - The app's ID, used as given.
 * @param date - When the deploy started; milliseconds are dropped.
 * @returns `<app>-<YYYYMMDD>-<HHMMSS>`, such as `orders-20261116-143552`.
 * @throws {RangeError} If `date` is an invalid date.
 */
export function deployId(app: string, date: Date): string {
  const [day = '', time = ''] = date.toISOString().split('T');
  return `${app}-${day.replaceAll('-', '')}-${time.slice(0, 8).replaceAll(':', '')}`;
}
