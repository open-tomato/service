/** What the stdio fixture server and its test agree on. */

/** The tool the test calls. */
export const TOOL_NAME = 'emit-logs';

/** The `debug` line the tool logs. */
export const DEBUG_MESSAGE = 'stdio fixture debug line';

/** The `info` line the tool logs. */
export const INFO_MESSAGE = 'stdio fixture info line';

/** The text the tool returns. */
export const TOOL_RESULT = 'logged';

/** The tool that logs one line through `ctx.logFor(extra)`. */
export const CALL_TOOL_NAME = 'trace-call';

/** The line `CALL_TOOL_NAME` writes through the call's logger. */
export const CALL_MESSAGE = 'stdio fixture call line';

/** The line the fixture's `authorize` writes to stderr if it is ever called. */
export const AUTHORIZE_MARKER = 'stdio fixture authorize was called';
