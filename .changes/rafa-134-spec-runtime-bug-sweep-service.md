---
plan: rafa-134-spec-runtime-bug-sweep
title: A client no longer shows its SDK's own check and required
level: patch
package: @open-tomato/service
---

- service: `TypedClient<T>` leaves an SDK's own `check` and `required` out, as the client does at run time, so an unguarded `client.check(signal)` no longer compiles; only a client over an SDK with its own `check` or `required` changes, `clients.get` leaves the two names out for it as well, and the SDK's own method is called on the SDK itself (#112)
