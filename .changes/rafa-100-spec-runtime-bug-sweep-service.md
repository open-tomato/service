---
plan: rafa-100-spec-runtime-bug-sweep
title: Filtered logger level and client health check fixes
level: patch
package: @open-tomato/service
---

- logger: a filtered logger keeps the `level` of the logger it wraps, for reading and setting (#74)
- health: a client's health check runs only the `check` in its options, never the wrapped SDK's own `check` (#89)
