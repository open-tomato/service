import type { InputProblem } from '../input.js';
import type { StepName, StepRecord } from '../records.js';

/** An amount and its noun, such as `1 gap` or `2 gaps`. */
export function count(amount: number, noun: string): string {
  return amount === 1
    ? `1 ${noun}`
    : `${amount} ${noun}s`;
}

/**
 * The record of a step that ran no command, since its input cannot be used.
 *
 * @param step - The step.
 * @param problems - What is wrong with the input.
 * @param undone - What did not happen, such as `nothing was checked`.
 */
export function refusedInput(step: StepName, problems: readonly InputProblem[], undone: string): StepRecord {
  const summary = `${count(problems.length, 'input value')} cannot be used, so ${undone}`;
  return { step, status: 'failed', summary, findings: problems, images: [] };
}
