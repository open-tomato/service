---
plan: rafa-171-spec-deploy-app-tag
title: Deploy on the host from an apps file
level: minor
package: @open-tomato/service-deploy
---

- service-deploy: `service-deploy deploy <app> <tag> --apps-file=<path> --actor=<name>` runs a deploy on the deploy host itself, reading the app's repo from the host's apps file without ssh, and records the actor in the deploy's log (#171)
