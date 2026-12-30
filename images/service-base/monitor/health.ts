import { connect } from 'node:net';

/** What the monitor says of its service. */
export type State = 'starting' | 'up' | 'unhealthy' | 'stopping';

/** What one check got back: an HTTP status, or the reason there was none. */
export interface CheckAnswer {
  /** The status the service answered with, or `null` when no answer came. */
  readonly status: number | null;
  /** Why no answer came, such as `ECONNREFUSED`, or `null` when one did. */
  readonly error: string | null;
}

/** A recorded check. */
export interface CheckResult extends CheckAnswer {
  /** Whether the service answered `200`. */
  readonly passed: boolean;
  /** When the answer, or the lack of one, was recorded. */
  readonly time: Date;
}

/** Where the checks go and how they are timed. */
export interface CheckOptions {
  /** The port the service answers its health on. */
  readonly port: number;
  /** Milliseconds from the start of a check to the next while `starting`, 1000 by default. */
  readonly startingIntervalMs?: number;
  /** The same in every later state, 15000 by default. */
  readonly intervalMs?: number;
  /** Milliseconds a check waits for the service's status, 5000 by default. */
  readonly timeoutMs?: number;
}

/** One request for a status. */
export interface AskOptions {
  /** The port on `localhost`. */
  readonly port: number;
  readonly path: string;
  /** Milliseconds to wait for the status. */
  readonly timeoutMs: number;
  /** Drops the request when aborted. */
  readonly signal?: AbortSignal;
}

const READY_PATH = '/health/ready';
const READY_STATUS = 200;

/** The start of an HTTP status line, up to its code. */
const STATUS_LINE = /^HTTP\/1\.[01] (\d{3})/;
const STATUS_LINE_LENGTH = 'HTTP/1.1 200'.length;

/**
 * Holds the state of the service and what its checks gave.
 *
 * It is made at the monitor's start, which `startedAt` and `readySeconds` count
 * from. `stopping` is final: nothing is recorded after it.
 */
export class Health {
  /** When the monitor started. */
  readonly startedAt: Date = new Date();
  readonly #startMark = performance.now();
  #state: State = 'starting';
  #lastResult: CheckResult | null = null;
  #passedChecks = 0;
  #failedChecks = 0;
  #readySeconds: number | null = null;

  get state(): State {
    return this.#state;
  }

  /** The last recorded check, or `null` before the first. */
  get lastResult(): CheckResult | null {
    return this.#lastResult;
  }

  get passedChecks(): number {
    return this.#passedChecks;
  }

  get failedChecks(): number {
    return this.#failedChecks;
  }

  /** The seconds from the monitor's start to the first ready answer, or `null` until it comes. */
  get readySeconds(): number | null {
    return this.#readySeconds;
  }

  /**
   * Counts one check and moves the state by it. Once `stopping`, does nothing.
   *
   * @param answer - What the check got back.
   */
  record(answer: CheckAnswer): void {
    if (this.#state === 'stopping') return;
    const passed = answer.status === READY_STATUS;
    this.#lastResult = { passed, status: answer.status, error: answer.error, time: new Date() };
    if (passed) {
      this.#passedChecks += 1;
      this.#readySeconds ??= (performance.now() - this.#startMark) / 1000;
      this.#state = 'up';
      return;
    }
    this.#failedChecks += 1;
    if (this.#state === 'up') this.#state = 'unhealthy';
  }

  /** Turns the state to `stopping`, for good. */
  stop(): void {
    this.#state = 'stopping';
  }
}

/**
 * Sends one `GET` to `localhost`, through no proxy, and reads the status.
 *
 * @param request - Where to ask, and how long to wait.
 * @returns The answer, once its status is read. It never rejects.
 */
export function ask({ port, path, timeoutMs, signal }: AskOptions): Promise<CheckAnswer> {
  return new Promise((resolve) => {
    const socket = connect({ host: 'localhost', port });
    let head = '';
    const fail = (error: string): void => resolve({ status: null, error });
    const drop = (): void => {
      socket.destroy();
    };
    const timer = setTimeout(() => {
      fail(`no answer within ${timeoutMs} ms`);
      drop();
    }, timeoutMs);
    signal?.addEventListener('abort', drop, { once: true });

    socket.setEncoding('latin1');
    socket.on('connect', () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: close\r\n\r\n`);
    });
    socket.on('data', (text: string) => {
      // The rest of the answer is still read, so that the service can finish it.
      if (head.length >= STATUS_LINE_LENGTH) return;
      head += text;
      if (head.length < STATUS_LINE_LENGTH) return;
      const status = STATUS_LINE.exec(head)?.[1];
      if (status === undefined) fail('no HTTP answer');
      else resolve({ status: Number(status), error: null });
    });
    socket.on('error', (error: NodeJS.ErrnoException) => fail(error.code ?? error.message));
    socket.on('close', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', drop);
      fail('no HTTP answer');
    });
  });
}

/** Waits `ms`, or until `signal` is aborted. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const end = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    signal.addEventListener('abort', end, { once: true });
  });
}

/**
 * Checks the service again and again, one check at a time, the first at once.
 *
 * @param health - Where each result is recorded. No check starts once it is `stopping`.
 * @param options - The service's port, and the timing.
 * @returns A function that ends the checks, an open one included, and leaves
 *   no timer or socket behind. It does not change the state.
 */
export function startChecks(health: Health, options: CheckOptions): () => void {
  const { port, startingIntervalMs = 1000, intervalMs = 15_000, timeoutMs = 5000 } = options;
  const ended = new AbortController();
  const { signal } = ended;

  const run = async (): Promise<void> => {
    while (!signal.aborted && health.state !== 'stopping') {
      const begun = performance.now();
      const answer = await ask({ port, path: READY_PATH, timeoutMs, signal });
      if (signal.aborted) return;
      health.record(answer);
      const interval = health.state === 'starting'
        ? startingIntervalMs
        : intervalMs;
      await pause(Math.max(0, begun + interval - performance.now()), signal);
    }
  };
  void run();

  return () => ended.abort();
}
