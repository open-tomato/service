---
plan: rafa-28-spec-service-identity-start-service-express
title: Service identity at start-up
level: minor
package: @open-tomato/service-express
---

- service-express: `createService` accepts optional `version` and `identity`, resolves the identity at start-up, binds `instanceId` on every log line, exposes it on `ctx.identity` and the returned handle, and returns it from `GET /_control/status`; the package exports a ready `git` detector and its `gitRunner`.
