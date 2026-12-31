---
plan: fix-165-166-overlapping-starts-and-stops
title: The last call wins when a start and a stop overlap
package: @open-tomato/service
level: patch
---

- dependency: a `stop()` that comes while `start()` still runs now wins. The dependency stays `stopped`, what the start opens later is closed with one more `onStop`, and that `start()` rejects. It read `running` before, although it had been stopped, so a restart that overlapped a failing start left it out of the next start, and a restart by the health poll could leave a connection open after the service stopped. When a newer `start()` has followed the stop, that one answers for the status (#165)
- dependency: a `start()` that comes while `onStop` still runs waits for it, for at most 10 seconds, before it calls `onStart`. Both hooks ran at once before, so the close could end after the start and leave an open dependency reading `stopped`. A close that ends after those 10 seconds turns the dependency to `error`, so a health poll starts it again
- runtime: `stop()` after a failed start also stops a dependency whose restart is still in its `start()`. It was left out before, and ran on in a stopped service (#165)
- runtime: `ensureStarted()` begins no new start while a `stop()` waits for the one in progress; it rejects with "is stopping". A start retried at once from the rejection of the last one outlived the stop before, and the service ran on (#166)
