import type { Command, CommandResult, Runner } from '../src/runner.js';

/** One entry of a script: which commands it answers, and with what. */
export interface ScriptedAnswer {
  /**
   * Read against the program and its arguments joined by spaces: a text matches
   * whole words from the start, a pattern matches anywhere.
   */
  readonly when: string | RegExp;
  /** The answer, or a function that works it out. What it leaves out reads as a clean success. */
  readonly answer?: Partial<CommandResult> | ((command: Command) => Partial<CommandResult>);
}

/** A runner that starts nothing, and what it was asked. */
export interface FakeRunner {
  readonly run: Runner;
  /** Every command, in order, unscripted ones included. */
  readonly calls: readonly Command[];
  /** The commands whose output was to go to the terminal. */
  readonly streamed: readonly Command[];
  /** The commands no entry matched. Expect it empty where the code under test may catch the rejection. */
  readonly unscripted: readonly Command[];
}

function matches(when: string | RegExp, line: string): boolean {
  return typeof when === 'string'
    ? `${line} `.startsWith(`${when} `)
    : line.search(when) !== -1;
}

/**
 * Makes a runner that answers from a script.
 *
 * @param script - Its entries; the first that matches answers, as often as asked.
 * @returns The runner and its records. A command no entry matches is rejected,
 * unlike anything the real runner does.
 */
export function createFakeRunner(script: readonly ScriptedAnswer[]): FakeRunner {
  const calls: Command[] = [];
  const streamed: Command[] = [];
  const unscripted: Command[] = [];

  const run: Runner = async (command, { stream = false } = {}) => {
    calls.push(command);
    if (stream) streamed.push(command);

    const line = [command.program, ...command.args].join(' ');
    const entry = script.find(({ when }) => matches(when, line));
    if (!entry) {
      unscripted.push(command);
      throw new Error(`unscripted command: ${line}`);
    }

    const { answer = {} } = entry;
    const given = typeof answer === 'function'
      ? answer(command)
      : answer;
    return { exitCode: 0, stdout: '', stderr: '', ...given };
  };

  return { run, calls, streamed, unscripted };
}
