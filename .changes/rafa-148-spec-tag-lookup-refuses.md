---
plan: rafa-148-spec-tag-lookup-refuses
title: The tag lookup sends GIT_AUTH_TOKEN to the app's own server only
level: none
---

- service-deploy: with `GIT_AUTH_TOKEN` set, `check` refuses redirects when it looks up the tag, so the token reaches only the server named in `package.json`; a renamed repo whose old URL still redirects now stops at `check` until `package.json` names the new URL
