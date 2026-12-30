---
plan: fix-log-filter-across-core-copies
title: Log filters stack across copies of the core
package: @open-tomato/service
level: patch
---

- log filter: a filter added to a logger that another copy of the core filtered runs after that logger's own rules, as in Next.js, where `instrumentation.ts` and the routes each load a copy. It ran before them, so a `scoped` or `inDomain` filter could rewrite the text a root rule redacts and leave a secret in the log. Both copies need this version or later
