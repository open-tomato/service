# apps-file

Reads what the deploy host's own apps file says of one app, for a deploy that runs
on that host. The file says which repo an app's tags are built from. It takes the
place that `package.json` has in a deploy from a clone.

It is a JSON object keyed by app ID:

```json
{ "orders": { "repository": "https://git.example.com/acme/orders.git" } }
```

`readAppEntry` gives the app's ID as `name` and the URL as `repository`, which is
the `manifest` of an `InputSource`. The URL is held to the rules of `readRepoUrl` in
the `input` module, the same ones as for `package.json`, and comes back in the
form that a deploy uses: without a `git+` prefix and with `.git` at its end. A
`repository` may also be an object with a `url`. No other field of an entry, and no
other app's entry, is looked at.

The caller checks the app's ID and that the path is absolute before it calls.

## What is refused

| What is found | What the problem says to do |
|---|---|
| no file at the path | correct the path, or create the file |
| a file that cannot be opened or read | put a regular file there that the user of the deploy can read |
| a folder, a pipe or a device | put a regular file there |
| a file that its group or others can write | check what it says, then take that right away |
| a text that is not JSON | correct it, with no comments and no trailing commas |
| JSON that is not an object, a list included | make it an object keyed by app ID |
| no key of its own for the app | check the ID, or add the app |
| an entry that is not an object, such as the URL alone | make it an object with a `repository` |
| a `repository` that `package.json` could not hold either | set it to a plain `https:` URL, without a user name or a password |

A problem is a text of two lines: what is wrong, then what to do. It repeats
neither the path, nor the app, nor anything the file holds. The message of the JSON
parser is left out because it quotes the text around the fault, which can be a
password in a URL. An error of the system adds its code alone, such as `EACCES`.

An app is looked up as an own key of the object. `constructor` is a name that an
app may have, and every object inherits something under it.

## Who may write the file

Whoever can write the file chooses which repo a tag deploys. So a file with a mode
such as `0620`, `0602` or `0666` is refused before its text is read, while `0644` and
`0600` pass.

The mode is all that is checked. These are left to the locked command, the one
that the host lets a workflow start, and to whoever sets it up:

- **The owner of the file.** The owner can write it, or give themselves the right
  to. The locked command keeps it owned by root.
- **The folders above it.** Whoever can write one of them can put another file, or
  another folder, in its place. They have to be as closed as the file.
- **A link.** It is followed, and the type and the mode are those of the file it
  leads to. The folders above the link and above that file both count.

## One opening

The file is opened once. Its type, its mode and its text all come from that
handle, so they belong to one file even when another takes its place at the path in
between. A check of the path followed by a read of the path would leave room for
that.

It is opened with `O_NONBLOCK`. Opening a pipe to read it otherwise waits until
something writes to it, and the type is only known once it is open.

## Tests

`src/apps-file.test.ts` reads real files in a scratch folder. Every problem it gets
is checked for two lines, for the scratch folder's path and for a marker that
stands in the refused files. The parser's message is taken from a parse of the same
text, and has to be absent.

The case of the one opening puts a file with mode `0666` and another repo in place
right after the mode was read, and expects the first file's repo; reading the path
again afterwards has to be refused. The pipe is a real one, made with `mkfifo` and
without a writer, and its case fails by its time limit when the opening waits. The
file that this user cannot read is skipped for root, who can read every file.
