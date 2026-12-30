---
plan: rafa-37-spec-authorize-service-mcp
title: `authorize` for service-mcp's HTTP mode
level: none
---

- service-mcp: `createMCP` takes an optional `authorize` check, asked on every HTTP request before it can open or reach a session; a refused request gets `401`, and a check that fails gets `500`
