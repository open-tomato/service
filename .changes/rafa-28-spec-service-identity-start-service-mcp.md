---
plan: rafa-28-spec-service-identity-start-service-mcp
title: Service identity at start-up
level: minor
package: @open-tomato/service-mcp
---

- service-mcp: `createMCP` accepts an optional `identity`, resolves it at start-up, binds `instanceId` on every log line, reports `identity.version` to `McpServer`, and shows the identity on the start-up line, the health body, the setup context and the address `ready()` resolves; the package exports a ready `git` detector and its `gitRunner`.
