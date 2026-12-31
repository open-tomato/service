# deploy

Runs the steps of a deploy in order and answers with one `DeployRecord`.

`deploy({ run, tag, manifest, env })` takes the runner and what `check` reads:
the tag, the app's parsed `package.json` and the operator's whole environment.
It checks none of it itself. Each step checks its own input, and `check` is
first, so a value that cannot be used ends the deploy before any command.

`onHost` says that this machine is the deploy host, and holds the clone of the tag
or the reason there is none. `deploy` hands it to every step as part of the input
and does not act on it. `docs/input.md` has what it changes there.

## Order and stopping

| Step | A `failed` record means |
|---|---|
| `check` | nothing was built |
| `build-base` | the app was not built |
| `build` | nothing was pushed |
| `publish` | the app image was not pushed; the base may have been |
| `switch` | the images are in the registry; the summary says whether the old version still serves |

The first `failed` record ends the deploy. `failedStep` names it, it is the
last entry of `steps`, and the steps after it are absent. `skipped` goes on: a
base that the registry already holds is the usual case after the first deploy.

`deploy` itself undoes nothing after a failure. An image that was built stays on
the host, and a second deploy of the same tag starts again from `check`. `switch`
clears its own new version when that one does not get healthy.

A deploy that ends as `done` has put both images in the registry, and the new
version serves in place of the old one.

## What a step gets

A step's `run(run, source, context)` takes the runner, the input as it was given
and one `StepContext`, the same for every step. Only `switch` reads the context.

| Field | Where it comes from |
|---|---|
| `id` | the deploy's own ID, the one in the record |
| `actor` | the option `actor`, or else the login name of the user on this machine |
| `wait` | the option `wait`, or else a timer of this machine |
| `random` | the option `random`. Without it `switch` uses `node:crypto` |

`actor` ends up in the deploy's log on the host, so that the log says who put a
version there. It is a note and no proof: a caller can pass any name. A
container can run as a uid that has no account, and the actor is then `unknown`
and the deploy goes on.

## A step that throws

The package's steps answer every failure as a record. A step that throws all
the same counts as failed: its record has one gap, under the step's own name.
The error's text is dropped, since it can hold an argument or an output.

`deploy` itself rejects only when `now` gives an invalid date. No step has run
by then.

## The ID

The ID is made once, before the first step, so it says when the deploy started
and not when it ended. `now` replaces the clock in a test. `docs/records.md` has
the ID's form.

An app ID that fails the input's rules reaches neither the record nor the ID,
which could otherwise carry a shell character into a file name. `app` is then
empty and the ID opens with `unknown`. A tag that cannot be used leaves `tag`
empty.

## The step list

`DEPLOY_STEPS` is the frozen list of the five steps. `steps` replaces it for
one call, so a further step goes in without a change to the loop:

```ts
await deploy({ run, tag, manifest, env, steps: [...DEPLOY_STEPS, another] });
```

A step is a `name` and a `run`. The name is one of `StepName`, a
closed set, so a new step adds its name there. A caller that wants each record
as its step ends wraps the `run` of the steps it passes. A rollback passes `switch`
alone.

## Tests

`src/deploy.test.ts` runs the package's own steps over one fake runner that
answers for this machine and the registry, with the fake host behind it, and lets
each step fail in turn. It compares the builds, the pushes and the start of the
containers that ran, so a later step that started would show even if its record
were dropped. The throwing cases use stub steps, since the real ones never throw.

Stub steps also show that each step gets `onHost` as it was given, and none when it was
not.

The ID, the actor and the instance names are read back from the containers and the
log on the fake host. A stub step shows the defaults of the context, and a fake
clock moves the default `wait`, so nothing sleeps.
