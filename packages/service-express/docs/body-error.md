# body-error

`withoutRequestBody(error)` gives the error handler the error to report when a
body parser refused a request. The parser's error holds what the caller sent,
so the handler reports a replacement without it. Every other error comes back
as the same object.

## What a body parser puts on its error

`express.json` and `express.urlencoded` come from body-parser. When it has read
a body and then refuses it, it sets the whole raw body on the error as `body`,
beside its own `type` and the HTTP `status`. The logger's `err` serializer
copies every enumerable field of an error, so the body would be written with
the line.

The text of the error can carry the body as well. `JSON.parse` quotes the
input in its message: Node answers `{"name":ada}` with `Unexpected token 'a',
"{"name":ada}" is not valid JSON`, and Bun names the unquoted word. The message is also the first line of the stack, the log
line's message, and the message of the response.

## The rule

- **A body that did not parse** (`type` is `entity.parse.failed`) becomes a
  new `SyntaxError` with the message `The request body could not be parsed`.
  It keeps the parser's `type`, `status`, `statusCode` and `expose`, so it
  still answers 400 `BAD_REQUEST`. The original is not kept as `cause`, because
  the serializer follows causes.
- **A `SyntaxError` out of a `verify` function** gets the same treatment, with
  its own `type`: a `verify` that parses the body itself throws the same
  quoting message.
- **Any other error with the raw body** becomes a copy of the same class, with
  its message, stack and other fields, without `body`, `cause` and `errors`.
  The last two go because a `verify` that wraps a `JSON.parse` failure holds
  the quoting message there, and the serializer follows both. A form with too many parameters is
  one, and so is the error a `verify` function throws on purpose, whose class
  and status decide the answer.

An error is taken for a body parser's when it has a `body` of its own, a string
`message`, a string `type`, a number `status` and `statusCode`, and a boolean
`expose`, all of which body-parser sets. The list of `type` values is
not checked, because a `verify` function can set one of its own.

## Why in the Express adapter

- **The core** imports no framework, and `body` and `entity.parse.failed` are
  body-parser's words.
- **The logger** sees a field named `body` on any error and cannot tell the
  request's from one an app put there on purpose. It would also leave the
  body in `errors.onError`, which usually sends the error to a tracker, and in
  the error handed to a host app.
- **Around the parsers `applyMiddleware` mounts**, a wrapper would miss a
  parser an app mounts on a route of its own. Every error passes the handler.

## What onError still gets

`errors.onError`, `errors.format` and a host app under `throwOnError` receive
the replacement. It answers the usual questions: `instanceof SyntaxError`,
`type`, `status`, and the context's method, path and trace id. Code that tests
`'body' in err` to recognise a parse failure should test `type` instead.

## Edge cases

- **The position of the fault is gone** from the response, since the parser
  gives it only inside the message.
- **The stack of a parse failure starts in this module.** The parser's own
  begins with its message.
- **A `verify` function that writes the body into its own message** still has
  it logged: that text is the app's.
- **A `verify` error's cause is not logged.** A `verify` function that needs its
  cause on record logs it itself.
- **A copy has no private fields.** A `verify` error whose getters read a
  `#field` cannot be read through the copy, and answers the generic 500.
- **An app that catches the parser's error before the service's handler** sees
  the original, body included.

## How it is tested

`src/body-error.test.ts` checks each branch, that the original is never written
to, that an error of another realm is recognised, and the values that come back
as the same object. `tests/body-error.integration.test.ts` runs `createService`:
malformed JSON, a form with too many parameters and a refusing `verify`, each
still logged and answered, with the raw body absent from the whole log output,
from what `onError` got and from what the host got.
