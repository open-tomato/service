# Architecture

The stack has two layers. The core, `@open-tomato/service`, defines how a
service behaves: its dependencies and their lifecycle, its clients to other
services, and how it retries and stops calling a failing peer. An adapter
binds the core to one framework, so a service written on an adapter is
configuration plus the wiring of its endpoints.

The dependency direction is fixed. An adapter depends on the core, and the
core depends on no adapter and no framework. The goal is a core that also
runs where a long-lived Node process does not exist, such as a serverless
function or an edge runtime.

## Where each concern lives

This table shows each concern's home today and where it is moving.

| Concern | Today | Target |
|---|---|---|
| Dependency lifecycle: start, stop, pause, resume | core, `createDependency` | core |
| Service runtime: start in order, stop in reverse | core `createRuntime`; the Express adapter still runs its own loop | core `createRuntime`, used by every adapter |
| Health aggregation | core `aggregateHealth`, used by the `/health/ready` route of Express and MCP; each adapter's `/health` keeps its own 2.x rule | the core function, used by every adapter's routes |
| Control operations: status, pause, resume, restart | core functions; the Express adapter still runs its own | core; the HTTP routes stay in the adapter |
| Typed HTTP clients | core, `createHttpClient`, named by the caller | core |
| Retry with exponential backoff | core, `withRetry` exported | core |
| Circuit breaker | core, `CircuitBreaker` exported | core |
| Logging | core takes an injected `Logger`, console by default | core |
| Log filter rules and channels | core engine `packages/service/src/log-filter.ts`, with `service-logger` holding the root filter and channels; Express request logs are wired through `requestHeaderFilter` | core engine; `service-logger` root filter and channels; the Express adapter wires `requestHeaderFilter` into its request logs |
| Errors | core classes, `toErrorResponse` and `reportError`, which absorbs or escalates an error and writes its one line; the Express handler is its reporting layer and answers with them, its control routes still answer `{ error }`; the MCP adapter reports a tool's throw through `reportError` too, in the wrapper `instrumentServer` puts on each tool | core decides and reports; each adapter maps them onto its transport |
| Config contracts | core `BaseServiceConfigSchema`; each adapter still has its own schema | the base schema, extended by each adapter |
| Identity | core `resolveIdentity` and the detectors in `packages/service/src/detectors`; the Node git runners in `packages/service-express/src/git.ts` and `packages/service-mcp/src/git.ts` | core resolves and runs the detectors; each adapter keeps its own git runner, since the core starts no process |
| OpenAPI | not built | core describes the routes, adapters render the document |
| Deploy | the records and the deploy ID in `packages/service-deploy/src/records.ts`, the input checks and image names in `packages/service-deploy/src/input.ts`, the process runner in `packages/service-deploy/src/runner.ts`, the `docker`, `ssh`, `sftp` and `git` commands in `packages/service-deploy/src/commands.ts`, the checks of the host and of the operator's machine in `packages/service-deploy/src/checks`, the `check`, `build-base`, `build`, `publish` and `switch` steps in `packages/service-deploy/src/steps`, the phases of `switch` and what they read and write on the host in `packages/service-deploy/src/switch`, the header and the blanks of the Compose files in `packages/service-deploy/src/host-file.ts`, the deploy that runs them in order in `packages/service-deploy/src/deploy.ts`, the rollback to the version before in `packages/service-deploy/src/rollback.ts` and the `service-deploy` command in `packages/service-deploy/src/main.ts`, started by `packages/service-deploy/src/cli.ts` | `service-deploy`: the steps and the `service-deploy` command |
| Instance monitor | the settings it starts on, the copy of its children's output, the health checks of the service, the endpoints that show them, the supervisor that runs the children, passes a stop on and records a crash, and the entries of the two commands, in `images/service-base/monitor/`; the commands `service-monitor` and `service-health` are shell files beside that folder | `images/service-base`: the base image, and the monitor that starts the service, watches it and answers for it on a port of its own |

`service-deploy` is neither the core nor an adapter. It runs outside an app's
image, on the machine that starts the deploy, so it depends on no other
package here and none depends on it.

`images/service-base` is the image an app's image starts from, so it is
neither of the two either. Its monitor runs beside the service as its parent
process, as TypeScript run by Bun, and imports only `node:` modules and its own
files: the image holds no `@open-tomato` package, since the app's lockfile
picks their versions. The two adapters are `devDependencies`, for its tests.
It is a workspace package with a version and a tag, and has no build.

## Keeping the core portable

The core's sources (`packages/service/src`, tests aside) use web-standard
globals only, so the core can run where Node does not. Two gates hold that
line:

- **lint** rejects an import of a Node built-in (`node:*` or a bare name
  such as `fs`), pino or `service-logger`, and a read of a Node-only global
  such as `process` or `Buffer`. Environment variables go through
  `readEnv()`, which reads `globalThis.process` only where it exists.
- **check-types** also compiles the sources with `tsconfig.build.json`,
  which has no Node types and the `ES2023` and `WebWorker` libraries, so
  the same code fails to type-check.

The core's one dependency is zod, for the base config schema, and zod has
no Node-only code.

There is no runtime check. vitest's `edge-runtime` environment keeps Node's
`process`, `Buffer`, `require` and `setImmediate` in place, so a test run
there passes code that reads them.

## Framework fit

- **NestJS.** Once the runtime is in the core, a Nest module maps start and
  stop onto `onModuleInit` and `onApplicationShutdown`, and exposes the
  dependencies and clients as providers. A `service-nest` adapter is
  planned after that.
- **Next.js.** Retry, the circuit breaker, typed clients and the contracts
  work in route handlers. Under the Node runtime, `instrumentation.ts` can
  start the dependencies at boot, as the example's `register()` does. A
  route awaits `ensureStarted()` regardless, since a cold function can run a
  route before `register()` resolves; without the boot start, the first route
  starts them on first use. Breaker state lives per instance. The edge
  runtime needs the core free of Node-only modules, which the injected logger
  and the portability guard provide.

## Known limits

The MCP adapter is on `@modelcontextprotocol/sdk` 1.x. The SDK's 2.x line is
split into separate server, Node and Express packages; moving to it is
planned.
