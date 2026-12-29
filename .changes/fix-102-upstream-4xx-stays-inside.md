---
plan: fix-102-upstream-4xx-stays-inside
title: A peer's 4xx no longer reaches the caller
package: @open-tomato/service
level: minor
---

- errors: a 4xx thrown by a method of a `createHttpClient` client, a `ZodError` included, answers a generic 502 `BAD_GATEWAY`, where it answered with the peer's status and message; it is logged at `error` and `onError` sees status 502. An `AppError` keeps its status. To answer a missing item with a 404, return `undefined` from the method and throw a `NotFoundError` in the route or tool (#102)
- errors: a 4xx error marked `expose: false` keeps its status and answers with the status's generic code and message, so the 404 of a file Express cannot send no longer carries its path (#102)
