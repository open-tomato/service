---
plan: rafa-148-spec-tag-lookup-refuses
title: service-deploy refuses a redirected tag lookup when the token is set
level: patch
package: @open-tomato/service-deploy
---

- service-deploy: a renamed repo whose old URL still redirects now stops at `check` until `package.json` names the new URL (#139)
