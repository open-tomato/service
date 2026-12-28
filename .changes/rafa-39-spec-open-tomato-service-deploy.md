---
plan: rafa-39-spec-open-tomato-service
title: First release: check, build-base, build and publish
level: major
package: @open-tomato/service-deploy
---

- command: `service-deploy deploy <tag>` runs the four steps in order and stops at the first that fails; `service-deploy <step>` runs one alone
- check: reports every gap and warning on this machine, in the registry and on the host, each with its fix, and writes nothing
- build-base: builds the pinned base image on the host, and skips when the registry already holds that version
- build: builds the app's image on the host, from the app's repo at the tag, on top of the base
- publish: pushes the base, unless the registry already holds it, and then the app's image
