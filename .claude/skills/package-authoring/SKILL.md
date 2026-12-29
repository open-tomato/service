---
name: package-authoring
description: "Use when adding a package or adapter, changing a manifest, exports or build, or hitting a NodeNext import or check-node error."
tags:
  - packages
  - manifest
  - exports
  - nodenext
  - typescript
stack:
  - typescript
  - javascript
---

# Package authoring

Every npm package lives at `packages/<unscoped-name>/` and publishes as
`@open-tomato/<unscoped-name>`; an image package lives under `images/` and
follows its own section below. Copy a sibling's files rather than writing
them from memory; `packages/service-mcp/` is the closest model for an
adapter.

## The files a package has

| File | What it holds |
|---|---|
| `package.json` | the manifest below |
| `tsconfig.json` | `extends @open-tomato/typescript-config/node`; includes `src` and `tests` |
| `tsconfig.build.json` | extends `./tsconfig.json` and `@open-tomato/typescript-config/build`; emits JS and declarations from `src` to `dist`; excludes tests |
| `packages/<name>/src/index.ts` | the main entry; everything public is exported from here or, for a subpath such as `./detectors`, from that folder's `index.ts` with its own `exports` entry |
| `src/*.test.ts` or `tests/` | vitest suites; both are type-checked |

The manifest: `"type": "module"`, `"files": ["dist"]`,
`"engines": { "node": ">=22" }`, the `exports` map with `types` first, and
the three scripts `build`, `check-types` and `test`. A package that must
never publish sets `"private": true`; check-node skips it.

## Rules that the gates enforce

1. **Relative imports end in `.js`**: a sibling module is imported as `./<module>.js`, and a folder's index as `./<folder>/index.js`.
   The base tsconfig is NodeNext, so a missing extension fails check-types
   with TS2834 or TS2835. Package subpaths follow the package's own exports
   map: the MCP SDK takes `@modelcontextprotocol/sdk/server/mcp.js`.
2. **The core imports no framework.** `packages/service` depends on no
   adapter, no express, no MCP SDK. An adapter depends on the core with
   `workspace:^`, never the other way.
3. **An adapter owns its framework's dependencies** as `dependencies`, so a
   user of one adapter never installs another's.
4. **The built entry must import under Node.** check-node loads every
   public package's `dist` under real Node; Bun resolves more loosely, so a
   green test run on Bun proves nothing about Node.

## An image package

`images/service-base/` is a workspace package that ships as a container image
and never reaches npm: `scripts/publish-package.ts` skips every folder under
`images/`. It differs from the packages above:

- The manifest is not private, because rafa versions and tags only public
  packages. It has no `exports`, no `files` and no `build` script.
- Its source is in `monitor/`, not `src/`, and its suites are in `tests/`;
  `tsconfig.json` includes both, and there is no `tsconfig.build.json`.
- The image is built from the git tag, so it runs the committed TypeScript
  under Bun. `monitor/` imports only `node:` modules and its own files.
- pack and check-node read `packages/` only. lint, check-types and test cover
  it like any other package.

## Adding an adapter

1. Copy `packages/service-mcp/` to `packages/service-<framework>/`, then
   empty `src/` and `tests/`.
2. Rename the package and set its description, dependencies and
   `repository.directory`.
3. Run `bun install` at the root so the workspace links the new package.
4. Write the adapter test-first; read `context/architecture.md` for what
   the core already owns.
5. Run `bun run gates`.
