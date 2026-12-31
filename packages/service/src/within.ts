/** What {@link within} answers when the time is over first. */
export const TIMED_OUT: unique symbol = Symbol('timed out');

/**
 * Settles with `work` or, after `timeoutMs`, with {@link TIMED_OUT};
 * `work` keeps running either way.
 */
export async function within<T>(work: Promise<T>, timeoutMs: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
