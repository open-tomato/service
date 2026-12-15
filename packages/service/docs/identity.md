# identity

`resolveIdentity(options)` works out a service's `ServiceIdentity` once, at
start-up. It says which code the service runs, which deploy started it and
which process it is. `version` and `instanceId` are always set; `revision`,
`deployId`, `environment` are set only when a source answered them. The
result is frozen.

## What it resolves

Per field, the first answer wins, in this order:

1. the `identity` config field, set by hand;
2. the stack's variable for the field: `SERVICE_VERSION`, `SERVICE_REVISION`,
   `DEPLOY_ID`, `INSTANCE_ID`, and `SERVICE_ENV` for `environment`;
3. the detectors in `identity.detectors`, in list order;
4. for `environment` only, `NODE_ENV`;
5. the fallback: `fallbackVersion` or `unknown` for `version`, `randomId()`
   for `instanceId`, and nothing for the other three fields.

`SERVICE_ENV` sits in step 2, so a deploy pipeline that sets it beats every
detector. `NODE_ENV` sits in step 4, after the detectors: Vercel sets
`NODE_ENV=production` for previews too, so the `vercel` detector's
`VERCEL_ENV=preview` wins over it. `NODE_ENV` still answers where no
detector names an environment, as on a local or plain Node service.

A value answers only when it is a string that is not empty after trimming,
and the answer is kept trimmed. A blank value passes to the next source.
A detector's answer for a field it does not know is ignored.

Detectors start together, each with its own limit of `detectorTimeoutMs`,
2000 by default. One that throws, rejects or runs out of time is skipped
with one `warn` line naming it: its function name, or `detector <index>`,
counted from 0, when it has none. A detector that answers `undefined`, or
something that is not an object, answers nothing and logs nothing. A
`detectorTimeoutMs` that is not a positive finite number throws a
`RangeError`.

The `env` option defaults to `readEnv`, and each detector is handed the
same reader. `randomId` defaults to `crypto.randomUUID`.

## Why it is a core function

Every adapter needs the same answer at start-up, so the core owns the rule
and each adapter passes its config and its fallback version. The core
imports no framework and nothing Node-only: it reads variables only through
`readEnv()`, and it makes its random id with WebCrypto. For that reason the
core starts no process. A `git` answer comes from `gitDetector`, which takes
a runner that the Node adapters supply.

Four alternatives were rejected:

- Platform detectors on by default. The stack would have to keep that list
  current for every platform, so a service names the detectors it runs on.
- Git in the core. It would break the core's portability; the adapters pass
  the runner instead.
- A container detector. The deploy passes `INSTANCE_ID`, which is a readable
  name, where a container id would not be.
- Dropping the `package.json` version read in Express. Every existing Express
  service would report `unknown`. The Express schema keeps `version`
  optional, so the read still runs when the config has none.

## How it is tested

`src/identity.test.ts` passes an environment reader over a fixed set of
variables and a recording `Logger`. It checks the order of the sources field
by field, the blank-value rule and the trimming, the `warn` lines of a
detector that throws, rejects, never resolves or has no name, the limit
each detector is held to, the fallbacks, and that the answer is frozen.

`src/identity.integration.test.ts` runs a config through
`BaseServiceConfigSchema` and checks that its detectors survive parsing,
that they merge in list order, and that the fields reach the banner and the
control status.

The detectors have their own tests beside them in `src/detectors/`.

## Usage

```ts
import { createConsoleLogger, resolveIdentity } from '@open-tomato/service';
import { gitDetector } from '@open-tomato/service/detectors';

const identity = await resolveIdentity({
  config: { detectors: [gitDetector(runGit)] },
  fallbackVersion: '2.3.0',
  logger: createConsoleLogger('orders'),
});

console.log(identity.instanceId); // a UUID, unless INSTANCE_ID is set
```

`runGit` is the runner the Node adapters supply; see the detectors page for
what it is asked for.
