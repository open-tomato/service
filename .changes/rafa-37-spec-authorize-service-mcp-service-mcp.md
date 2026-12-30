---
plan: rafa-37-spec-authorize-service-mcp
title: service-mcp can check each HTTP caller with an authorize option
level: minor
package: @open-tomato/service-mcp
---

- service-mcp: `createMCP` takes an `authorize` check that decides which HTTP requests reach the server, and a refused caller gets `401` (#37)
