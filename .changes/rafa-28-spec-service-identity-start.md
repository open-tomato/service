---
plan: rafa-28-spec-service-identity-start
title: Service identity at start-up
level: minor
---

- service: Add `resolveIdentity`, which resolves a frozen service identity (version, revision, deployId, instanceId, environment) from config, the `SERVICE_*` variables, opt-in detectors run concurrently and merged in list order, and a fallback; `BaseServiceConfigSchema` accepts an optional `identity`, the new `@open-tomato/service/detectors` entry ships `vercel`, `kubernetes` and `gitDetector(run)`, the start-up line and `controlStatus` carry the identity, and integer-like dependency or client keys such as `1` are now refused.
- service-logger: The start-up banner draws revision, deployId, instanceId and environment right after version.
- service-express: `createService` accepts optional `version` and `identity`, resolves the identity at start-up, binds `instanceId` on every log line, exposes it on `ctx.identity` and the returned handle, and returns it from `GET /_control/status`; the package exports a ready `git` detector and its `gitRunner`.
- service-mcp: `createMCP` accepts an optional `identity`, resolves it at start-up, binds `instanceId` on every log line, reports `identity.version` to `McpServer`, and shows the identity on the start-up line, the health body, the setup context and the address `ready()` resolves; the package exports a ready `git` detector and its `gitRunner`.
