# checks/app-folder

Reads the listing of an app's folder on the host, and checks the folder and the two
files in it that only the operator writes. It runs no command: `switch/folder` asks
for the listing, and `checks/remote` reads the owner of `data` from it.

## Reading the listing

`readListing` reads the mode and the owner of each entry. What it reads depends on
who listed: sftp when the host has an alias, `ls` on the host itself.

`parseListing` reads sftp, which prints each entry with its whole path. A name
cannot hold a slash, so the folder's own path marks where a name starts. That keeps
a file called `old .env` from passing for `.env`.

`parseLs` reads `ls -lan`, which prints bare names. Everything after the one space
behind the date is the name, so its own spaces stay. A link is printed with its
target, as in `data -> /mnt/data`, and is read as `data`. Only a link loses what
follows the arrow, since a plain file can be called `.env -> kept`.

## A missing folder and an unreadable one

`checkAppFolder` keeps the two apart. The files of a folder that does not exist are
known to be missing, so its listing is empty and each file is reported with its own
fix. A folder that cannot be read has no listing, and nothing is said about its files. A
path that is no folder has none either, and its own finding.

| The path is | sftp | `ls`, given a slash at the end |
|---|---|---|
| missing | fails with `not found` | fails with `No such file or directory` |
| not readable | fails | fails with `Permission denied` |
| a file | ends with 0 and prints that one line, with no `.` | fails with `Not a directory` |
| a link to nothing | as a file | as missing |

`ls` also fails when it cannot read one entry, such as a file that was removed
meanwhile or anything in a folder with the mode 444. The path in such an error ends
in the entry's name and not in a slash, so the folder does not pass for a missing
one. It counts as a folder that could not be listed.

On the host, `ls` that ends with 0 and prints nothing that can be read is a failed
listing too, and never a file.

## Weaker than it looks

A link whose own name holds ` -> ` is read up to the first one, so a link called
`.env -> old` passes for `.env` on the host. sftp prints no target, and reads such a
name whole.

## Tests

`src/checks/app-folder.test.ts` covers both listings, and `checkAppFolder` in both
modes. It also runs the `ls` of the machine over scratch folders, on Linux only: names
with a space, links, a file, a missing folder and two that cannot be read, in an
environment that asks `ls` for other dates and quoted names. The two unreadable ones
are skipped for root, who can read them.

The answers of `ls` in the table were compared between GNU's and the uutils one that
some distributions ship. The findings are also covered through their users, in
`src/checks/remote.test.ts` and `src/switch/folder.test.ts`.
