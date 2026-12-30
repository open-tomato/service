import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Logger, ClientsMap, ErrorsConfig, IdentityConfig, ServiceIdentity, TypedClient } from '@open-tomato/service';
import type { LoggerOptions } from '@open-tomato/service-logger';
import type { IncomingMessage } from 'node:http';

export type { ClientsMap };

/**
 * Transport mode for the MCP server.
 *
 * - `'http'` — default; used for deployed servers via `StreamableHTTPServerTransport` on a Node HTTP server
 * - `'stdio'` — enabled via `MCP_TRANSPORT=stdio`; used for local dev and Claude Desktop
 */
export type MCPTransport = 'http' | 'stdio';

/**
 * Runtime context injected into the `setup` callback by `createMCP`.
 *
 * Provides access to the scoped logger, the service's identity, the map
 * of started HTTP clients and each tool call's logger, so that tool
 * implementations can log and call external services without importing
 * infrastructure directly.
 */
export interface MCPContext {
  /** Structured logger scoped to the MCP service's `serviceId`, binding the identity's `instanceId` on every line. */
  logger: Logger
  /** The identity `createMCP` resolved once at start-up, frozen; the same object `MCPAddress.identity` holds. */
  identity: ServiceIdentity
  /**
   * Map of started `TypedClient` instances keyed by their identifier.
   * Populated from the `clients` array passed to `MCPConfig`.
   */
  clients: ClientsMap
  /**
   * The logger of the tool call `extra` belongs to: a child of `logger`
   * binding the call's `traceId`, its `sessionId` when the transport has
   * one, and its `entryAt`. Returns `logger` itself when no call owns
   * `extra`, such as outside a tool callback.
   *
   * @param extra - The `extra` argument the SDK hands a tool callback, its last argument.
   * @returns The call's logger, else `logger`.
   */
  logFor(extra: object): Logger
}

/**
 * Where a started MCP server can be reached, as `MCPHandle.ready()` resolves
 * it. The ports and URLs are the bound ones, which differ from the asked
 * ones after a fallback, and are absent in `stdio` mode.
 */
export interface MCPAddress {
  /** The transport the server serves over. */
  readonly transport: MCPTransport
  /** The port the HTTP transport is bound to. */
  readonly port?: number
  /** The HTTP transport's URL, such as `http://localhost:8080`. */
  readonly url?: string
  /** The port the health server is bound to. */
  readonly healthPort?: number
  /** The health endpoint's URL, such as `http://localhost:3001/health`. */
  readonly healthUrl?: string
  /** The identity `createMCP` resolved once at start-up, frozen; set in both transports. */
  readonly identity: ServiceIdentity
}

/**
 * Handle returned by `createMCP`, which starts the server in the background.
 *
 * Use this to wait for the server to listen, to gracefully shut it down, and
 * to discover the health endpoint URL for readiness checks.
 */
export interface MCPHandle {
  /**
   * Resolves once the transport, and in HTTP mode the health server, listen,
   * with the bound ports and URLs. Rejects with the error that stopped the
   * start, such as a `PortInUseError` under a strict port.
   */
  ready(): Promise<MCPAddress>

  /**
   * Gracefully stop the MCP server and all managed HTTP clients.
   * Resolves once all resources have been released.
   */
  stop(): Promise<void>

  /**
   * Returns the full URL of the health endpoint (e.g. `http://localhost:3001/health`).
   * Once `ready()` resolves it names the bound health port; before that it
   * names the asked one. Returns an empty string once started in `stdio` mode.
   */
  healthUrl(): string
}

/**
 * Configuration for the standalone HTTP health endpoint used by `createMCP`.
 *
 * All fields are optional; `createMCP` applies defaults via the Zod schema
 * in `schema.ts` before starting the health server.
 *
 * Not used in `stdio` transport mode.
 */
export interface HealthConfig {
  /**
   * Port on which the health server listens. When omitted, the
   * `HEALTH_PORT` environment variable is read, then `3001`.
   */
  port?: number
  /**
   * When `true`, a taken health port rejects with `PortInUseError` instead
   * of falling back to a later port. When omitted, the
   * `HEALTH_PORT_STRICT` environment variable is read (`true` or `1`), then
   * `false`.
   */
  strictPort?: boolean
  /**
   * URL path for the health check route. The readiness route is served at
   * `${path}/ready` and the liveness route at `${path}/live`.
   * @default '/health'
   */
  path?: string
  /**
   * Milliseconds each client's `check` gets on the readiness route before
   * its signal aborts and it counts as failed; finite and above 0.
   * @default 2000
   */
  checkTimeoutMs?: number
  /**
   * Milliseconds a readiness run is shared with later polls before the
   * next poll runs the checks again; finite, 0 or more.
   * @default 5000
   */
  checkCacheMs?: number
}

/**
 * Input configuration accepted by `createMCP`.
 *
 * All fields except `serviceId` and `setup` are optional; `createMCP` applies
 * safe defaults via {@link ResolvedMCPConfig} before starting the server.
 */
export interface MCPConfig {
  /**
   * Unique identifier for this MCP service.
   * Used as the logger scope, service name in health responses, and as a
   * human-readable label in logs and error messages.
   */
  serviceId: string

