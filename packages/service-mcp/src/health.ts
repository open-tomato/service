import type { HealthCheck, Logger, ServiceIdentity, TypedClient } from '@open-tomato/service';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { createServer } from 'node:http';

import { aggregateHealth, createHealthCheck } from '@open-tomato/service';

import { listenOnPickedPort, warnOnFallback } from './listen.js';

/**
 * Shape of the health check response returned by `buildHealthResponse`
 * and served at the configured health endpoint path.
 */
export interface HealthResponse {
  /** Aggregate status across all managed clients. */
  status: 'ok' | 'degraded' | 'error';
  /** The service identifier passed to `createMCP`. */
  serviceId: string;
  /** Per-client status, keyed by client name. */
  clients: Record<string, { status: string }>;
  /** The service's identity, present only when one was passed to `buildHealthResponse`. */
  identity?: ServiceIdentity;
}

/** The config key that sets the health port, named by a `PortInUseError`. */
const HEALTH_PORT_KEY = 'health.port';

/** The strict names the health server's fallback warning points to. */
const HEALTH_STRICT_NAMES = { strictKey: 'health.strictPort', strictEnv: 'HEALTH_PORT_STRICT' } as const;

/** The status the readiness route answers when the service should take traffic. */
const READY_HTTP_STATUS = 200;
/** The status it answers when it should not, or when the report could not be built. */
const NOT_READY_HTTP_STATUS = 503;

/**
 * Handle returned by `startHealthServer` once the server listens, used to read
 * the bound port and to stop the server gracefully.
 */
export interface HealthServerHandle {
  /** The port the health server is bound to. */
  readonly port: number;
  /** The port that was asked for. */
  readonly requested: number;
  /** `true` when the asked port was taken and `port` is a later one. */
  readonly fellBack: boolean;
  /** Close the health server. */
  stop: () => void;
}

/** What `startHealthServer` needs to serve the health route. */
export interface HealthServerConfig {
  /** The port to ask for; `0` lets the system choose. */
  readonly port: number;
  /** When `true`, a taken port rejects instead of falling back. */
  readonly strict: boolean;
  /** URL path of the health route. */
  readonly path: string;
  /** Service identifier forwarded to `buildHealthResponse`. */
  readonly serviceId: string;
  /** Managed clients forwarded to `buildHealthResponse`. */
  readonly clients: TypedClient<unknown>[];
  /** The service's identity, forwarded to `buildHealthResponse` so the body carries it; absent leaves it off. */
  readonly identity?: ServiceIdentity;
  /** Receives the fallback warning and any error the server raises once listening. */
  readonly logger: Logger;
  /** The config key a `PortInUseError` names; defaults to `health.port`. */
  readonly configKey?: string;
  /** Milliseconds each client's check gets on the readiness route; the core runner's default (2 000) when absent. */
  readonly checkTimeoutMs?: number;
  /** Milliseconds a readiness run is shared with later polls; the core runner's default (5 000) when absent. */
  readonly checkCacheMs?: number;
}

/** The three paths the health server answers, derived once from `HealthServerConfig.path`. */
interface HealthRoutes {
  readonly health: string;
  readonly ready: string;
  readonly live: string;
}

/**
 * The health, readiness and liveness paths under `path`. A trailing slash
 * is dropped before `/ready` and `/live` are appended, so a `path` of `/`
 * serves them at `/ready` and `/live`.
 */
function routesFor(path: string): HealthRoutes {
  const base = path.replace(/\/+$/, '');
  return { health: path, ready: `${base}/ready`, live: `${base}/live` };
}

/**
 * Builds a health response payload for the MCP service.
 *
 * Derives `overallStatus` by inspecting each client's `status` property:
 * - `'error'` if any client has `status === 'error'`
 * - `'degraded'` if any client has `status === 'starting'` or `'degraded'` (and none are `'error'`)
 * - `'ok'` otherwise
 *
 * @param serviceId - The unique identifier of the MCP service.
 * @param clients   - The array of managed `TypedClient` instances to inspect.
 * @param identity  - Optional service identity; when given, the response carries it as `identity`.
 * @returns A `HealthResponse` object describing the aggregate and per-client health.
 *
 * @example
 * ```ts
 * const response = buildHealthResponse('my-service', [apiClient]);
 * // { status: 'ok', serviceId: 'my-service', clients: { 'http-client': { status: 'running' } } }
 * ```
 */
export function buildHealthResponse(
  serviceId: string,
  clients: TypedClient<unknown>[],
  identity?: ServiceIdentity,
): HealthResponse {
  const clientStatuses = Object.fromEntries(
    clients.map(c => [c.name, { status: c.status as string }]),
  );

  let overallStatus: HealthResponse['status'] = 'ok';
  if (clients.some(c => c.status === 'error')) {
    overallStatus = 'error';
  } else if (clients.some(c => c.status === 'starting' || c.status === 'degraded')) {
    overallStatus = 'degraded';
  }

  const response: HealthResponse = { status: overallStatus, serviceId, clients: clientStatuses };
  if (identity !== undefined) response.identity = identity;
  return response;
}

