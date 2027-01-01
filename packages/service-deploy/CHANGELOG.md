# Changelog

## 1.2.0 — 2027-01-01, Deploy on the host from an apps file
<!-- rafa:fragments rafa-171-spec-deploy-app-tag-service-deploy -->

- service-deploy: `service-deploy deploy <app> <tag> --apps-file=<path> --actor=<name>` runs a deploy on the deploy host itself, reading the app's repo from the host's apps file without ssh, and records the actor in the deploy's log (#171)

## 1.1.1 — 2026-12-30, The template check asks for the instance label, and verify gives each container its own fresh start
<!-- rafa:fragments fix-151-deploy-switch-followups -->

- check: a `deploy/compose.yaml` without the label `open-tomato.instance` is refused. It passed before, and then one container without the label made the whole container listing unusable, so the deploy failed at `verify` and left its new containers running (#151)
- verify: each container that reaches 3 restarts is removed and started anew once, so the second container of a service that the host's override scales gets its own fresh start. It failed at once before when another container of its service had been started anew (#151)

## 1.1.0 — 2026-12-30, service-deploy checks a private app's tag with the token alone; service-deploy refuses a redirected tag lookup when the token is set; service-deploy switches an app to a new version beside the old one, and has a deploy rollback
<!-- rafa:fragments rafa-135-spec-deploy-packing-sweep-service-deploy rafa-148-spec-tag-lookup-refuses-service-deploy rafa-40-spec-switch-four-phases-service-deploy -->

- service-deploy: `check` looks the tag up with `GIT_AUTH_TOKEN` when it is set, so a private app repo needs no login stored in git on the operator's machine; stored logins are then not used, and a token the remote refuses is a `tag-on-remote` gap (#125)
- service-deploy: an app whose `package.json` name ends in `-` is refused before any command runs, with a fix that says how the name must close; before, it failed at its build, since Docker takes no such image name (#125)
- service-deploy: `build` and `build-base` name the full tag ref, `refs/tags/<tag>`, so a branch with the same name as the tag is no longer built in its place (#125)
- service-deploy: a renamed repo whose old URL still redirects now stops at `check` until `package.json` names the new URL (#139)
- service-deploy: `deploy` ends with a `switch` step: the new version starts in the slot that does not run, and the old one is stopped only once the new one is healthy and the files are renamed (#40)
- service-deploy: `service-deploy switch <tag>` runs that step alone, for a tag whose image is in the registry (#40)
- service-deploy: `service-deploy deploy:rollback` goes back to the version before the one that serves, by the same switch, with no build and no push, and takes no argument (#40)
- service-deploy: a new version that does not get healthy is removed, and the logs of its containers are saved in `deploy-logs/` in the app's folder on the host, where they can hold secrets (#40)
- service-deploy: each deploy writes `deploy-logs/<deploy id>.json` on the host, with its phases, instance names and actor (#40)
- service-deploy: `check` names a leftover `compose.next.yaml`, a `compose.yaml` without a header, containers the folder does not account for, and a `deploy/compose.yaml` at the tag that cannot be filled in, each as a gap (#40)
- service-deploy: `--help` names the five steps and `deploy:rollback`, and no longer says that no command starts a container (#40)

## 1.0.0 — 2026-12-28, First release: check, build-base, build and publish
<!-- rafa:fragments rafa-39-spec-open-tomato-service-deploy -->

- command: `service-deploy deploy <tag>` runs the four steps in order and stops at the first that fails; `service-deploy <step>` runs one alone
- check: reports every gap and warning on this machine, in the registry and on the host, each with its fix, and writes nothing
- build-base: builds the pinned base image on the host, and skips when the registry already holds that version
- build: builds the app's image on the host, from the app's repo at the tag, on top of the base
- publish: pushes the base, unless the registry already holds it, and then the app's image
