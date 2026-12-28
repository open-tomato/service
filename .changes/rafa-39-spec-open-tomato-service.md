---
plan: rafa-39-spec-open-tomato-service
title: `@open-tomato/service-deploy`, the deploy command and its first four steps
level: none
---

- service-deploy: new package `@open-tomato/service-deploy`, whose `service-deploy` command runs `check`, `build-base`, `build` and `publish`, alone or as one `deploy <tag>`, prints each step's record, and stops at the first failed step
