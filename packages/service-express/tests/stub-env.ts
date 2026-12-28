interface EnvChange {
  name: string;
  /** What the variable held before the change; `undefined` when it was unset. */
  previous: string | undefined;
}

const changes: EnvChange[] = [];

/** Writes `value` to the variable `name`, or removes the variable when `value` is `undefined`. */
function writeEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/**
 * Sets an environment variable for a test, or removes it when `value` is
 * `undefined`, and records what it held. The caller undoes it by calling
 * {@link restoreEnv} from its own `afterEach` or `afterAll`.
 */
export function stubEnv(name: string, value: string | undefined): void {
  changes.push({ name, previous: process.env[name] });
  writeEnv(name, value);
}

/**
 * Undoes every recorded {@link stubEnv} change, newest first, and empties the
 * record. A variable that was unset before is removed again.
 */
export function restoreEnv(): void {
  for (const { name, previous } of changes.splice(0).reverse()) writeEnv(name, previous);
}
