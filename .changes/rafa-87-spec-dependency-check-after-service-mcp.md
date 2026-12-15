---
plan: rafa-87-spec-dependency-check-after-service-mcp
title: Readiness and liveness routes on the HTTP health server
level: minor
package: @open-tomato/service-mcp
---

- health: the health server serves /ready, which runs the checks and answers 503 when not ready
- health: the health server serves /live, which answers whether the process is up
- config: the health config takes checkTimeoutMs and checkCacheMs
