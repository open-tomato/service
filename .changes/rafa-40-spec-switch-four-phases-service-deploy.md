---
plan: rafa-40-spec-switch-four-phases
title: service-deploy switches an app to a new version beside the old one, and has a deploy rollback
level: minor
package: @open-tomato/service-deploy
---

- service-deploy: `deploy` ends with a `switch` step: the new version starts in the slot that does not run, and the old one is stopped only once the new one is healthy and the files are renamed (#40)
- service-deploy: `service-deploy switch <tag>` runs that step alone, for a tag whose image is in the registry (#40)
- service-deploy: `service-deploy deploy:rollback` goes back to the version before the one that serves, by the same switch, with no build and no push, and takes no argument (#40)
- service-deploy: a new version that does not get healthy is removed, and the logs of its containers are saved in `deploy-logs/` in the app's folder on the host, where they can hold secrets (#40)
- service-deploy: each deploy writes `deploy-logs/<deploy id>.json` on the host, with its phases, instance names and actor (#40)
- service-deploy: `check` names a leftover `compose.next.yaml`, a `compose.yaml` without a header, containers the folder does not account for, and a `deploy/compose.yaml` at the tag that cannot be filled in, each as a gap (#40)
- service-deploy: `--help` names the five steps and `deploy:rollback`, and no longer says that no command starts a container (#40)
