---
plan: rafa-100-spec-runtime-bug-sweep
title: Runtime bug sweep — five fixes in the core and service-express
level: patch
---

- logger: a logger from `scoped` or `inDomain` with a filter keeps the `level` of the logger it wraps, for reading and setting
- http-client: a client's health check never reaches the wrapped SDK's own `check`, and `required` is read only from the client's options
- service-express: an uncaught exception is logged with its stack and exits 1 after the graceful shutdown, an error raised after the response has started is logged once and passed to `errors.onError`, and start-up no longer prints the `express-rate-limit` default-export deprecation warning
