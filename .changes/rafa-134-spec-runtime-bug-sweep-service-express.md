---
plan: rafa-134-spec-runtime-bug-sweep
title: An uncaught exception during a shutdown exits 1
level: patch
package: @open-tomato/service-express
---

- service-express: an uncaught exception while a `SIGTERM` or `SIGINT` shutdown is under way makes the process exit 1 once the shutdown is done, where it used to exit 0 (#114)
