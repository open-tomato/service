---
plan: rafa-100-spec-runtime-bug-sweep
title: Crash exit code, late error logging and rate limiter start-up fixes
level: patch
package: @open-tomato/service-express
---

- shutdown: an uncaught exception logs its stack and exits 1 after the graceful shutdown, not 0 (#96)
- errors: an error raised after the response has started is logged once (#77)
- middleware: start-up no longer prints a rate limiter deprecation warning (#97)
