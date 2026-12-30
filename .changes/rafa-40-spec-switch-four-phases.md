---
plan: rafa-40-spec-switch-four-phases
title: `switch` in four phases, the new version starting beside the old one
level: none
---

- service-deploy: `deploy` now ends with `switch`, also a command of its own, which starts the new version beside the running one, waits until its containers are healthy, renames the Compose files and only then stops the old one; a version that does not get healthy is removed with its logs saved on the host, `deploy:rollback` goes back to the version before by the same switch, `check` reports what would keep a switch from starting, and the package exports `switchVersion`
