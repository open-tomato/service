---
plan: rafa-99-spec-refresh-bun-lock
title: Refresh bun.lock to clear the transitive advisories
level: patch
---

- dependencies: The lockfile now resolves patched releases of hono, @hono/node-server, cross-spawn, vite and semver, clearing 13 of the 16 `bun audit` advisories, every runtime one among them.
- deps: The MCP SDK's runtime dependencies move to hono 4.13.16, @hono/node-server 2.1.6 and cross-spawn 7.1.1.
