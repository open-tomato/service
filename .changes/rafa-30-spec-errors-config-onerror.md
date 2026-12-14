---
plan: rafa-30-spec-errors-config-onerror
title: Errors config, onError and escalation
level: minor
---

- service: Added `reportError`, one rule every adapter uses for an error: it formats the error, calls `errors.onError` once, writes one log line, and absorbs or escalates the error as configured. `BaseServiceConfigSchema` accepts an optional `errors` option (`onError`, `format`, `throwOnError`), validated by the newly exported `ErrorsConfigSchema`. The new `isEscalated(error)` tells whether an error was escalated, and an `AppError` exposes it as its `escalated` property, which is never written to JSON.
- service-express: `createService` accepts an `errors` option. The error handler now reports through the core's `reportError`: it calls `errors.onError` with the HTTP context, logs `{ err, status, code }`, and with `throwOnError: true` passes the same error object to the next error middleware. `formatError` is now an alias of `errors.format`, which wins when both are set. A request that answers 5xx now closes with an `info` `request completed` record without `err`, so the handler's line is the only one carrying the error.
- service-mcp: `createMCP` accepts an `errors` option (`onError`, `format`). It refuses `errors.throwOnError: true` at start-up with a message explaining why, and the docs describe this refusal.
