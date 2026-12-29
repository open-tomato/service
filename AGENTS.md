# AGENTS — @open-tomato/service

A bun and turbo workspace that publishes the service stack to npm: a
framework-agnostic core, and one adapter package per framework. The core
holds what every service needs (dependency lifecycle, typed HTTP clients,
retry, circuit breaking, logging), so a service built on an adapter is
mostly configuration and the wiring of its endpoints.

## Packages

| Directory | Package | Role |
|---|---|---|
| `packages/service` | `@open-tomato/service` | the core; imports no framework |
| `packages/service-express` | `@open-tomato/service-express` | Express 5 adapter |
| `packages/service-mcp` | `@open-tomato/service-mcp` | Model Context Protocol adapter |
| `packages/service-logger` | `@open-tomato/service-logger` | pino logger, Node and browser entries |
| `packages/service-deploy` | `@open-tomato/service-deploy` | deploy steps and the `service-deploy` command, in development |
| `images/service-base` | `@open-tomato/service-base` | base image and instance monitor, in development; never on npm |

The core never imports a framework, and an adapter never re-implements what
the core can own. `context/architecture.md` has the layering, where each
concern lives today, and what is moving.

## Gates

`bun run gates` runs lint, check-types, test, test-scripts, build, pack
and check-node, in that order, and stops at the first failure. Test files are
type-checked too. lint and check-types also keep the core free of Node-only
imports and globals; `context/architecture.md` has the rule.
`context/verification.md` says what each gate proves and how to run one
scoped to a change.

Each Edit or Write runs `eslint --fix` on its file
(`.claude/hooks/eslint-fix.ts`, registered in `.claude/settings.json`), so
what ESLint can repair by itself is fixed as it is written. Run
`bun run lint:fix` before the gates to sweep the rest, and fix by hand only
what it leaves.

## Docs: the shadow tree

`packages/<name>/src/<path>.ts` pairs with `packages/<name>/docs/<path>.md`.
Source keeps only the doc blocks for its functions and types; what a module
does, why, how it is tested and how to use it goes in its doc file. A file
with nothing to explain gets no doc file, and nothing links between the two:
the directory structure is the link. A move carries the doc file in the same
commit. Generated output goes to the gitignored `.docs/`.

## What is not tracked

`.rafa/` (specs, plans and loop state; rafa's tracked settings are
`rafa.config.mjs`), `.tmp/` (gate captures and scratch),
`.docs/`, `.reference/` and `progress.txt`. Specs live on the board as
`type:spec` issues, and `rafa plan create --issue=<n>` snapshots one into
`.rafa/specs/`. No tracked file may name a host, a home path, an IP address
or a private repository: `context/privacy.md`.

## Context pages

Read the page for the subject at hand; none is loaded by default.

- `context/architecture.md`: layers, packages, where each concern lives
- `context/verification.md`: the gates, scoped runs, test conventions
- `context/privacy.md`: what a public repo must not carry, the hook, CI
- `context/release.md`: versions, fragments and publishing
- `context/rafa.md`: specs, plans and loops; the two config layers;
  bootstrapping a clone, a worktree or a loop host; what a loop sees

## Skills and agents

Skills in `.claude/skills/`: `package-authoring` (manifests, NodeNext
imports, adding an adapter), `documentation` (where text lives),
`git-workflow`, `git-add-partial-failure`. Agents in `.claude/agents/`:
`architect`, `loop-implementer`, `tdd-guide`, `code-reviewer`,
`build-error-resolver`, `doc-updater`, `qa-bug-reporter`. A loop session
sees these and rafa's own, never `~/.claude/`; `rafa.config.mjs` pins the
copies whose names rafa also ships (`context/rafa.md`). A maintainer's
private skills are listed, untracked, in `.rafa/private-skills.md`.

This file is capped at 80 lines. A new fact goes to the context page that
owns its subject, never inline here.
