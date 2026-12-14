---
plan: rafa-29-spec-scope-filter-rules-service
title: Scope filter rules, channels and error text
level: minor
package: @open-tomato/service
---

- service: Logger scopes can carry their own filter rules: `scoped` and `inDomain` take an optional `{ filter }` that hides, redacts, masks or truncates fields and message text, stacked onto children that cannot undo them, with the engine exported as `compileFilter`, `stackFilters`, `applyFilter`, `applyToMessage`, `withFilter`, `explainFilter` and `REDACTED`; `createConsoleLogger` takes a `filter` option; `ENTRY_AT_FIELD` names the `entryAt` field; `requestHeaderFilter` and `RequestLogConfigSchema`, with an optional `requestLog` in `BaseServiceConfigSchema`, keep only allowed request headers and always redact credentials; and `AppError.toString()` returns name, message and code without details.
