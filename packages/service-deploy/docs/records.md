# records

The shapes every deploy step answers with, and the ID a deploy is known by.

A step reports a failure as a `StepRecord` with the status `failed`, not as a
throw, so a caller reads one shape whatever happened. The records are plain
data: they survive `JSON.stringify` unchanged. `failedStep` is `null` rather
than absent when no step failed, so the field is always there to read.

A record is meant to be printed and kept. No field may hold a credential or a
file's contents; a finding's `detail` names the problem, not the value.

A deploy can fail on its own app ID or tag. Such a value is not repeated:
`app` or `tag` is then an empty string, and without an app the ID opens with
`unknown`. `tag` is empty as well when a rollback found no version to go back to.

One step quotes a program: when the app's build fails, `build` adds the end of
its output to the `detail`. It removes the deploy's token and nothing else.

`switch` is the one step that also keeps something of its record on the host: the
findings of its phases go into `deploy-logs/<deploy id>.json`. So a finding of a
phase quotes no output at all, since a container's log can hold a secret.

`images` names what a step handled. For `switch` that is the app's image, from
the moment its first phase begins, also when a phase then fails.

## The deploy ID

`deployId(app, date)` gives `<app>-<YYYYMMDD>-<HHMMSS>`. It is in UTC, so the
operator's time zone does not change it and one app's IDs sort by start time.
It takes the date as an argument, which keeps it pure and lets a test fix the
clock. Two deploys of one app started in the same second get the same ID.

`switch` puts the ID on the containers it starts, as a label, and finds them by it
again. It also opens the names of the deploy's files in `deploy-logs` on the host.

It does not check `app`: it returns the name as it was given.

## Tests

`src/records.test.ts` covers the padding, the UTC reading across a year
boundary, the dropped milliseconds and an invalid date. Its
`@ts-expect-error` lines hold the closed sets of names and statuses, and
check-types is what proves them.
