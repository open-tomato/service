# checks/template

Reads the app's Compose template at the tag and checks that it can be filled in. `check`
reports the finding, and the `switch` step also uses the text. Both read it the same way,
so a template that the switch would refuse stops a deploy before the builds.

The file is read from the tag, since the one in the folder can differ.

`git show` ends with 128 for a tag that is not in the clone and for a file that is not
in the tag, and its text follows the operator's language. `git rev-parse` ends with 1
for a missing tag alone, so it tells the two apart. Both run at once.

| Gap | Fix | Fix on the host |
|---|---|---|
| the tag is not in this clone | `git fetch --tags` | start the deploy again |
| the tag holds no such file | add it to the app's folder, and deploy a tag that holds it | the same, in the app's repo |
| `fillTemplate` refuses it | the fix that `host-file` gives | the same |
| git could not read the repo, or did not end by itself | run the check inside a clone | make sure that git works, and start the deploy again |
| there is no clone, or its folder is gone | only on the host | make sure that the repo can be fetched or that git works, and start the deploy again |

The path starts at the folder the command runs in, so over ssh an app in a subfolder of
its repo has its template in that subfolder. The template is filled with a made-up slot, deploy
ID and suffix, and the result is thrown away. The text that `readTemplate` gives is the
one that is not filled in, and there is none with a gap.

## On the host

Over ssh the two commands run in the app's folder, which is the operator's own clone, and
`readTemplate` gets no clone. On the host it gets the `TagClone` of the deploy:

- With a `folder`, the same two commands run there, by their `cwd`. The template is then
  read from the root of the app's repo.
- With a `reason`, no git runs, and the reason is the detail of the gap. The fix sends
  the reader to `tag-on-remote` first, since a tag that is not on the remote cannot be
  fetched either.

The clone is made for one deploy, so no fix repairs it: a new deploy makes a new one. The
app's folder on the host is `<DEPLOY_ROOT>/<APP_ID>` and holds no repo, so no fix names it.

The runner answers with exit code 1 when the clone's folder is gone, which is also
git's answer for a missing tag. The runner's own text tells them apart.

## Weaker than it looks

- Over ssh it reads the tag of the operator's clone. A tag that was moved on the remote
  and not fetched again gives the older file, while the build takes the newer one.
- Docker Compose does not read the template here. One that is no valid Compose file
  passes when its name, blanks and labels are right.

## Tests

The cases are in `src/checks/local.test.ts`, some of them with the real git over a scratch
repo with tags. `src/checks/local-on-host.test.ts` has those for the host: one reads a
scratch clone with the real git while the test runs in another folder, and one gives the
real runner a folder that is gone. `src/steps/switch.test.ts` covers where the step reads
the template in each mode, and what it does with a gap.
