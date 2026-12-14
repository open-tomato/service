---
plan: rafa-31-spec-request-trail-express-service-express
title: Request trail for Express
level: minor
package: @open-tomato/service-express
---

- service-express: Every request now leaves a readable trail. An entry line, `<METHOD> <path> received`, is logged at `info` the moment it arrives, with the IP, user agent, the headers kept by the new `requestLog` config (`allow`, `deny`, `prefixes`; credentials always `[redacted]`) and the query string's keys only. Route and error-handler lines carry the request's `traceId` and `entryAt`, drawn as `+Nms` in the terminal. The closing `request completed` line is slimmed to `req { method, url }`, `res { statusCode }` and `responseTime`, and malformed bodies and rate-limited (429) requests are now logged.
