---
plan: rafa-30-spec-errors-config-onerror-service-mcp
title: Errors config, onError and escalation
level: minor
package: @open-tomato/service-mcp
---

- service-mcp: `createMCP` accepts an `errors` option (`onError`, `format`). It refuses `errors.throwOnError: true` at start-up with a message explaining why, and the docs describe this refusal.
