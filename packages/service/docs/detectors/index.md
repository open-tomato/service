# detectors

The identity detectors the core ships, published apart from the main entry
as `@open-tomato/service/detectors`. Each one is an `IdentityDetector`: it
gets the environment reader `resolveIdentity` was given and answers some
`IdentityFields`, or `undefined` when it does not apply. List them in
`identity.detectors`; an earlier detector's answer wins over a later one's.

| Detector | Answers | When |
|---|---|---|
| `vercel` | `VERCEL_GIT_COMMIT_SHA` as `revision`, `VERCEL_DEPLOYMENT_ID` as `deployId`, `VERCEL_ENV` as `environment`, which only `SERVICE_ENV` shadows when set; `VERCEL_ENV` wins over `NODE_ENV` | any of the three is set |
| `kubernetes` | `HOSTNAME` as `instanceId` | `KUBERNETES_SERVICE_HOST` is set and not blank |
| `gitDetector(run)` | `git rev-parse HEAD` as `revision`, with `-dirty` when tracked files changed | `run` answers the commit |

## Why a subpath

A service that wants none of them pulls none of them in, and the package
keeps `sideEffects: false`, so a bundler drops the ones a service does not
list.

## vercel

Vercel sets its variables on every deployment, so a service on Vercel lists
the detector and the variables fill the fields:

```ts
import { vercel } from '@open-tomato/service/detectors';

export const config = {
  serviceId: 'orders',
  identity: { detectors: [vercel] },
};
```

The detector answers `environment` from `VERCEL_ENV` whenever it is set. The
stack reads `SERVICE_ENV` before any detector, as the identity page sets out,
so a service that sets it gets that name, not `VERCEL_ENV`. `NODE_ENV` is read
only after the detectors, so `VERCEL_ENV` wins over it: Vercel sets
`NODE_ENV=production` on previews too, and the preview name is kept.

## kubernetes

`HOSTNAME` alone is not a pod name: a laptop and a plain container set it
too. The detector trusts it only when `KUBERNETES_SERVICE_HOST`, which
Kubernetes sets in every pod, is present. Outside a cluster it answers
nothing, and `instanceId` falls back to a random UUID.

```ts
import { kubernetes } from '@open-tomato/service/detectors';

export const config = {
  serviceId: 'orders',
  identity: { detectors: [kubernetes] },
};
```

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

A one-developer service lists it to see the commit on the start-up line:

```ts
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { gitDetector } from '@open-tomato/service/detectors';

const exec = promisify(execFile);
const git = gitDetector(async (args) => {
  try {
    return (await exec('git', [...args])).stdout.trim();
  } catch {
    return undefined;
  }
});

export const config = {
  serviceId: 'orders',
  identity: { detectors: [git] },
};
```

The runner is where a process starts, so it is written in the Node adapter
or in the service's own code, never in the core.

## A custom detector

Any function of the right shape is a detector. It gets `env`, the same
reader the other sources use, and answers the fields it knows. A field it
leaves out, or answers blank, is passed on to the next source:

```ts
import type { IdentityDetector } from '@open-tomato/service';

const ciBuild: IdentityDetector = (env) => {
  const build = env('CI_BUILD_NUMBER');
  return build === undefined
    ? undefined
    : { deployId: `ci-${build}` };
};

export const config = {
  serviceId: 'orders',
  identity: { detectors: [ciBuild] },
};
```

A detector may be async: return a promise of the same answer. Detectors run
together, so one must not wait on another's answer.

A detector that throws, rejects or has not answered within two seconds is
skipped, and start-up goes on. Two seconds is the `detectorTimeoutMs`
option of `resolveIdentity`, which a service may change. Each skipped
detector gets one `warn` line that names it: its function name, so
`ciBuild` above, or `detector <index>`, counted from 0, when it has none.
An arrow written inline in the list has no name, so it is reported as
`detector <index>`.

## How it is tested

Each detector has its own suite beside it, over an injected environment
reader. The git suite's stub runner answers as git would, dropping `??`
lines only when the call asks for `--untracked-files=no`; a control case
shows the same tree reads as changed without that flag, so the untracked
case could have failed. `index.test.ts` pins the entry's exports.
