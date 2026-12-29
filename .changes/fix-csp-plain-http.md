---
plan: fix-csp-plain-http
title: Plain http responses leave out upgrade-insecure-requests
level: patch
package: @open-tomato/service-express
---

- middleware: a response to a plain http client leaves `upgrade-insecure-requests` out of helmet's content security policy, so a web app served over http on `localhost` loads its scripts and styles in Safari and iOS WebViews instead of rendering blank; a client reached over https, directly or through a proxy whose first `X-Forwarded-Proto` value is `https`, keeps every default, and every response names `X-Forwarded-Proto` in `Vary` so a shared cache keeps the two policies apart
