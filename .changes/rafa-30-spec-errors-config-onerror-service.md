---
plan: rafa-30-spec-errors-config-onerror-service
title: Errors config, onError and escalation
level: minor
package: @open-tomato/service
---

- service: Added `reportError`, one rule every adapter uses for an error: it formats the error, calls `errors.onError` once, writes one log line, and absorbs or escalates the error as configured. `BaseServiceConfigSchema` accepts an optional `errors` option (`onError`, `format`, `throwOnError`), validated by the newly exported `ErrorsConfigSchema`. The new `isEscalated(error)` tells whether an error was escalated, and an `AppError` exposes it as its `escalated` property, which is never written to JSON.
