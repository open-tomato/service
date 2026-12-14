---
plan: rafa-30-spec-errors-config-onerror-service-express
title: Errors config, onError and escalation
level: minor
package: @open-tomato/service-express
---

- service-express: `createService` accepts an `errors` option. The error handler now reports through the core's `reportError`: it calls `errors.onError` with the HTTP context, logs `{ err, status, code }`, and with `throwOnError: true` passes the same error object to the next error middleware. `formatError` is now an alias of `errors.format`, which wins when both are set. A request that answers 5xx now closes with an `info` `request completed` record without `err`, so the handler's line is the only one carrying the error.
