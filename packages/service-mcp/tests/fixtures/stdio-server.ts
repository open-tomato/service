/**
 * A stdio MCP server for `stdio-logs.integration.test.ts`: one tool that logs
 * a `debug` and an `info` line through the `setup` logger. The test spawns it
 * under `MCP_TRANSPORT=stdio`; importing it starts a server, so the test
 * reads the shared names from `stdio-constants.ts` instead. Its `authorize`
 * refuses everything and marks stderr, which stdio must never make it do.
 */
import process from 'node:process';

import { createMCP } from '../../src/create-mcp.js';

import { AUTHORIZE_MARKER, CALL_MESSAGE, CALL_TOOL_NAME, DEBUG_MESSAGE, INFO_MESSAGE, TOOL_NAME, TOOL_RESULT } from './stdio-constants.js';

createMCP({
  serviceId: 'stdio-fixture',
  authorize: () => {
    process.stderr.write(`${AUTHORIZE_MARKER}\n`);
    return false;
  },
  setup: (server, { logger, logFor }) => {
    server.registerTool(TOOL_NAME, { description: 'Logs a debug and an info line' }, async () => {
      logger.debug(DEBUG_MESSAGE);
      logger.info(INFO_MESSAGE);
      return { content: [{ type: 'text', text: TOOL_RESULT }] };
    });
    server.registerTool(CALL_TOOL_NAME, { description: 'Logs one line through the call logger' }, async (extra) => {
      logFor(extra).info(CALL_MESSAGE);
      return { content: [{ type: 'text', text: TOOL_RESULT }] };
    });
  },
});
