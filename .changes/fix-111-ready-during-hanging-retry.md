---
plan: fix-111-ready-during-hanging-retry
title: A hanging start retry no longer turns the service ready
package: @open-tomato/service
level: patch
---

- health: after a failed start, `runtime.checkHealth()` is not ready until a start succeeds, and it and `createHealthCheck` report an entry as `error` while the retry of its failed start is still running, so the ready route stays 503 when a database hangs instead of refusing the connection; a first start and a planned restart still count as ready (#111)
