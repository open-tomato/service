import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';

import { createService } from '@open-tomato/service-express';

const SLOW_MS = 3000;

await createService({
  serviceId: 'fixture-app',
  register(app, { logger }) {
    app.get('/slow', async (_req, res) => {
      logger.info('slow request taken');
      await sleep(SLOW_MS);
      logger.info('slow request answered');
      res.json({ finished: true });
    });
  },
});

// A clean shutdown ends with 0. A code of its own tells the service's end from any other.
process.on('exit', () => process.exit(5));
