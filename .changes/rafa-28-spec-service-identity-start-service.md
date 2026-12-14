---
plan: rafa-28-spec-service-identity-start-service
title: Service identity at start-up
level: minor
package: @open-tomato/service
---

- service: Add `resolveIdentity`, which resolves a frozen service identity (version, revision, deployId, instanceId, environment) from config, the `SERVICE_*` variables, opt-in detectors run concurrently and merged in list order, and a fallback; `BaseServiceConfigSchema` accepts an optional `identity`, the new `@open-tomato/service/detectors` entry ships `vercel`, `kubernetes` and `gitDetector(run)`, the start-up line and `controlStatus` carry the identity, and integer-like dependency or client keys such as `1` are now refused.
