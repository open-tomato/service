---
plan: fix-stop-limits-start-wait
title: A stop no longer waits forever on a start that hangs
package: @open-tomato/service
level: patch
---

- runtime: `stop()` waits at most `stopTimeoutMs` for a dependency's `start()` that hangs, then stops what had started and reports the hanging one in `timedOut`. It waited without a limit before, so a connection that hung during the start blocked the shutdown. The `ensureStarted()` calls that waited reject, a connection that opens later is closed at once, and a new `ensureStarted()` rejects until the hanging `start()` settles
