# Changelog

## 1.0.0 — 2026-12-30, The base image of every app, with its instance monitor
<!-- rafa:fragments rafa-38-spec-base-image-open-service-base -->

- service-base: the base image on `oven/bun:1.3.14-slim`, with a non-root `bun` user, `/app` as the work folder and an empty `/app/data` (#38)
- service-base: the instance monitor as the image's command: `serve` runs `db:migrate` and then `serve`, and `mcp` runs `mcp` and never migrates (#38)
- service-base: the monitor's endpoints on `MONITOR_PORT`, 3900 by default: `/health`, `/status` and `/metrics` (#38)
- service-base: a crash record, one JSON line on stderr with the phase, the exit code or signal and the last 50 stderr lines, when a script ends on its own (#38)
- service-base: a `service-health` Docker health check, and `SIGTERM` and `SIGINT` passed on to the running service, which drains before it ends (#38)
