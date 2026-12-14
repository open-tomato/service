# detectors

The identity detectors the core ships, published apart from the main entry
as `@open-tomato/service/detectors`. Each one is an `IdentityDetector`: it
gets the environment reader `resolveIdentity` was given and answers some
`IdentityFields`, or `undefined` when it does not apply. List them in
`identity.detectors`; an earlier detector's answer wins over a later one's.

| Detector | Answers | When |
|---|---|---|
| `vercel` | `VERCEL_GIT_COMMIT_SHA` as `revision`, `VERCEL_DEPLOYMENT_ID` as `deployId`, `VERCEL_ENV` as `environment` | any of the three is set |
| `kubernetes` | `HOSTNAME` as `instanceId` | `KUBERNETES_SERVICE_HOST` is set and not blank |
| `gitDetector(run)` | `git rev-parse HEAD` as `revision`, with `-dirty` when tracked files changed | `run` answers the commit |

## Why a subpath

A service that wants none of them pulls none of them in, and the package
keeps `sideEffects: false`, so a bundler drops the ones a service does not
list.

## kubernetes

`HOSTNAME` alone is not a pod name: a laptop and a plain container set it
too. The detector trusts it only when `KUBERNETES_SERVICE_HOST`, which Kubernetes
sets in every pod, is present, so outside a cluster it answers
nothing and `instanceId` falls back to a random UUID.

## gitDetector

The core starts no process, so the caller passes `run(args)`, which runs
`git` with `args` and resolves its stdout trimmed, or `undefined` when git
is missing or the command fails. The detector trims again, so a runner that
leaves the trailing newline still answers a clean SHA.

- `run(['rev-parse', 'HEAD'])` answering `undefined` or blank: the detector
  answers nothing and asks no more.
- `run(['status', '--porcelain', '--untracked-files=no'])` printing
  anything: `-dirty` is appended, as in `9f1c2ab-dirty`. Untracked files
  leave the tree clean, since they are not part of what was built from the
  commit. A status that cannot run keeps the bare SHA.

## How it is tested

Each detector has its own suite beside it, over an injected environment
reader. The git suite's stub runner answers as git would, dropping `??`
lines only when the call asks for `--untracked-files=no`; a control case
shows the same tree reads as changed without that flag, so the untracked
case could have failed. `index.test.ts` pins the entry's exports.
