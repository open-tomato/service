# tag-clone

Fetches one tag of an app's repo into a temporary folder, for a deploy that runs on the
host itself. That deploy starts outside any clone, and `readTemplate` reads
`deploy/compose.yaml` from one.

`withTagClone` runs a function with a `TagClone`, which is the `onHost` of an
`InputSource`, and gives back what the function gives:

1. It makes a new folder of mode 700 in the system's folder for temporary files, which
   `TMPDIR` names when it is set. Its name is `service-deploy-` and six characters.
2. It runs `git init` there, and then
   `git fetch --depth 1 <repository> refs/tags/<tag>:refs/tags/<tag>`.
3. It runs the function with the folder.
4. It removes the folder, whether the function returned or threw.

The fetch brings one commit and what it holds, and nothing is checked out: a file is
read from the tag, with `git show`. The tag and the URL come from the checked input and
are not checked again.

## When there is no clone

The function runs all the same, with a reason in place of the folder. So the deploy goes
on to `check`, which names every gap at once and shows the reason in `compose-template`.

| What went wrong | The reason |
|---|---|
| the folder cannot be made | this machine could not make a folder for the clone |
| `git init` fails | git could not make a repo in the folder for the clone |
| `git init` runs out of time | git did not answer in time |
| the fetch is refused: no such tag, no access, no network | the tag could not be fetched from the app's repo |
| the fetch runs out of time | the app's repo did not answer in time |
| git is missing, or a signal ends it | git could not be started on this machine, or was stopped before it answered |

A reason is a clause that ends a sentence of `readTemplate`. It quotes nothing that git
printed, since that can hold the repo's URL and the server's own words. The first
failure ends the work: after a failed `git init` there is no fetch. After any of them the
folder is removed before the function runs.

## Time limits

`git init` has the usual limit of a git command. The fetch has 3 minutes, since it brings
the files of a whole commit.

The runner stops git alone. The program that git started to talk to the server stays, with
the environment of the fetch, until the server closes the connection. The folder is
removed without waiting for it.

## The token

The fetch logs in with `GIT_AUTH_TOKEN` from the given environment, through the `login` of
`gitCommand`: as git settings in the environment of that one command. `git init` does not
get it, no argument holds it, and git writes it to no file of the folder.

## A folder that stays

**It cannot be removed.** `onLeftover` gets the folder's path, once. The function's result,
or what it threw, is passed on as if the folder were gone. Some of its files can be gone.

**The process is killed.** Ctrl-C, a hangup and any other signal that ends the process
end it before the removal, and nobody is told. The folder then stays in the system's
folder for temporary files, as `service-deploy-` and six characters. The next deploy makes
a folder of its own and does not look for old ones. Remove such a folder by hand when no
deploy runs.

What is in it is a `.git` with the app's source at one tag, that of a private repo too, and
the repo's URL in `FETCH_HEAD`. There is no token in it. Its mode keeps other users out.
The `stage` phase names its temporary folder the same way; that one holds a
`compose.next.yaml` and no `.git`.

## Tests

`src/tag-clone.test.ts` points `TMPDIR` at a scratch folder, so a folder that stays is seen
by listing it. With the fake runner it compares both commands whole, and looks for the token
in the arguments and in the environment of each. The mode is read under a umask of 0, which
takes nothing from it. Text in what the fake git prints has to be absent from each reason.

A folder that cannot be removed holds a folder without the right to write. Root can remove
that too, so these cases are skipped for root.

The real git fetches an annotated and a lightweight tag from a scratch repo with a commit
before the tags and one after. Its settings are the test's own, and an `insteadOf` among
them leads the app's `https:` URL to the scratch repo, so the arguments are those of a real
deploy. Every file of the clone is searched for the token. One more case asks for a tag that
is not there, and one asks a server on this machine that never answers, with the limit cut
to one second.

Two things were tried by hand, with Node 24.18 and git 2.53. SIGINT, SIGTERM, SIGHUP and
SIGKILL each left the folder. The program that talks to the server outlived a stopped fetch
over `http:`, and ended when the server hung up.
