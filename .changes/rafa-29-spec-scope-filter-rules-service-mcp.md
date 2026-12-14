---
plan: rafa-29-spec-scope-filter-rules-service-mcp
title: Scope filter rules, channels and error text
level: minor
package: @open-tomato/service-mcp
---

- service-mcp: `createMCP` accepts logger `channels` and `filter`, leaves `destination` unset when channels are given, and refuses a `stdout` channel on stdio with a `TypeError`.
