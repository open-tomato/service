---
plan: rafa-171-spec-deploy-app-tag
title: `deploy <app> <tag>` run on the deploy host itself
package: @open-tomato/service-deploy
level: minor
---

- service-deploy: `service-deploy deploy <app> <tag> --apps-file=<path> --actor=<name>` deploys an app on the deploy host itself, without ssh or sftp. It reads the app's repo from the host's apps file, which only its owner may write, fetches the tag into a temporary folder that it removes at the end, and records the actor in the deploy's log. `deploy` in code takes `onHost` for the same, a command given to the runner can name its folder with `cwd`, and an unknown flag on `deploy` now exits with 2 instead of being read as a tag
