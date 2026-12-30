---
plan: fix-137-open-breaker-answers-503
title: An open breaker answers 503 in Next.js
package: @open-tomato/service
level: patch
---

- errors: `instanceof CircuitOpenError` holds for an error made by another copy of the core, so an open breaker answers 503 `SERVICE_UNAVAILABLE` in a Next.js app with an eager start, where it answered 500 (#137)
- errors: `isEscalated` and `AppError.escalated` read a mark made by another copy of the core, so `onRequestError` in a Next.js `instrumentation.ts` can tell an error a route escalated (#137)
