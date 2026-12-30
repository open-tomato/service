---
plan: fix-stop-cancels-start-retry
title: A service stopped after a failed start stays stopped
package: @open-tomato/service
level: patch
---

- runtime: `stop()` after a failed start now moves the runtime to `stopped`, so a later readiness poll no longer retries the start and brings the service back up. It also stops a dependency restarted with `restartDependency` since that start. The runtime stayed `idle` before, and the next poll opened its connections again. `ensureStarted()` still starts a stopped runtime
