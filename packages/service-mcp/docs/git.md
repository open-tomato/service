# git

The Node side of the core's `gitDetector`. The core starts no process, so
its git detector takes a runner; this module supplies one on
`node:child_process` and builds the detector from it.

- `gitRunner(args)` runs `git` with `args` through `execFile`, with no
  shell, in the process's working directory, and kills it after 1500 ms
  (`GIT_TIMEOUT_MS`). It resolves the stdout trimmed. It never rejects: git
  missing from `PATH`, a non-zero exit (such as `rev-parse HEAD` outside a
  work tree) or the timeout resolves `undefined`, which the detector reads
  as "no answer".
- `git` is `gitDetector(gitRunner)`: list it in `identity.detectors` to
  take `revision` from the checked-out commit, with `-dirty` when tracked
  files changed. The core's `docs/detectors/index.md` says how it reads
  git's answers.
- `createGitRunner({ command, cwd, timeoutMs })` makes a runner with other
  settings; `gitRunner` is it with every default. It is not on the package
  entry.

The package entry exports `git` and `gitRunner`.

## Why no shell

`execFile` passes each argument to the program as it is, so nothing in
`args` is parsed by a shell, and there is no shell start-up on the service's
boot path.

## How it is tested

`tests/git.test.ts` runs real processes. A `rev-parse HEAD` in the checkout
answers a 40-character SHA, the control that shows the runner can succeed;
the same call in a fresh temporary directory, a program name that is not
installed, and a `node` child that outlives a 100 ms timeout each resolve
`undefined`. A `node` child that prints its argument shows `$HOME; echo x`
arrives unexpanded. The `git` detector is checked to answer a revision in
the checkout, to answer nothing over a failing runner, and to be named `git`,
and the entry is checked to export both names.
