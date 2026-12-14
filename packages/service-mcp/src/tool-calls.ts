/** Per-call trace ids, entry and closing lines, and error reporting for the tools of one `McpServer`. */
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ErrorsConfig, Logger, ServiceIdentity } from '@open-tomato/service';

import { ENTRY_AT_FIELD, reportError, TRACE_ID_FIELD } from '@open-tomato/service';

/** What {@link instrumentServer} takes beside the server. */
export interface InstrumentOptions {
  /** The logger each call's lines are children of. */
  readonly logger: Logger
  /** The service's `errors` option, handed to `reportError` for a tool that throws. */
  readonly errors?: ErrorsConfig
  /** The service's identity, handed to `onError` in the error's context. */
  readonly identity?: ServiceIdentity
}

/** Any function, as the wrapper sees a tool callback whatever its arguments. */
type AnyFunction = (...args: unknown[]) => unknown;

/** The tool's current name, read at call time so a rename shows in the next call's lines. */
interface ToolName {
  name: string
}

/** Each running call's logger, keyed by the `extra` object the SDK handed the callback. */
const calls = new WeakMap<object, Logger>();

/** Whether `value` is an object that can key the `WeakMap`. */
function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

/** Whether `result` is a tool result with `isError: true`. */
function isErrorResult(result: unknown): boolean {
  return isObject(result) && (result as { isError?: unknown }).isError === true;
}

/**
 * The logger of the tool call `extra` belongs to, or `fallback` when the
 * wrapper keeps none for it, such as outside a call or for a server never
 * passed to {@link instrumentServer}.
 *
 * @param extra - The `extra` argument the SDK handed the tool callback.
 * @param fallback - The logger to return when no call owns `extra`.
 * @returns The call's logger, whose records carry its `traceId`, its
 *   `sessionId` when the transport has one, and its `entryAt`; else `fallback`.
 */
export function logFor(extra: object, fallback: Logger): Logger {
  return calls.get(extra) ?? fallback;
}

/**
 * Wraps one tool callback: a trace id and loggers per call, the entry line,
 * the closing line, and a throw reported through `reportError` and answered
 * as an `isError` result whose text is `<code>: <message>`.
 *
 * @param tool - The tool's name, read at each call.
 * @param cb - The tool's own callback.
 * @param options - The logger, `errors` and identity of the server.
 * @returns An async callback taking the same arguments.
 */
function wrapCallback(tool: ToolName, cb: AnyFunction, options: InstrumentOptions): AnyFunction {
  return async (...args: unknown[]): Promise<unknown> => {
    const extra = args.at(-1);
    const sessionId = isObject(extra)
      ? (extra as { sessionId?: unknown }).sessionId
      : undefined;
    const traceId = crypto.randomUUID();
    const entryAt = Date.now();
    const lineLog = options.logger.child({
      [TRACE_ID_FIELD]: traceId,
      ...(typeof sessionId === 'string'
        ? { sessionId }
        : {}),
    });
    const callLog = lineLog.child({ [ENTRY_AT_FIELD]: entryAt });
    if (isObject(extra)) calls.set(extra, callLog);
    const name = tool.name;
    lineLog.info(`tool ${name} called`);

    try {
      const result = await cb(...args);
      const outcome = isErrorResult(result)
        ? 'isError'
        : 'ok';
      lineLog.info(`tool ${name} → ${outcome} ${Date.now() - entryAt}ms`);
      return result;
    } catch (err) {
      const outcome = reportError(err, {
        logger: callLog,
        ...(options.errors === undefined
          ? {}
          : { errors: options.errors }),
        context: {
          transport: 'mcp',
          entry: { tool: name },
          traceId,
          ...(options.identity === undefined
            ? {}
            : { identity: options.identity }),
        },
      });
      lineLog.info(`tool ${name} → error ${Date.now() - entryAt}ms`);
      const { code, message } = outcome.response.body;
      return { isError: true, content: [{ type: 'text', text: `${code}: ${message}` }] };
    }
  };
}

/** Returns `args` with its last element wrapped when that element is a function. */
function wrapLast(args: unknown[], tool: ToolName, options: InstrumentOptions): unknown[] {
  const last = args.at(-1);
  if (typeof last !== 'function') return args;
  return [...args.slice(0, -1), wrapCallback(tool, last as AnyFunction, options)];
}

/**
 * Wraps `handle.update` so a `callback` it installs is wrapped too, and a
 * new `name` is the one the tool's later lines show.
 *
 * @param handle - The `RegisteredTool` the SDK returned.
 * @param tool - The tool's name holder.
 * @param options - The logger, `errors` and identity of the server.
 * @returns The same handle.
 */
function instrumentHandle(handle: RegisteredTool, tool: ToolName, options: InstrumentOptions): RegisteredTool {
  const update = handle.update.bind(handle) as (updates: Record<string, unknown>) => void;
  const instrumented = (updates: Record<string, unknown>): void => {
    const callback = updates['callback'];
    update(typeof callback === 'function'
      ? { ...updates, callback: wrapCallback(tool, callback as AnyFunction, options) }
      : updates);
    if (typeof updates['name'] === 'string') tool.name = updates['name'];
  };
  handle.update = instrumented as RegisteredTool['update'];
  return handle;
}

/**
 * Instruments the tools `server` registers from now on. It replaces
 * `registerTool` and `tool` on the `server` instance, never on the
 * `McpServer` class, with functions of the same public type that wrap the
 * callback, the last argument, when it is a function, and call the SDK's own
 * method in the same synchronous call, so `tools/list` keeps the order the
 * tools were registered in. The `RegisteredTool` comes back as the same
 * object, its `update` wrapped so `update({ callback })` installs a wrapped
 * callback.
 *
 * Each call of a wrapped callback gets a fresh `traceId`, writes
 * `tool <name> called` at `info`, and closes with `tool <name> → ok <n>ms`,
 * `→ isError <n>ms` for a result with `isError: true`, or `→ error <n>ms` for
 * a throw. A throw or rejection goes through the core's `reportError`, which
 * calls `errors.onError` once, and is answered with an `isError` result whose
 * text is `<code>: <message>` from the formatted response, also when
 * `errors.throwOnError` asks to escalate, since only the SDK would catch it.
 * The call's logger is kept for {@link logFor}.
 *
 * @param server - The server to instrument; tools registered before the call stay unwrapped.
 * @param options - The logger each call's lines are children of, the `errors` option and the identity.
 */
export function instrumentServer(server: McpServer, options: InstrumentOptions): void {
  const registerTool = server.registerTool.bind(server) as (...args: unknown[]) => RegisteredTool;
  const tool = server.tool.bind(server) as (...args: unknown[]) => RegisteredTool;

  /** Wraps one registration through `original`, whose first argument is the tool's name. */
  const register = (original: (...args: unknown[]) => RegisteredTool, args: unknown[]): RegisteredTool => {
    const name: ToolName = { name: String(args[0]) };
    return instrumentHandle(original(...wrapLast(args, name, options)), name, options);
  };

  server.registerTool = ((...args: unknown[]) => register(registerTool, args)) as typeof server.registerTool;
  server.tool = ((...args: unknown[]) => register(tool, args)) as typeof server.tool;
}
