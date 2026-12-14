---
plan: rafa-29-spec-scope-filter-rules
title: Scope filter rules, channels and error text
level: minor
---

- service: Logger scopes can carry their own filter rules: `scoped` and `inDomain` take an optional `{ filter }` that hides, redacts, masks or truncates fields and message text, stacked onto children that cannot undo them, with the engine exported as `compileFilter`, `stackFilters`, `applyFilter`, `applyToMessage`, `withFilter`, `explainFilter` and `REDACTED`; `createConsoleLogger` takes a `filter` option; `ENTRY_AT_FIELD` names the `entryAt` field; `requestHeaderFilter` and `RequestLogConfigSchema`, with an optional `requestLog` in `BaseServiceConfigSchema`, keep only allowed request headers and always redact credentials; and `AppError.toString()` returns name, message and code without details.
- service-logger: `createLogger` accepts `channels` to write each record to several streams at once, each with its own format and level, and a root `filter` whose rules reach every record and child, `err` included; logged errors carry their own `toString()` text on every link of the cause chain; terminal lines draw that text and end with `+Nms` measured from `entryAt`; and the Node entry exports the `terminal` and `json` decorators and the `Decorator` and `LogChannel` types.
- service-mcp: `createMCP` accepts logger `channels` and `filter`, leaves `destination` unset when channels are given, and refuses a `stdout` channel on stdio with a `TypeError`.
