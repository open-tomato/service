# switch/deploy-log

Writes what one deploy did as `deploy-logs/<deploy id>.json` in the app's folder on the
host, beside the container logs of deploys that failed. It is how someone on the host finds
out who put a version there, and when.

## The file

```json
{
  "deploy": "orders-20261116-143552",
  "app": "orders",
  "tag": "v1.5.0",
  "slot": "b",
  "actor": "casey",
  "instances": ["orders-serve-k3f9a2", "orders-mcp-k3f9a2"],
  "phases": [
    { "name": "stage", "status": "ok", "detail": "slot b was started with docker compose up -d, beside slot a" },
    { "name": "verify", "status": "gap", "detail": "…", "fix": "…" }
  ]
}
```

- `instances` are the names the stage phase gave to `serve` and `mcp`. They are there too
  when nothing was started. Another service of the template is not listed.
- `phases` holds the finding of each phase that ran, as in the step's record. A phase that
  is absent did not run. The deploy went well when `drain` is there and no `status` is
  `gap`.
- `slot` is `null`, and `instances` and `phases` are empty, when the stage phase ended in
  an error it did not expect.

The file holds these fields and no others, so a value that a caller adds does not reach the
host. No finding quotes what a program printed, so the file holds no secret. `actor` is
written as it is given.

## What the caller gives

`writeDeployLog(run, input, log)` trusts what it gets. The input is checked, and so is
`log.deploy`, which becomes the file's name. The step calls it once, at its end.

## The result

`undefined` when the file is saved. Otherwise a warning named `deploy-log`: a deploy does
not fail for its log. It never rejects.

The file is uploaded from a temporary folder on this machine, which is removed on every
path. It has the mode of any new file, and sftp gives the host's copy the same.

## Weaker than it looks

- An upload that breaks off can leave the beginning of a file, which is then no JSON.
- Nothing removes old files from `deploy-logs`.

## Tests

`src/switch/deploy-log.test.ts` runs over the fake host and reads the file back from it.
`TMPDIR` points to a folder of the test's own, which holds the file while the command runs
and is empty afterwards.
