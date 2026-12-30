# checks/template

Reads the app's Compose template at the tag and checks that it can be filled in. `check`
reports the finding, and the `switch` step also uses the text. Both read it the same way,
so a template that the switch would refuse stops a deploy before the builds.

The file is read from the tag, since the one in the folder can differ.

`git show` ends with 128 for a tag that is not in the clone and for a file that is not
in the tag, and its text follows the operator's language. `git rev-parse` ends with 1
for a missing tag alone, so it tells the two apart. Both run at once.

| Gap | Fix |
|---|---|
| the tag is not in this clone | `git fetch --tags` |
| the tag holds no such file | add it, and deploy a tag that holds it |
| `fillTemplate` refuses it | the fix that `host-file` gives |
| git could not read the repo, or did not end by itself | run the check inside a clone |

The path starts at the folder the command runs in, so an app in a subfolder of its repo
has its template in that subfolder. The template is filled with a made-up slot, deploy
ID and suffix, and the result is thrown away. The text that `readTemplate` gives is the
one that is not filled in, and there is none with a gap.

## Weaker than it looks

- It reads the tag of this clone. A tag that was moved on the remote and not fetched
  again gives the older file, while the build takes the newer one.
- Docker Compose does not read the template here. One that is no valid Compose file
  passes when its name, blanks and labels are right.

## Tests

The cases are in `src/checks/local.test.ts`, some of them with the real git over a scratch
repo with tags. `src/steps/switch.test.ts` covers what the step does with a gap.
