---
plan: rafa-29-spec-scope-filter-rules-service-logger
title: Scope filter rules, channels and error text
level: minor
package: @open-tomato/service-logger
---

- service-logger: `createLogger` accepts `channels` to write each record to several streams at once, each with its own format and level, and a root `filter` whose rules reach every record and child, `err` included; logged errors carry their own `toString()` text on every link of the cause chain; terminal lines draw that text and end with `+Nms` measured from `entryAt`; and the Node entry exports the `terminal` and `json` decorators and the `Decorator` and `LogChannel` types.
