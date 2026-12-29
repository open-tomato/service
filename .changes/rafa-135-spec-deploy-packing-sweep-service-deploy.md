---
plan: rafa-135-spec-deploy-packing-sweep
title: service-deploy checks a private app's tag with the token alone
level: patch
package: "@open-tomato/service-deploy"
---

- service-deploy: `check` looks the tag up with `GIT_AUTH_TOKEN` when it is set, so a private app repo needs no login stored in git on the operator's machine; stored logins are then not used, and a token the remote refuses is a `tag-on-remote` gap (#125)
- service-deploy: an app whose `package.json` name ends in `-` is refused before any command runs, with a fix that says how the name must close; before, it failed at its build, since Docker takes no such image name (#125)
- service-deploy: `build` and `build-base` name the full tag ref, `refs/tags/<tag>`, so a branch with the same name as the tag is no longer built in its place (#125)
