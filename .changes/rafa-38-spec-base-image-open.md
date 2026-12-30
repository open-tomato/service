---
plan: rafa-38-spec-base-image-open
title: The base image — `@open-tomato/service-base` with the instance monitor
level: none
---

- service-base: a new base image for every app on the stack, with Bun 1.3.14, a non-root user, a Docker health check and an instance monitor that runs the app's scripts by role, answers `/health`, `/status` and `/metrics` on `MONITOR_PORT`, passes stops on to the service and writes a crash record when a script ends on its own (#38)
