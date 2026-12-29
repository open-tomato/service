# Release

Each public package under `packages/` versions on its own and publishes to
npmjs under the `@open-tomato` scope. A package under `images/` is an image
package: it is versioned and tagged the same way, and never published to npm.

## Release lines

- **1.x, on `main`.** The first public release is 1.0.0. Fixes land on
  `main` and release as 1.x.
- **2.0, on `v2`.** The work for Nest.js and Next.js changes the public
  contract: the core takes an injected logger and stops exporting
  `createServiceLogger`, and one health rule replaces three. 2.0.0
  releases from `v2` as a plain version under `latest`, because rafa
  settles no prerelease. A later break in one adapter is that adapter's
  own next major and never holds the core back: `service-mcp`'s move to
  MCP SDK v2 releases as `service-mcp` 3.0.0. Before 2.0.0 releases,
  `main` merges into `v2`, so every 1.x fix carries over. Pull requests
  for 2.0 go into `v2`, where CI runs the same gates as on `main`.

## Steps

1. **Fragment.** A branch records its change as `.changes/<plan id>.md`,
   with a `level` of `patch`, `minor`, `major` or `none` and the package
   it releases. A branch never edits a version or a changelog itself.
2. **Settle.** `rafa release settle` folds the fragments waiting on
   `origin/<pr.base>` into each package's version and `CHANGELOG.md`, in
   one release commit, and pushes that commit there. `pr.base` in
   `.rafa/config.yaml` names the release line: `v2` while 2.0 is in work,
   `main` for a 1.x fix. Settle ends in one of two lines, and each leads
   somewhere else:
   - `✅ Pushed "chore: release …"`: the release commit is on the remote
     only, and the tag reads each version from the local checkout. Run
     `git pull --ff-only` before tagging, or the tag finds every version
     already tagged and refuses.
   - `Nothing to settle`: no waiting fragment ships a release, so there
     is nothing to tag either. Stop here.
3. **Tag.** `rafa release tag --push` reads each package's version at
   `HEAD`, tags it as `<name>@<version>` and pushes the tags. Run it on
   the release commit only: on any other commit every version already
   has its tag, and the command answers with one `already names` refusal
   per package. From the rafa release after 0.52.0, the tag also refuses
   a branch behind its remote by itself (open-tomato/rafa#1518).
4. **Publish.** A pushed tag starts `.github/workflows/release-publish.yml`,
   which runs the gates and `rafa release publish --tag=<that tag>`, so
   each tag's run publishes its own package. That runs
   `scripts/publish-package.ts` in the tagged package's folder: it packs
   the package as the pack check does, refuses a tarball the check
   rejects, and runs `npm publish` on the tarball. npm trusted publishing
   signs in from the workflow and adds provenance, so no token is stored.
   For an image package the script packs and uploads nothing: it prints
   `<name>@<version>: skipped, an image package is not published to npm`
   and exits 0. rafa prints "Published" for it all the same, so the skip
   line is what to read, never that word.

Settle and tag therefore never run as one `&&` chain: the line settle
prints decides whether the tag comes next.

The workflow's job runs only while the repository variable
`RAFA_RELEASE_PUBLISH` is `ci`.

## The pack check

The `pack` gate packs every public package from a staged copy whose
`workspace:` ranges are filled in from each sibling's own `package.json`,
then checks the tarball: `LICENSE` and `NOTICE` equal to the root copies,
every path the `exports` map names, every file `bin` names, which must also
open with `#!`, every range for a workspace package satisfied by its
version, and nothing outside `dist/` besides `package.json`, `README.md`,
`LICENSE` and `NOTICE`.

It stages because `bun pm pack` fills `workspace:^` in from `bun.lock`,
and `rafa release settle` moves the manifests, not the lockfile. The
first 1.0.0 tarballs of `service`, `service-express` and `service-mcp`
shipped `^0.0.0` for their siblings that way, and did not install.

Each package keeps its own copy of `LICENSE` and `NOTICE`, because npm packs
only files inside the package folder; the check keeps the copies equal to
the root. The build emits no source maps, since the tarball ships no
source for them to point to.

## A new package

npm accepts a trusted publisher only for a package that already exists.
A package's first version is published from a maintainer's machine:
`npm login`, then `rafa release publish` on the tagged commit. Then, on
npmjs.com, the package's settings get a trusted publisher naming
`open-tomato/service` and `release-publish.yml`, and every later version
publishes from CI.

The trusted publisher's **Allowed actions** must include publishing
directly with `npm publish`, because the workflow runs `npm publish`. An
entry left at staging only answers `403 OIDC permission denied for this
action`, after the provenance is already signed. npm cannot change an
existing entry, so a wrong one is deleted and added again. An entry with
no successful publish within 2 days expires.

npm lists an accepted version a few minutes after the upload, and
`npm view` cannot see it meanwhile. A run in that window uploads again
and gets `409 previously staged version`, which the publish script reads
as published. The 1.0.1 and 2.1.0 tags hit that: each run then published
every tag at the commit, the runs started together, and each found the
others' uploads still unlisted. The 2.1.0 runs logged twelve such 409s
(open-tomato/service#84). Since each run publishes only its own tag, a
409 now means a re-run inside that window, such as a failed run retried
within minutes.
