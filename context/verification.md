# Verification

`bun run gates` is the full run. It runs each gate as its own process, in
order, prints one line per gate with its exit code and duration, and stops
at the first failure.

| Gate | Command | What it proves |
|---|---|---|
| lint | `eslint .` | style and import order across every package, the scripts, the Markdown and `examples/next-hello/` (its third-party imports resolve in its own `check-types`) |
| check-types | `turbo run check-types` and the root `tsc` | strict types under NodeNext, test files included |
| test | `turbo run test` | each package's vitest suites |
| test-scripts | `bun test ./scripts` | the repository scripts, such as the gate runner. The `./` makes bun read a path: a bare `scripts` is a filter that also matches `examples/next-hello/scripts/` |
| build | `turbo run build` | `tsc` emits JS and declarations into each `dist/` |
| pack | `bun run scripts/pack.ts` | the tarball of each public package under `packages/`: real versions over `workspace:^`, `LICENSE` and `NOTICE` equal to the root's, every export target, every `bin` target opening with `#!`, nothing outside `dist/` |
| check-node | `node scripts/check-node.mjs` | the built entry of every public package under `packages/` imports under real Node |

## Scoped runs

For a change in one package, run its suite from the package directory with
`bunx vitest run`, or one file with `bunx vitest run <file>`. Across the
workspace, `bunx turbo run test --affected` runs the packages a branch
changed. A diff that touches `package.json`, `bun.lock`, `turbo.json` or a
`tsconfig*.json` needs the full run.

Turbo caches task results. A cached test replays its earlier log without
running, so pass `--force` when the question is whether the suite passes
now.

## The base image test

`images/service-base/tests/image.e2e.test.ts` builds the base image and a
fixture app on top of it, then runs both roles under Docker. It needs Docker,
so it runs only when `SERVICE_BASE_E2E` is exactly `1`. With any other value
its Docker cases are skipped with one printed line, so a green `bun run gates`
says nothing about the image.

In CI the `service-base` job of `.github/workflows/ci.yml` runs it, beside the
`gates` job: it installs, runs `bun run build`, then runs the test with the
variable set. To run it locally, with Docker running, from the repository
root:

```sh
bun install --frozen-lockfile
bun run build
cd images/service-base
SERVICE_BASE_E2E=1 bunx vitest run tests/image.e2e.test.ts
```

- Build first: the test bundles the fixture from the packages' `dist/`, so a
  stale build tests old code.
- Set the variable on vitest itself. `turbo run test` does not pass it on, so
  the cases stay skipped there. Read the skip count, not only the exit code.
- Vitest hides the printed lines, the skip notice and the two stop times, when
  it detects an AI agent. `--reporter=default` shows them.
- The run removes its own containers and images, on failure too. The Bun image
  it pulls stays.

## Test conventions

- Vitest, in the Node environment. A suite sits beside its module as
  `src/<module>.test.ts`, or under the package's `tests/` folder.
- Test files are type-checked by check-types, so an `@ts-expect-error` in a
  test is a real assertion.
- Suites run on Node with no Bun stand-ins, so a passing suite says the
  code runs where the packages' users run it.
- Read a package suite's result from vitest (`bunx vitest run <file>` in the
  package, or the `test` gate), never from `bun test`, `--changed` included.
  Bun's `vi` lacks `hoisted`, `resetModules`, `stubGlobal`,
  `unstubAllGlobals` and `waitFor`, and passes a `vi.mock` factory no
  `importOriginal`, so a suite that uses one of them fails there while it
  passes under vitest. `bun test` is only for `./scripts`.
- Bun's `vi` cannot stub environment variables either, so a test sets them
  with `stubEnv` from `tests/stub-env.ts` and calls `restoreEnv` from its own
  `afterEach` or `afterAll`. `service`, `service-express`, `service-mcp` and
  `examples/next-hello` each hold their own copy of that helper.
- A test that needs a port's number before anything listens there takes it
  from `freePort` in `tests/free-port.ts`, and so does one that holds a port
  to see a fallback to the next. Never listen on `0` and close it for that:
  the suites run side by side, and the system may give the same port, or the
  one after it, to another test. `freePort` picks below the ports a system
  hands out by itself. `service-express`, `service-mcp` and
  `images/service-base` each hold their own copy.

## Why check-node exists

Bun resolves imports more loosely than Node: it finds `./thing` without an
extension, and package subpaths that a package's exports map does not
list. A package can pass every test on Bun and still fail to import for a
Node user. check-node loads the built output under Node, the runtime the
packages' users run.
