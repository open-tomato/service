---
plan: rafa-87-spec-dependency-check-after-service-express
title: Readiness and liveness routes
level: minor
package: @open-tomato/service-express
---

- health: GET /health/ready runs the dependency and client checks and answers 503 when not ready
- health: GET /health/live answers whether the process is up
- config: a health config takes checkTimeoutMs and checkCacheMs
