---
plan: rafa-87-spec-dependency-check-after-service
title: Dependency and client health checks with readiness
level: minor
package: @open-tomato/service
---

- dependencies: a dependency or HTTP client takes an optional check(signal) and a required flag
- health: createHealthCheck runs the checks with a timeout (2000 ms) and a cache (5000 ms), logging each failure and recovery
- health: HealthReport carries ready, and runtime.checkHealth() answers the readiness report
