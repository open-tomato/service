# checks/app-folder

Reads the listing of an app's folder on the host, and checks the folder and the two
files in it that only the operator writes. It runs no command: `switch/folder` asks
for the listing, and `checks/remote` reads the owner of `data` from it.

## Reading the listing

`parseListing` reads the mode and the owner. sftp prints each entry with its
whole path, and a name cannot hold a slash, so the folder's own path marks where
a name starts. That keeps a file called `old .env` from passing for `.env`.

sftp ends with 0 for a path that is a file or a dangling link, and prints that
one line. No entry in the listing therefore means the path is not a folder,
since a real one always shows `.`.

## A missing folder and an unreadable one

`checkAppFolder` keeps the two apart. The files of a folder that does not exist are
known to be missing, so its listing is empty and each file is reported with its own
fix. A folder that cannot be read has no listing, and nothing is said about its files.

## Tests

`src/checks/app-folder.test.ts` covers the listing. The findings are covered through
their users, in `src/checks/remote.test.ts` and `src/switch/folder.test.ts`.
