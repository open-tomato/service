# records

The shapes every deploy step answers with, and the ID a deploy is known by.

A step reports a failure as a `StepRecord` with the status `failed`, not as a
throw, so a caller reads one shape whatever happened. The records are plain
data: they survive `JSON.stringify` unchanged. `failedStep` is `null` rather
than absent when no step failed, so the field is always there to read.

A record is meant to be printed and kept. No field may hold a credential or a
file's contents; a finding's `detail` names the problem, not the value.

A deploy can fail on its own app ID or tag. Such a value is not repeated:
`app` or `tag` is then an empty string, and the ID opens with `unknown`.

One step quotes a program: when the app's build fails, `build` adds the end of
its output to the `detail`. It removes the deploy's token and nothing else.

## The deploy ID

`deployId(app, date)` gives `<app>-<YYYYMMDD>-<HHMMSS>`. It is in UTC, so the
operator's time zone does not change it and one app's IDs sort by start time.
It takes the date as an argument, which keeps it pure and lets a test fix the
clock. Two deploys of one app started in the same second get the same ID.

It does not check `app`: it returns the name as it was given.

## Tests

`src/records.test.ts` covers the padding, the UTC reading across a year
boundary, the dropped milliseconds and an invalid date. Its
`@ts-expect-error` lines hold the closed sets of names and statuses, and
check-types is what proves them.
