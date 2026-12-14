---
plan: rafa-71-spec-environment-resolves-node
title: Environment resolves NODE_ENV after the detectors
level: minor
---

- service: `resolveIdentity` now reads `NODE_ENV` after the identity detectors, so a detected environment such as Vercel's `VERCEL_ENV=preview` wins over `NODE_ENV=production`; `SERVICE_ENV` still overrides every detector.
