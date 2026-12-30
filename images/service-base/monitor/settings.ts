/** What the container runs: the app's HTTP service or its MCP server. */
export type Role = 'serve' | 'mcp';

/** The environment the settings are read from, such as `process.env`. */
export type MonitorEnv = Readonly<Record<string, string | undefined>>;

/** What the monitor runs on, read once at its start. */
export interface Settings {
  readonly role: Role;
  /** The port the monitor's own endpoints listen on, from `MONITOR_PORT`. */
  readonly monitorPort: number;
  /** The port the service answers its health on, from `PORT` or `HEALTH_PORT` by role. */
  readonly servicePort: number;
  /** `INSTANCE_ID`, or `null` when it is not set. */
  readonly instance: string | null;
  /** `DEPLOY_ID`, or `null` when it is not set. */
  readonly deploy: string | null;
  /** `SERVICE_VERSION`, or `null` when it is not set. */
  readonly version: string | null;
}

/** A setting the monitor cannot start on. Its message is one line, written for the operator. */
export class SettingsError extends Error {
  override readonly name = 'SettingsError';
}

const DEFAULT_MONITOR_PORT = 3900;
const MAX_PORT = 65_535;

/** Where each role's service listens for a health check: the variable that names the port, and the port without it. */
const SERVICE_PORTS: Readonly<Record<Role, { readonly variable: string; readonly fallback: number }>> = {
  serve: { variable: 'PORT', fallback: 3000 },
  mcp: { variable: 'HEALTH_PORT', fallback: 3001 },
};

function isRole(value: string | undefined): value is Role {
  return value === 'serve' || value === 'mcp';
}

/** The whole number from 1 to 65535 that `raw` holds, or `undefined`. */
function parsePort(raw: string): number | undefined {
  const port = Number(raw);
  return Number.isInteger(port) && port >= 1 && port <= MAX_PORT
    ? port
    : undefined;
}

/** The trimmed value of `raw`, or `null` when nothing is left of it. */
function readIdentity(raw: string | undefined): string | null {
  return raw?.trim() || null;
}

/**
 * Reads the port of the monitor's own endpoints.
 *
 * @param env - The environment to read `MONITOR_PORT` from.
 * @returns The port, 3900 when the variable is unset or empty.
 * @throws {SettingsError} If the variable is not a whole number from 1 to 65535.
 */
export function readMonitorPort(env: MonitorEnv): number {
  const raw = env.MONITOR_PORT;
  if (raw === undefined || raw === '') return DEFAULT_MONITOR_PORT;
  const port = parsePort(raw);
  if (port === undefined) {
    throw new SettingsError(`MONITOR_PORT must be a whole number from 1 to ${MAX_PORT}, got ${JSON.stringify(raw)}`);
  }
  return port;
}

/**
 * Reads everything the monitor runs on.
 *
 * @param role - The role from the command line, unchecked.
 * @param env - The environment to read the variables from.
 * @returns The settings, each value checked or defaulted.
 * @throws {SettingsError} If the role is neither `serve` nor `mcp`, or `MONITOR_PORT` is not a port.
 */
export function readSettings(role: string | undefined, env: MonitorEnv): Settings {
  if (!isRole(role)) {
    const given = role === undefined
      ? 'no role'
      : JSON.stringify(role);
    throw new SettingsError(`usage: service-monitor <serve|mcp>, got ${given}`);
  }
  const { variable, fallback } = SERVICE_PORTS[role];
  return {
    role,
    monitorPort: readMonitorPort(env),
    servicePort: parsePort(env[variable] ?? '') ?? fallback,
    instance: readIdentity(env.INSTANCE_ID),
    deploy: readIdentity(env.DEPLOY_ID),
    version: readIdentity(env.SERVICE_VERSION),
  };
}
