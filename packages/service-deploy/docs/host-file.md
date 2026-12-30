# host-file

Makes the Compose file of one slot out of the app's template, and reads from a
file on the host which version it starts. The names that go into it are made here
too: the slot, the end of the instance names and the repo's path.

An app has two slots, `a` and `b`, each a Compose project of its own. A new
version starts in the slot that is not running, beside the old one.

The module is pure but for the default random source. It gets the template's text
from the caller, and neither reads nor writes a file.

## The blanks

The template is `deploy/compose.yaml` in the app's repo. The package has no YAML
parser, so the template is filled as text.

| Blank | Filled with |
|---|---|
| `${APP_TAG}` | the tag |
| `${APP_SLOT}` | `a` or `b` |
| `${INSTANCE_SUFFIX}` | six lowercase letters or digits, new for each deploy |
| `${DEPLOY_ID}` | the deploy's ID |
| `${APP_REPO}` | the repo's path without its host, such as `acme/orders-app` |

Every other variable stays, `${APP_ID}` and `${REGISTRY}` among them: Compose
reads those from the host's `.env`.

`$$` is Compose's way to write a plain `$`. So `$$DEPLOY_ID` and `$${DEPLOY_ID}`
are no blanks and stay as they are: the container's own shell reads them.

## What is refused

`fillTemplate` answers with the first problem it finds, in this order, and never
throws. A problem names a blank or a label and quotes nothing else of the
template.

1. **`name:` is not `${APP_ID}-${APP_SLOT}`.** Both slots could then be one Compose
   project, and the new version would replace the old one in place. It has to be
   there once, at the top level. Quotes and a comment after it are fine.
2. **A blank is there in another form**, such as `$APP_TAG` or `${APP_TAG:-x}`.
   Compose would fill it from the host's `.env`, or with the default, and the
   container could run under a wrong name or version.
3. **A blank is missing.**
4. **One of the labels `open-tomato.app`, `.role`, `.slot`, `.instance` and
   `.deploy` is missing.** A deploy finds its containers by them, and the
   listing of containers reads all five. The labels `.repo` and `.version` are
   not asked for.

A line that holds only a comment counts for none of this. Its blanks are filled in
all the same.

## What it cannot see

The checks read text, not services:

- A blank or a label counts when it is there once. A template that sets the labels
  on `serve` and not on `mcp` passes.
- A label's value is not checked, only that the label is set.
- **Quote a tag that stands alone**, as in `SERVICE_VERSION: "${APP_TAG}"`. The tag
  is in the text before YAML is parsed, so an unquoted `1.10` is the number 1.1.

## The header

The first line of a filled file is

```text
# service-deploy app=orders tag=v1.4.0 slot=a deploy=orders-20261116-143552
```

It holds the running slot, and the tag a rollback goes back to. `readHeader` reads
that line and no other. It gives `undefined` when the line has another form, since
the file was then not written by a deploy, or was edited. The host's answer is
checked like input: the tag and the app ID fit the patterns of `src/input.ts`, the
slot is `a` or `b`, and the deploy ID is the app's ID with a date and a time.
`isDeployOf` is that last check alone, which the `switch` step makes of its own ID.

It does not know which app was asked for. Whether the header names that one is for
the caller to compare.

## The names

`instanceSuffix` takes its randomness as an argument, a function that picks a whole
number below a limit, so a test can fix it. The default is `randomInt` of
`node:crypto`.

`appRepo` leaves the host out, because the value ends up in a container's label.
It keeps every part of the path, so a repo in a subgroup gives `acme/shop/orders`.

## Tests

`src/host-file.test.ts` works on `tests/fixtures/compose.yaml`, a template with the
services `serve` and `mcp`. It compares the whole filled file, then changes one
thing of the fixture at a time: the name, each blank taken out, each blank in seven
other forms, each label taken out. The helper that changes the fixture fails when
the text it is to replace is not there, so no case passes on an unchanged template.
The header is changed one value at a time, and an ID from `deployId` is read back.