  /**
   * HTTP clients to start before invoking `setup`.
   * Each client is wrapped with retry and circuit-breaker protection by
   * `createHttpClient` and made available via `MCPContext.clients`.
   *
   * @default []
   */
  clients?: TypedClient<unknown>[]

  /**
   * Callback that registers tools, resources, and prompts against an
   * `McpServer` instance. In HTTP mode it is called once per client session,
   * with a fresh server for that session; in stdio mode it is called once at
   * startup. Side effects in it therefore run once per connecting client.
   *
   * May be async — `createMCP` awaits it before the server takes requests.
   *
   * @param server - The MCP SDK server instance to register tools against.
   * @param ctx    - Runtime context providing the logger and clients map.
   */
  setup: (server: McpServer, ctx: MCPContext) => void | Promise<void>

  /**
   * Port for the HTTP transport. When omitted, the `PORT` environment
   * variable is read, then `8080`. Not used in `stdio` transport mode.
   */
  port?: number

  /**
   * When `true`, a taken transport port rejects with `PortInUseError`
   * instead of falling back to a later port. When omitted, the
   * `PORT_STRICT` environment variable is read (`true` or `1`), then
   * `false`.
   */
  strictPort?: boolean

  /**
   * Version of the MCP server, the fallback `resolveIdentity` takes when no
   * identity source answers one. The resolved `identity.version` is what
   * `McpServer` reports and the startup banner shows.
   *
   * @default 'unknown'
   */
  version?: string

  /**
   * Identity fields set by hand and the detectors to run, passed to the
   * core's `resolveIdentity` at start-up. See {@link IdentityConfig}.
   */
  identity?: IdentityConfig

  /**
   * Feature flags or settings shown in the startup banner.
   *
   * @default {}
   */
  features?: Record<string, string | number | boolean>

  /**
   * Configuration for the standalone HTTP health endpoint.
   * Not used in `stdio` transport mode.
   */
  health?: HealthConfig

  /**
   * Logger configuration forwarded to `@open-tomato/service-logger` `createLogger`.
   * When omitted, sensible defaults are applied (level from `LOG_LEVEL` env var,
   * falls back to `'info'`).
   */
  logger?: LoggerOptions

  /**
   * The core's `errors` option: `onError`, called once per error, and
   * `format`, which turns an error into its response. `throwOnError` is
   * `false` at most: `true` is refused, since the SDK is the only caller of
   * a tool. A tool callback that throws or rejects is reported through the
   * core's `reportError` with this option, and answered with an `isError`
   * result whose text is `<code>: <message>`.
   */
  errors?: Omit<ErrorsConfig, 'throwOnError'> & { readonly throwOnError?: false }

  /**
   * Decides whether an HTTP request may reach an MCP session. It is asked on
   * every HTTP request, whatever the method or path, one that carries an open
   * session's id included. Only an answer of exactly `true` lets the request
   * through; any other answer is refused with `401`. A throw or a rejection
   * answers `500`, and the log gets the error's name only.
   *
   * It reads the request's headers and never its body, which the session
   * reads next. The `stdio` transport and the health server never call it.
   * When omitted, every request is let through.
   *
   * @param req - The incoming request, its body unread.
   * @returns `true`, or a promise of it, to let the request through.
   */
  authorize?: (req: IncomingMessage) => boolean | Promise<boolean>
}

/**
 * Fully resolved MCP configuration after defaults have been applied.
 *
 * This is the shape that `createMCP` works with internally after validating
 * and defaulting the caller-supplied {@link MCPConfig} through the Zod schema
 * in `schema.ts`. All optional fields with defaults are now required.
 */
export interface ResolvedMCPConfig {
  /** @see MCPConfig.serviceId */
  serviceId: string
  /** Started HTTP clients; defaults to `[]` when not provided by the caller. */
  clients: TypedClient<unknown>[]
  /** @see MCPConfig.setup */
  setup: (server: McpServer, ctx: MCPContext) => void | Promise<void>
  /** @see MCPConfig.port — left unset so `resolvePortConfig` can read `PORT`. */
  port?: number
  /** @see MCPConfig.strictPort — left unset so `resolvePortConfig` can read `PORT_STRICT`. */
  strictPort?: boolean
  /** @see MCPConfig.version */
  version: string
  /** @see MCPConfig.identity */
  identity?: IdentityConfig
  /** @see MCPConfig.features */
  features: Record<string, string | number | boolean>
  /** Health endpoint configuration with the path and check defaults applied. */
  health: {
    /** @see HealthConfig.port — left unset so `resolvePortConfig` can read `HEALTH_PORT`. */
    port?: number
    /** @see HealthConfig.strictPort — left unset so `resolvePortConfig` can read `HEALTH_PORT_STRICT`. */
    strictPort?: boolean
    /** @default '/health' */
    path: string
    /** @see HealthConfig.checkTimeoutMs */
    checkTimeoutMs: number
    /** @see HealthConfig.checkCacheMs */
    checkCacheMs: number
  }
  /** @see MCPConfig.logger */
  logger?: LoggerOptions
  /** @see MCPConfig.errors */
  errors?: Omit<ErrorsConfig, 'throwOnError'> & { readonly throwOnError?: false }
  /** @see MCPConfig.authorize */
  authorize?: (req: IncomingMessage) => boolean | Promise<boolean>
}
