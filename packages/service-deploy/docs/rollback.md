# rollback

Goes back to the version that ran before the one that serves. `service-deploy
deploy:rollback` is the command for it, and takes no argument.

`rollback({ run, manifest, env })` takes what `deploy` takes, without a tag and without
steps. It answers with a `DeployRecord` as well, since a rollback is a deploy: it has an ID
of its own, its own containers and its own log in `deploy-logs`.

Its options also leave out `onHost`. A rollback runs from a clone of the app and reaches
the host over ssh, so it always needs `DEPLOY_SSH_HOST`. A caller that passes `onHost` past
the types gets a failed `switch`, and no command runs.

## What it does

1. **It checks the input** by the rules of `build-base`, so all but the tag.
2. **It reads the header of `compose.previous.yaml`** in the app's folder on the host. Each
   switch leaves the file of the version it replaced there. The tag in the header is held to
   the same rule as one from the command line.
3. **It runs `deploy` at that tag, with `switch` as the only step.** So it passes through the
   same four phases as any deploy, and the version that serves is stopped only when the
   other one is healthy.

Only the tag is taken from the file. The containers are new, made from the template at that
tag and the host's `.env` and `compose.override.yaml` as they are now. The stopped
containers of the old version are not started again.

Nothing is built or pushed, and the git remote is not asked. So two things have to be there
still: the tag in this clone, and the app's image at the tag in the registry.

The version it replaced is then the one in `compose.previous.yaml`. **A second rollback goes
forward again**, not one version further back. `service-deploy switch <tag>` reaches any
other version whose image is in the registry.

`onTag` is told the tag before anything is started. The command prints it there, so the
operator sees where it goes while the pull still runs.

## What it cannot undo

**The database stays as it is.** A rollback changes the containers and no data, and it runs
no migration backwards. A release that dropped or renamed a column cannot be rolled back by
tag: the old version still asks for that column. Either write a new release that works
with the database as it is now, or restore a dump, such as one that `hooks/pre-switch` made,
and lose what was written since.

A migration that only adds, such as a new table or a column with a default, is usually no
obstacle. To keep a release that drops something within reach of a rollback, first ship one
that no longer uses it, and drop it in the release after.

The old version may still get healthy on a database it cannot use: `verify` sees what the
health check asks, and no more.

## When it cannot start

Each of these gives a `DeployRecord` with one failed `switch`. Nothing was started then.

| Reason | Finding |
|---|---|
| an input value cannot be used | one for each value, before any command |
| `compose.previous.yaml` is missing or cannot be read | `previous-version` |
| it does not open with a header that a deploy writes | `previous-version` |
| its header names another app | `previous-version` |
| the host cannot be reached, or does not answer within 30 seconds | `previous-version` |
| a `compose.next.yaml` is left, or another gap of `switch` | that of `switch` |

In all but the last the record has an empty `tag`, since none is known. A missing file and
one that the login cannot read end the same command in the same way, so one gap covers both.
After a first deploy the file is always missing.

No finding quotes what the host printed.

## Good to know

- **A failed deploy usually needs no rollback.** Until the files are renamed the version
  before still serves. A rollback after a deploy that failed in `verify` would go back one
  version further.
- After two deploys of the same tag, that tag is also the one it goes back to.
- The file is read once, before the deploy starts. A deploy that ends between that reading
  and the switch is not noticed.

## Tests

`src/rollback.test.ts` deploys two versions to the fake host with the real `switch`, then
rolls back. Its runner knows no build, no push and no `git ls-remote`, so one would fail the
test, and the kinds of command that ran are compared as a whole. The two files are read after
one rollback and after a second. Each case that cannot start compares the files and the
containers with those before, and expects the one reading as the only command.
