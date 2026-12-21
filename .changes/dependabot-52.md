---
plan: dependabot-52
title: Require express-rate-limit 8.7.6, past a rate-limit bypass advisory
level: patch
package: @open-tomato/service-express
---

- service-express: requires express-rate-limit ^8.7.6 (was ^8.7.3), which fixes GHSA-cppf-2hm6-mrvm, where a polluted Object.prototype could turn rate limiting off
