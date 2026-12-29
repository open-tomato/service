import type { HealthServerHandle } from './health.js';
import type { HttpTransportHandle } from './transport.js';
import type { MCPAddress, MCPConfig, MCPContext, MCPHandle, MCPTransport, ResolvedMCPConfig } from './types.js';
import type { ClientsMap, Logger, ServiceIdentity, TypedClient } from '@open-tomato/service';
import type { LoggerOptions } from '@open-tomato/service-logger';

import process from 'node:process';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { logStarted, resolveIdentity } from '@open-tomato/service';
import { createLogger } from '@open-tomato/service-logger';

import { startHealthServer } from './health.js';
import { resolvePortConfig } from './listen.js';
import { MCPConfigSchema } from './schema.js';
import { instrumentServer, logFor } from './tool-calls.js';
import { resolveTransport, wireHttpTransport, wireStdioTransport } from './transport.js';

/**
 * Builds a `ClientsMap` from an array of `TypedClient` instances.
 *
 * @param clients - Array of managed HTTP clients to index.
 * @returns A `Record<string, TypedClient<unknown>>` keyed by each client's `name`.
 *
 * @example
 * ```ts
 * const map = buildClientsMap([apiClient, dbClient]);
 * // { 'api-client': apiClient, 'db-client': dbClient }
 * ```
 */
function buildClientsMap(clients: TypedClient<unknown>[]): ClientsMap {
  return Object.fromEntries(clients.map(c => [c.name, c]));
}

/** The URL of `path` on `localhost` at `port`. */
function localUrl(port: number, path = ''): string {
  return `http://localhost:${port}${path}`;
}

/**
 * Writes the startup banner for HTTP mode: the bound transport URL, the
 * bound health URL, and the asked port of each server that fell back.
 *
 * @param logger - The server's logger.
 * @param config - The resolved config, for the health path and features.
 * @param identity - The resolved identity, for the version, revision, deploy id and environment.
 * @param http - The listening HTTP transport.
 * @param health - The listening health server.
 */
function logHttpStarted(
  logger: Logger,
  config: ResolvedMCPConfig,
  identity: ServiceIdentity,
  http: HttpTransportHandle,
  health: HealthServerHandle,
): void {
  logStarted(logger, {
    version: identity.version,
    identity,
    transport: 'http',
    url: localUrl(http.port),
    features: config.features,
    ...(http.fellBack
      ? { fallbackPort: http.requested }
      : {}),
    extra: {
      healthUrl: localUrl(health.port, config.health.path),
      ...(health.fellBack
        ? { healthFallbackPort: health.requested }
        : {}),
    },
  });
}

/**
 * The logger options for `transport`. Without `channels`, `destination` is
 * `'stderr'` on stdio, where stdout carries the protocol, and `'stdout'` on
 * HTTP, and a `destination` in `options` wins over the pick. With `channels`,
 * `destination` is left unset, since the channels name their own streams.
 *
 * @param transport - The transport the server will wire.
 * @param options - The `logger` config, if any.
 * @returns The options to hand `createLogger`.
 * @throws {TypeError} When `transport` is `'stdio'` and a channel's `stream`
 *   is `'stdout'`.
 */
function loggerOptionsFor(transport: MCPTransport, options: LoggerOptions | undefined): LoggerOptions {
  if (options?.channels !== undefined) {
    if (transport === 'stdio' && options.channels.some(channel => channel.stream === 'stdout')) {
      throw new TypeError(
        'createMCP: a logger channel cannot write to stdout on stdio, where stdout carries the protocol',
      );
    }
    return options;
  }
  const picked = transport === 'stdio'
    ? 'stderr'
    : 'stdout';
  return { ...options, destination: options?.destination ?? picked };
}

