---
plan: rafa-134-spec-runtime-bug-sweep
title: Runtime bug sweep — crash exit code, client type and a flaky port test
level: none
---

- service-express: An uncaught exception during a `SIGTERM` or `SIGINT` shutdown now makes the process exit 1 once the shutdown is done, instead of 0 (#114)
- service: `TypedClient<T>` no longer shows an SDK's own `check` and `required`, so an unguarded `client.check(signal)` over such an SDK stops compiling; clients over other SDKs are unchanged (#112)
