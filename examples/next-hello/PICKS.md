# Picks

The third-party packages and the Postgres image this example runs on.
All but `zod` were picked by the maintainer after a health check read
live on 2026-12-15: activity, releases, issue movement, collaborators,
advisories, traction, install scripts and licence.

Versions are exact in `package.json`, except `zod`'s. Each pick is the
newest release at least a week old on the day of the check, so a broken
or hijacked release has time to come to light before it lands here.

`zod` is not a pick of this example and was not part of that check. It
is the core's own dependency, listed because the example imports it
directly, and held at the range `@open-tomato/service` declares, so the
app and the core can share one copy. `bun.lock` holds the exact version,
4.6.7.

## Packages

| Package | Version | Released | Why it is here |
|---|---|---|---|
| `next` | 16.5.1 | 2026-12-07 | the framework |
| `react` | 19.3.1 | 2026-10-14 | a peer of `next` |
| `react-dom` | 19.3.1 | 2026-10-14 | a peer of `next` |
| `postgres` | 4.3.0 | 2026-12-08 | the Postgres client |
| `drizzle-orm` | 0.45.4 | 2026-10-08 | the schema and queries |
| `drizzle-kit` | 0.31.11 | 2026-09-21 | the migrations, dev only |
| `@asteasolutions/zod-to-openapi` | 9.1.0 | 2026-07-19 | the OpenAPI document from the zod contracts |
| `swagger-ui-dist` | 5.36.0 | 2026-11-23 | the page behind `/api/docs` |
| `zod` | `^4.6.7` | 2026-10-12 (4.6.7) | the config and contract schemas; the core's own dependency, at the core's range |
| `typedoc` | 0.28.20 | 2026-07-05 | the code docs, dev only |
| `@types/react` | 19.3.3 | 2026-11-25 | required by `next build` for TypeScript, dev only |

`typescript` and `@types/node`, which `next build` also requires, are
not listed here: they resolve from the repository root, whose
`package.json` lists them for the whole repository.

## The Postgres image

| Image | Tag | Digest | Rebuilt |
|---|---|---|---|
| `postgres` (Docker Official Image) | `18.7-alpine` | `sha256:160c9d77c84f677c94b26bd4756374f9e5a482a2d225b727776e4d8ad864bf58` | 2026-12-10 |

CI pulls the image by this digest. 18 is picked over 19: 18.7 is a
mature minor, and 19.0 is the first release of a new major.

## What the check flagged

- `swagger-ui-dist` depends on `@scarf/scarf`, whose install script
  reports each install to scarf.sh, and bun trusts it by default, so the
  script runs. `scarfSettings.enabled: false` in `package.json` turns
  the report off, and so does `SCARF_ANALYTICS=false` in the install's
  environment.
- `drizzle-kit` 0.31 depends on `@esbuild-kit/esm-loader`, which is
  deprecated and brings esbuild 0.18.20. That esbuild carries
  GHSA-67mh-4wv8-2f99, about esbuild's development server; drizzle-kit
  only uses esbuild to load its config, so the advisory is not reached,
  but `bun audit` lists it. drizzle-kit 1.0, at rc on the day of the
  check, has no runtime dependencies.
- `typedoc` slowed down: no push since 2026-07-13, no pull request
  merged in the 90 days before the check, and one person wrote 68% of a
  year's commits.
- `swagger-ui-dist`'s repository closed 2 of the 15 issues opened in the
  90 days before the check.
- `postgres` has an OpenSSF Scorecard of 4.1, and the image's build
  repository a score of 4.
- Drizzle's 1.0 work happens on its `beta` branch, so its default branch
  shows little activity; 0.45 is the stable line.
