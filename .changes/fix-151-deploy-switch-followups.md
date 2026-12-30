---
plan: fix-151-deploy-switch-followups
title: The template check asks for the instance label, and verify gives each container its own fresh start
package: @open-tomato/service-deploy
level: patch
---

- check: a `deploy/compose.yaml` without the label `open-tomato.instance` is refused. It passed before, and then one container without the label made the whole container listing unusable, so the deploy failed at `verify` and left its new containers running (#151)
- verify: each container that reaches 3 restarts is removed and started anew once, so the second container of a service that the host's override scales gets its own fresh start. It failed at once before when another container of its service had been started anew (#151)