/** Writes `payload` as a JSON response with `httpStatus` and any extra headers. */
function sendJson(res: ServerResponse, httpStatus: number, payload: unknown, headers: Record<string, string> = {}): void {
  const body = JSON.stringify(payload);
  res.writeHead(httpStatus, {
    ...headers,
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/** Answers the health route: the 2.x payload from the clients' own statuses, never a check. */
function sendHealth(config: HealthServerConfig, res: ServerResponse): void {
  const payload = buildHealthResponse(config.serviceId, config.clients, config.identity);
  sendJson(res, payload.status === 'error'
    ? NOT_READY_HTTP_STATUS
    : 200, payload);
}

/**
 * Answers the readiness route: runs the clients' checks through `readiness`
 * and answers the core's health report, `200` when it is ready and `503`
 * when not, with `Cache-Control: no-store`. A report that cannot be built
 * is logged at `error` and answered `503`.
 */
async function sendReady(readiness: HealthCheck, logger: Logger, res: ServerResponse): Promise<void> {
  try {
    const report = aggregateHealth(await readiness.run(), { started: true });
    sendJson(res, report.ready
      ? READY_HTTP_STATUS
      : NOT_READY_HTTP_STATUS, report, { 'Cache-Control': 'no-store' });
  } catch (err) {
    logger.error({ err }, 'Health readiness check error');
    sendJson(res, NOT_READY_HTTP_STATUS, { status: 'error', ready: false }, { 'Cache-Control': 'no-store' });
  }
}

/**
 * Answers one request: the health payload at `routes.health`, the
 * readiness report at `routes.ready`, `{ live: true }` at `routes.live`,
 * and `404` elsewhere.
 */
function handleRequest(
  config: HealthServerConfig,
  routes: HealthRoutes,
  readiness: HealthCheck,
  req: IncomingMessage,
  res: ServerResponse,
): void {
  const { pathname } = new URL(req.url ?? '/', 'http://localhost');
  if (pathname === routes.health) {
    sendHealth(config, res);
  } else if (pathname === routes.ready) {
    void sendReady(readiness, config.logger, res);
  } else if (pathname === routes.live) {
    sendJson(res, 200, { live: true });
  } else {
    res.writeHead(404);
    res.end('Not Found');
  }
}

/**
 * Builds the one readiness runner over `config.clients`, each of kind
 * `client`: it counts towards readiness only when its `required` is `true`.
 */
function createReadinessCheck(config: HealthServerConfig): HealthCheck {
  return createHealthCheck(
    config.clients.map(target => ({ kind: 'client' as const, target })),
    { timeoutMs: config.checkTimeoutMs, cacheMs: config.checkCacheMs, logger: config.logger },
  );
}

/**
 * Starts a standalone `node:http` health server on a port picked by
 * `listenOnPickedPort`, and resolves once it listens.
 *
 * Responds with JSON at three paths:
 * - `config.path`: `buildHealthResponse`, HTTP `200` when status is `'ok'`
 *   or `'degraded'`, `503` when it is `'error'`; it runs no check
 * - `${config.path}/ready`: runs the clients' checks through one
 *   `createHealthCheck` runner, built here, and answers the core's health
 *   report, `200` when it is ready and `503` when not, with
 *   `Cache-Control: no-store`
 * - `${config.path}/live`: `200` `{ live: true }`
 * - HTTP `404` for all other paths
 *
 * A taken port falls back to the next free one of the range and logs a `warn`
 * record, unless `config.strict` is set. An error the server raises after it
 * listens is logged at `error` rather than left unhandled.
 *
 * @param config - Health server configuration: port, strict flag, path, service id, clients, identity, logger and check timing.
 * @returns A {@link HealthServerHandle} with the bound port, the pick and a `stop()` method.
 * @throws {PortInUseError} If the port is taken under `strict`, or every port of the range is taken.
 * @throws {RangeError} If the port is out of bounds.
 * @throws {TypeError} If `checkTimeoutMs` is not above 0 or `checkCacheMs` is below 0, before anything listens.
 *
 * @example
 * ```ts
 * const handle = await startHealthServer({
 *   port: 3001, strict: false, path: '/health', serviceId: 'my-svc', clients: [], logger,
 * });
 * handle.port; // 3001, or a later port if 3001 was taken
 * handle.stop();
 * ```
 */
export async function startHealthServer(config: HealthServerConfig): Promise<HealthServerHandle> {
  const readiness = createReadinessCheck(config);
  const routes = routesFor(config.path);
  const server = createServer((req, res) => handleRequest(config, routes, readiness, req, res));
  const picked = await listenOnPickedPort(server, {
    port: config.port,
    strict: config.strict,
    configKey: config.configKey ?? HEALTH_PORT_KEY,
    onPicked: (pick) => warnOnFallback(config.logger, pick, HEALTH_STRICT_NAMES),
  });
  server.on('error', (err) => {
    config.logger.error({ err }, 'Health server error');
  });

  return {
    port: picked.port,
    requested: picked.requested,
    fellBack: picked.fellBack,
    stop: () => { server.close(); },
  };
}
