---
plan: fix-parse-error-body
title: A request body that cannot be read stays out of the log
package: @open-tomato/service-express
level: patch
---

- error handler: the error of a body parser is reported without the request's raw body, in the log line, `errors.onError`, `errors.format` and the error handed to a host app. A body that does not parse is logged and answered with the fixed message `The request body could not be parsed`, still 400 `BAD_REQUEST`; the parser's own message can quote the body. The reported error is still a `SyntaxError` with `type` `entity.parse.failed`, so code that tested `'body' in err` should test `type`
