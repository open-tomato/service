---
plan: rafa-135-spec-deploy-packing-sweep
title: Deploy and packing sweep — private repos, bin targets, a fresh core and hono
level: none
---

- service-deploy: `check` looks a private app's tag up with `GIT_AUTH_TOKEN` alone and names a refused token as a gap, an app name ending in a hyphen is refused before any command runs, and both builds take the full tag ref, so a branch with the tag's name is no longer built in its place (#125)
- dependencies: the lockfile resolves `hono` 4.13.28, which clears the last runtime advisory `bun audit` listed (#118)
