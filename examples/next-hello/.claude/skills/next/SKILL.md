---
name: next
description: "Use when setting up @open-tomato/service in a Next.js App Router app, or adding an API route to one."
tags:
  - nextjs
  - app-router
  - service
  - typescript
stack:
  - typescript
  - nextjs
---

# Next.js on @open-tomato/service

This skill sets up the service core in a Next.js 16 app on the Node runtime,
and adds the routes that answer through its envelope. The hello world in
`examples/next-hello/` is the reference. Every file an action writes is the
example's file, copied, or a template the action fills in.

## Pick an action

| The user asks for | Action |
|---|---|
| set up the core in an app that has none of it: the runtime, the logger, a database, a start, the health routes, the API document | [bootstrap.md](bootstrap.md) |
| one more route or endpoint in an app already set up | [create-route.md](create-route.md) |

If the request fits neither, ask which one the user wants before any file is
written.

## Read the app first

Before any action, read the app's `package.json`, its `tsconfig.json`, and
the `app/` and `src/` trees. If `src/service/runtime.ts` already exists, the
core is set up: go to create-route, or report what is there.

## Reading the actions

A code fence under a `<!-- from: <path> -->` line is the example's file at
that path, verbatim. Copy it exactly, changing nothing. A fence with no such
line is a template. Fill in its placeholders, such as `<service id>`, and
delete the lines the user's answers rule out. Write each file at the path
the action names, and ask before overwriting one that already exists.

## Conventions every action keeps

- **Node runtime only.** No `export const runtime = 'edge'`, and no edge
  bundle. The example's target is Node, and so is the app's.
- **`next` is imported only under `app/` and in `instrumentation.ts`.**
  `src/` imports no `next` module, so its code loads outside Next.js, in
  tests and scripts.
- **Every route awaits `ensureStarted()` before it touches a dependency.** A
  cold function can run a route before `register()` resolves. Import
  `ensureStarted` from `src/service/runtime.ts`, so the identity resolves
  beside the start.
- **The envelope.** A route answers a success with `ok(data)` from
  `src/api/envelope.ts`: `{ success: true, data }`. A failure answers
  `{ success: false, error: { name, message } }`. A route's `catch` calls
  `answerError(error, request)`, which reports the error once through the
  core's `reportError` and then answers the envelope. An unknown error shows
  only the generic name `Error` and the core's generic message.
- **The operations list.** Each exported HTTP method of a route file under
  `app/api/` has one entry in `src/api/operations.ts`. Next.js loads a route
  on its first hit, so no route registers itself; the API document reads the
  list.
- **Logs go through the logger.** Use the logger from `src/service/logger.ts`,
  with `workflowLogger` for the domain and scope, and `requestLogger` for a
  request's trace id. Never `console`.
- **A database error is logged by its fault code alone.** `faultCode` from
  `src/service/postgres.ts` reads the code along the `cause` chain. A driver's
  message can carry the connection's address, so it is never logged.
- **An error class of the app's own is told apart by its `name`.** Next.js
  loads the class once for `instrumentation.ts` and once for the routes, so
  `instanceof` in a route reads `false` for an error thrown by a client that
  `register()` created. Export a check beside the class, shaped like the
  example's `isQuotesUpstreamError` in `src/service/quotes-client.ts`. Of the
  core's own classes, `CircuitOpenError` works with `instanceof` from core
  2.3.1, and `AppError` and its subclasses do not.
- **Env is read through `src/config.ts`.** A bad key throws a `ConfigError`
  that names the key, never its value. A connection string is never written
  into a file; it comes from env.
- **Relative imports carry no extension,** as the example's files do.
  Turbopack, Next 16's default bundler, does not map a `.js` import to
  its `.ts` file.
- **Installs are the user's.** Never run an install. Hand the user the line
  and wait for the install to finish before the next file is written.
- **A package the example did not pick is a pick.** The example's
  `PICKS.md` records the packages it chose. Name any other package only after
  the dependency vetting step, and let the user decide.
