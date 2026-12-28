# checks/registry

Asks a registry whether it holds an image, and reads the answer. The check of
the registry and the step `build-base` share it, so both read Docker the same
way. Each decides for itself what an answer means: a refusal stops `check`, and
only makes `build-base` build.

The registry is asked from this machine, with this machine's login. The host's
Docker plays no part in it.

## Reading Docker's answer

Docker ends with 1 for all failures and prints `no such manifest` for more than
that one. It says the same after a registry took the login and then refused the
image, and for a registry that speaks only http, which it never asks. With
`--debug` it also prints the error behind it, so the question is asked with that
and a refusal and http are looked for first.

| State | What it means |
|---|---|
| `held` | the registry holds the image |
| `unknown` | the registry answered, and does not hold it |
| `refused` | the registry turned this machine away |
| `not-https` | the registry speaks only http, so Docker did not ask it |
| `cut-short` | Docker did not start, was stopped, or got no answer in time; comes with the reason |
| `unusable` | any other failure, an unreachable registry included |

Only `held` and `unknown` say whether the registry holds the image.

## Tests

Covered through its two users: `src/checks/local.test.ts`, whose answers copy
what Docker 29.1.3 printed for a scratch registry, and
`src/steps/build-base.test.ts`.