/**
 * Creates and auto-starts an MCP server from the provided configuration.
 *
 * The server starts immediately upon calling this function — no explicit
 * `start()` call is needed. It progresses through seven lifecycle phases:
 *
 * **1. Init** — `config` is validated and defaulted via `MCPConfigSchema`.
 * The transport is picked once, by `resolveTransport()`, and that pick picks
 * the logger's destination: stderr on stdio, where stdout carries the
 * protocol, and stdout on HTTP; a `destination` in the `logger` config wins.
 * A `logger` config with `channels` gets no `destination`, and on stdio a
 * channel whose `stream` is `'stdout'` makes `createMCP` throw a `TypeError`.
 * A scoped logger is created from `serviceId` and the `logger` config.
 * The `clients` array is indexed into a `ClientsMap` keyed by each client's
 * `name` property (set when the client was constructed via `createHttpClient`).
 *
 * **2. Identity** — at the top of `start()`, before the transport is wired,
 * the core's `resolveIdentity` resolves the service's identity once from
 * `config.identity`, with `config.version` as the fallback version. The
 * logger is then replaced by a child binding `instanceId`, so every later
 * line carries it. `identity.version` is the version each `McpServer`
 * reports, and the identity is on `MCPContext`, the health body, the
 * started banner and the `MCPAddress` `ready()` resolves.
 *
 * **3. Setup** — each new `McpServer` is first passed to `instrumentServer`
 * with the logger binding `instanceId`, `config.errors` and the identity, so
 * every tool registered through its `registerTool` or `tool` gets a trace id,
 * an entry and a closing line per call, and a throw reported through the
 * core's `reportError`; `ctx.logFor(extra)` is that call's logger. Then
 * `config.setup(server, ctx)` is awaited against it. Register all tools,
 * resources, and prompts here. In HTTP mode
 * it runs once per client session, when that client's `initialize` arrives;
 * a throw or rejection answers that client `500`, is logged, and leaves the
 * server up. In stdio mode it runs once before the transport is wired, and a
 * throw or rejection fails the start.
 *
 * **4. Transport** — the transport picked at Init is wired; the pick follows
 * the `MCP_TRANSPORT` environment variable:
 * - _(default)_ `MCP_TRANSPORT` unset or any value other than `'stdio'`: a
 *   Node HTTP server on `port`, else `PORT`, else `8080`, that serves one
 *   MCP session per client. Each `initialize` gets its own stateful
 *   `StreamableHTTPServerTransport` and its own `McpServer`, and later
 *   requests reach their session by the `Mcp-Session-Id` header. Stateless
 *   mode is intentionally avoided — it breaks the MCP `initialize` handshake
 *   which requires at least two HTTP round-trips. With `config.authorize`
 *   set, every request is put to it before it can reach a session: only an
 *   answer of exactly `true` passes, any other gets `401`, and a throw or a
 *   rejection gets `500`.
 * - `MCP_TRANSPORT=stdio`: `StdioServerTransport` for local dev and Claude
 *   Desktop integration. The health server is **not** started in this mode,
 *   and `config.authorize` is never called.
 *
 * **5. Health** _(HTTP mode only)_ — a lightweight `node:http` server starts on
 * `health.port`, else `HEALTH_PORT`, else `3001`, at `health.path` (default `'/health'`).
 * The response reads each registered client's status, which follows its circuit
 * breaker: `"error"` when one is `error` (its breaker is open), `"degraded"` when
 * one is `starting` or `degraded` (half-open), `"ok"` otherwise, `"error"` when
 * the MCP transport itself has failed; the body also carries the resolved
 * `identity`. The same server answers
 * `${health.path}/ready`, which runs the clients' checks through one
 * `createHealthCheck` runner timed by `health.checkTimeoutMs` and
 * `health.checkCacheMs` and answers the core's health report (a client
 * counts only when its `required` is `true`), and `${health.path}/live`,
 * which answers `{ live: true }`.
 *
 * **6. Started** — once both servers listen in HTTP mode, `logStarted` writes
 * the `started` banner with the bound URLs, the identity's `version` and its
 * `revision`, `deployId` and `environment` when set, the `features`, and
 * `fallbackPort` and `healthFallbackPort` for a server that fell back, and
 * `ready()` resolves with the bound address. In `stdio` mode, once the
 * transport is connected, `logStarted` writes the `started` banner with
 * transport `stdio` and no `url` through the logger, which writes to stderr
 * there, and `ready()` resolves. A failed start rejects `ready()`, logs the error and,
 * outside `NODE_ENV=test`, exits the process with code 1; a health server that
 * cannot listen closes the transport first.
 *
 * **7. SIGTERM** — a one-time `SIGTERM` handler is registered _before_
 * `start()` is invoked so that signals received during the async setup phase
 * are still caught. On signal: the MCP transport is closed (draining in-flight
 * requests, and in HTTP mode ending every session), then the health server is
 * stopped. Both steps use optional
 * chaining so they are safe no-ops if startup had not yet reached those phases.
 *
 * **`clients` key caveat** — keys in `MCPContext.clients` are the `name` values
 * set on each `TypedClient` at construction time (e.g. `'github-api'`), not
 * positional indices. Accessing a client by the wrong name returns `undefined`.
 * Use {@link ClientsMap} helpers or store a direct reference to avoid typos.
 *
 * @param config - MCP server configuration. See {@link MCPConfig} for details.
 * @throws {TypeError} On stdio, when a `logger` channel's `stream` is `'stdout'`.
 * @returns An {@link MCPHandle} with `ready()`, `stop()` and `healthUrl()` methods; `ready()` resolves
 *   an {@link MCPAddress} that carries the resolved `identity`.
 *
 * @example Minimal — no clients
 * ```ts
 * const handle = createMCP({
 *   serviceId: 'my-mcp',
 *   setup: async (server, { logger }) => {
 *     server.tool('greet', {}, async () => ({ content: [{ type: 'text', text: 'Hello!' }] }));
 *   },
 * });
 *
 * const { url, healthUrl, identity } = await handle.ready();
 *
 * // In tests or on SIGTERM:
 * await handle.stop();
 * ```
 *
 * @example With an HTTP client
 * ```ts
 * const github = createHttpClient(new GitHubApi(), { name: 'github', retry: { attempts: 2 } });
 *
 * const handle = createMCP({
 *   serviceId: 'context-generator',
 *   clients: [github],
 *   setup(server, { clients }) {
 *     // Access by the client's `name` property, not by index.
 *     const gh = clients['github-api'] as GitHubApi;
 *     server.tool('get-repo', GetRepoSchema, async ({ owner, repo }) => {
 *       const data = await gh.getRepo(owner, repo);
 *       return { content: [{ type: 'text', text: JSON.stringify(data) }] };
 *     });
 *   },
 * });
 * ```
 */
