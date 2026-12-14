---
plan: rafa-32-spec-tool-calls-mcp-service-mcp
title: Tool calls for MCP
level: minor
package: @open-tomato/service-mcp
---

- service-mcp: Every tool registered in `setup` is now instrumented: each call gets its own trace id (and the session id over HTTP), an entry line and a closing `→ ok`, `→ isError` or `→ error` line with its duration; a tool's throw is reported through `errors.onError` and answered as `<code>: <message>`, with 5xx text hidden; and the new `ctx.logFor(extra)` returns the running call's logger, falling back to `ctx.logger` outside a call.
