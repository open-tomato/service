# Privacy

This repository is public, and so are its issues, pull requests and
commit messages. None of them may name:

- a host name, a LAN name or a private IP address;
- a home directory path, such as one under `/Users/` or `/home/`;
- a private repository, organisation or registry;
- an e-mail address other than the project's public author address;
- a token, key or other credential.

Write "a private registry" or "the prior implementation" instead. Generic
paths such as `~/.config/<tool>` are fine. Material that needs any of these
belongs in the gitignored `.rafa/` or `.reference/`.

A test fixture or a doc example that needs an IP address takes one from the
documentation ranges, `192.0.2.0/24`, `198.51.100.0/24` or `203.0.113.0/24`
(RFC 5737), even where the real value would be private, such as a Kubernetes
service host. One that needs a host name takes one under `example.com`. The
hook refuses a private address in a fixture as it does anywhere else.

A fixture that needs a token, key, password, cookie or `Authorization` value
uses one that is plainly fake and low in entropy, such as `fake-token-abcd` or
`Bearer fake-token-abcd`, never a random-looking string such as
`tok_1234abcd` or `sk_live_…`. gitleaks reads a random-looking value beside a
word like `token` or `key` as a secret, and the hook refuses the commit. A
spec's sample values are illustrations: a test uses a fake value in their
place.

## The checks

- **Pre-commit hook.** `.githooks/pre-commit` scans what a commit stages.
  Turn it on once per clone with `git config core.hooksPath .githooks`. A
  personal denylist kept outside the repository is added through
  `git config privacy.denylist <file>` or `PRIVACY_DENYLIST`.
- **CI.** `.github/workflows/privacy.yml` scans the files, the history with
  gitleaks, and every new commit, on each push and pull request.
- **By hand.** `bun scripts/privacy-check.ts <dir>` scans a folder. A
  finding prints as `file:line rule` and never repeats the matched text.

A binary file a person has reviewed is listed with its sha256 in
`.privacy-reviewed`, and passes while its content still matches.
`scripts/privacy-check.ts` is generated from a shared kit, so it is not
edited here.
