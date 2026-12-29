import process from 'node:process';

import { createMCP } from '@open-tomato/service-mcp';

const { ready } = createMCP({
  serviceId: 'fixture-mcp',
  setup(server) {
    server.registerTool('ping', { description: 'Answers pong' }, () => ({ content: [{ type: 'text', text: 'pong' }] }));
  },
});
await ready();

// A clean shutdown ends with 0. A code of its own tells the server's end from any other.
process.on('exit', () => process.exit(6));
