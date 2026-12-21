---
plan: rafa-87-spec-dependency-check-after
title: Dependency checks after the start — readiness and liveness
level: none
---

- @open-tomato/service: Dependencies and HTTP clients take an optional `check(signal)` and a `required` flag; the health report gains `ready`, which a failing required entry turns off while the service stays live; the new `createHealthCheck` runner runs checks with a timeout, shares and caches runs, logs a check's failure and recovery, and retries a failed dependency's start; `createRuntime` takes `health: { checkTimeoutMs, checkCacheMs }` and adds `runtime.checkHealth()`, and `runtime.health()` reports not ready while stopping or stopped.
- service-express: Express services answer `GET /health/ready` (runs the checks; 200 or 503 with the report, `Cache-Control: no-store`) and `GET /health/live`, configured by a new `health: { checkTimeoutMs, checkCacheMs }` option (defaults 2000 and 5000 ms); `/health` answers as before.
- service-mcp: MCP's health server serves `<health.path>/ready`, which runs the clients' checks, and `<health.path>/live`, with `checkTimeoutMs` and `checkCacheMs` added to the `health` config; the existing path answers as before.
