---
plan: fix-161-restart-before-start
title: A dependency restarted after a failed start no longer blocks the runtime
package: @open-tomato/service
level: patch
---

- runtime: a dependency restarted with `restartDependency` while the runtime is not running counts as started, so the next `ensureStarted()`, or the readiness poll after a failed start, starts the rest and the service turns ready. Every later start failed with "Cannot start a dependency that is already running" before, and the service stayed unready with its database back (#161)