export function createMCP(config: MCPConfig): MCPHandle {
  const resolved = MCPConfigSchema.parse(config);
  const ports = resolvePortConfig(resolved);
  const transport = resolveTransport();
  const rootLogger = createLogger(resolved.serviceId, loggerOptionsFor(transport, resolved.logger));
  const clientsMap = buildClientsMap(resolved.clients);
  // The root logger until start() resolves identity, then its child binding `instanceId`.
  let logger: Logger = rootLogger;

  let transportInstance:
    | Awaited<ReturnType<typeof wireHttpTransport>>
    | Awaited<ReturnType<typeof wireStdioTransport>>
    | null = null;
  let healthServer: Awaited<ReturnType<typeof startHealthServer>> | null = null;
  let address: MCPAddress | null = null;

  /**
   * Starts the health server beside the listening `http` transport, closing
   * the transport when the health server cannot listen.
   */
  async function startHealth(http: HttpTransportHandle, identity: ServiceIdentity): Promise<HealthServerHandle> {
    try {
      return await startHealthServer({
        port: ports.health.port,
        strict: ports.health.strict,
        configKey: ports.health.configKey,
        logger,
        path: resolved.health.path,
        checkTimeoutMs: resolved.health.checkTimeoutMs,
        checkCacheMs: resolved.health.checkCacheMs,
        serviceId: resolved.serviceId,
        clients: resolved.clients,
        identity,
      });
    } catch (err) {
      transportInstance = null;
      await http.close().catch((closeErr: unknown) => {
        logger.error({ err: closeErr }, 'Error closing MCP transport after a failed start');
      });
      throw err;
    }
  }

  /**
   * Builds one `McpServer` reporting `ctx.identity.version`, instruments its
   * tools with `instrumentServer`, and runs `setup` against it with `ctx`.
   * HTTP mode calls this once per client session; stdio mode calls it once
   * at startup.
   */
  async function createSessionServer(ctx: MCPContext): Promise<McpServer> {
    const server = new McpServer({ name: resolved.serviceId, version: ctx.identity.version });
    instrumentServer(server, {
      logger: ctx.logger,
      identity: ctx.identity,
      ...(resolved.errors === undefined
        ? {}
        : { errors: resolved.errors }),
    });
    await resolved.setup(server, ctx);
    return server;
  }

  /**
   * Initialises the server: resolves identity and binds its `instanceId` on
   * the logger, wires the transport, starts the health server (HTTP mode
   * only) and writes the banner. In stdio mode `setup` runs here, once; in
   * HTTP mode it runs per session.
   */
  async function start(): Promise<MCPAddress> {
    const identity = await resolveIdentity({
      config: resolved.identity,
      fallbackVersion: resolved.version,
      logger: rootLogger,
    });
    logger = rootLogger.child({ instanceId: identity.instanceId });
    const ctx: MCPContext = {
      logger,
      identity,
      clients: clientsMap,
      logFor: extra => logFor(extra, ctx.logger),
    };

    if (transport === 'stdio') {
      transportInstance = await wireStdioTransport(await createSessionServer(ctx));
      address = { transport: 'stdio', identity };
      logStarted(logger, {
        version: identity.version,
        identity,
        transport: 'stdio',
        features: resolved.features,
      });
      return address;
    }

    const http = await wireHttpTransport({
      createSessionServer: () => createSessionServer(ctx),
      port: ports.port,
      strict: ports.strict,
      configKey: ports.configKey,
      logger,
      ...(resolved.authorize === undefined
        ? {}
        : { authorize: resolved.authorize }),
    });
    transportInstance = http;
    const health = await startHealth(http, identity);
    healthServer = health;
    address = {
      transport: 'http',
      port: http.port,
      url: localUrl(http.port),
      healthPort: health.port,
      healthUrl: localUrl(health.port, resolved.health.path),
      identity,
    };
    logHttpStarted(logger, resolved, identity, http, health);
    return address;
  }

  /**
   * Gracefully shuts down the transport and health server.
   * Safe to call multiple times — subsequent calls are no-ops once resources
   * have been released.
   */
  async function shutdown(): Promise<void> {
    logger.info('Shutting down MCP server...');
    await transportInstance?.close();
    healthServer?.stop();
    logger.info('Shutdown complete');
  }

  // Register SIGTERM handler before start() so that a signal received during
  // startup (e.g. during the async setup phase) is still handled gracefully.
  // Uses optional chaining so calls before transport/health are wired are
  // safe no-ops — the process will not hang.
  process.once('SIGTERM', () => {
    shutdown().catch(err => {
      logger.error({ err }, 'Error during SIGTERM shutdown');
    });
  });

  const started = start();
  // This handler also keeps a rejection nobody awaits from going unhandled;
  // ready() still hands the rejection to every caller.
  started.catch((err: unknown) => {
    logger.error({ err }, 'Failed to start MCP server');
    if (process.env['NODE_ENV'] !== 'test') process.exit(1);
  });

  return {
    ready: () => started,
    stop: shutdown,
    healthUrl: () => {
      if (address === null) return localUrl(ports.health.port, resolved.health.path);
      return address.healthUrl ?? '';
    },
  };
}
