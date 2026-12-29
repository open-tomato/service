import type { Health } from './health.js';
import type { Settings } from './settings.js';
import type { ServerResponse } from 'node:http';

import { Buffer } from 'node:buffer';
import { createServer } from 'node:http';

import { SettingsError } from './settings.js';

/** What an endpoint answers with. */
interface Answer {
  readonly status: number;
  readonly type: string;
  readonly body: string;
}

/** One sample of a metric: its labels, if any, and its value. */
interface Sample {
  readonly labels?: Readonly<Record<string, string>>;
  readonly value: number;
}

type Endpoint = (settings: Settings, health: Health) => Answer;

const METRICS_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

const LABEL_ESCAPES: Readonly<Record<string, string>> = { '\\': '\\\\', '"': '\\"', '\n': '\\n' };

function json(status: number, value: object): Answer {
  return { status, type: 'application/json', body: JSON.stringify(value) };
}

/** Escapes a label value as the Prometheus text format asks. */
function escapeLabel(value: string): string {
  return value.replace(/[\\"\n]/g, (character) => LABEL_ESCAPES[character] ?? character);
}

/** The lines of one metric: `HELP`, `TYPE` and its samples, each with its newline. */
function metric(name: string, type: 'counter' | 'gauge', help: string, samples: readonly Sample[]): string {
  const lines = samples.map(({ labels = {}, value }) => {
    const pairs = Object.entries(labels).map(([label, text]) => `${label}="${escapeLabel(text)}"`);
    const suffix = pairs.length === 0
      ? ''
      : `{${pairs.join(',')}}`;
    return `${name}${suffix} ${value}\n`;
  });
  return `# HELP ${name} ${help}\n# TYPE ${name} ${type}\n${lines.join('')}`;
}

const readHealth: Endpoint = (_settings, { state }) => json(state === 'up'
  ? 200
  : 503, { state });

const readStatus: Endpoint = ({ role, instance, deploy, version }, health) => json(200, {
  role,
  instance,
  deploy,
  version,
  state: health.state,
  startedAt: health.startedAt,
  readySeconds: health.readySeconds,
  lastResult: health.lastResult,
});

const readMetrics: Endpoint = ({ role, instance, deploy, version }, health) => {
  const { state, passedChecks, failedChecks, readySeconds } = health;
  const metrics = [
    metric('open_tomato_service_up', 'gauge', '1 while the state of the service is up, 0 in any other state.', [
      { value: Number(state === 'up') },
    ]),
    metric('open_tomato_service_health_checks_total', 'counter', 'Health checks of the service, by result.', [
      { labels: { result: 'success' }, value: passedChecks },
      { labels: { result: 'failure' }, value: failedChecks },
    ]),
    readySeconds === null
      ? ''
      : metric('open_tomato_service_ready_seconds', 'gauge', 'Seconds from the start of the monitor to the first ready answer.', [
        { value: readySeconds },
      ]),
    metric('open_tomato_service_info', 'gauge', 'What the instance runs. The value is always 1.', [
      { labels: { role, instance: instance ?? '', deploy: deploy ?? '', version: version ?? '' }, value: 1 },
    ]),
  ];
  return { status: 200, type: METRICS_TYPE, body: metrics.join('') };
};

const ENDPOINTS: ReadonlyMap<string, Endpoint> = new Map([
  ['/health', readHealth],
  ['/status', readStatus],
  ['/metrics', readMetrics],
]);

/** Answers with a status and no body, which a `HEAD` request must not get. */
function refuse(response: ServerResponse, status: number): void {
  response.writeHead(status, { 'content-length': 0 }).end();
}

function send(response: ServerResponse, { status, type, body }: Answer): void {
  response.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body) });
  response.end(body);
}

/**
 * Opens the monitor's own endpoints, `/health`, `/status` and `/metrics`, on
 * every interface.
 *
 * @param settings - The port to listen on, and the identity the endpoints show.
 * @param health - What the endpoints show of the service, read at each request.
 * @returns Once the port is open, a function that closes it. It drops the
 *   clients that stay connected, and resolves when the port is free.
 * @throws {SettingsError} If the port cannot be listened on, such as one in use.
 */
export function openReadSide(settings: Settings, health: Health): Promise<() => Promise<void>> {
  const { monitorPort } = settings;
  const server = createServer((request, response) => {
    const [path = ''] = (request.url ?? '').split('?', 1);
    const endpoint = ENDPOINTS.get(path);
    if (endpoint === undefined) {
      refuse(response, 404);
      return;
    }
    if (request.method !== 'GET') {
      response.setHeader('allow', 'GET');
      refuse(response, 405);
      return;
    }
    send(response, endpoint(settings, health));
  });

  const close = (): Promise<void> => new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

  return new Promise((resolve, reject) => {
    // It stays on after the port is open, so that a later error of the server never ends the monitor.
    server.on('error', (error: NodeJS.ErrnoException) => {
      const reason = error.code === 'EADDRINUSE'
        ? 'is already in use'
        : `cannot be listened on: ${error.code ?? error.message}`;
      reject(new SettingsError(`MONITOR_PORT ${monitorPort} ${reason}`));
    });
    server.listen(monitorPort, () => resolve(close));
  });
}
