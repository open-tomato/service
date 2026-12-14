# request-log

The `requestLog` config and the header picker behind a request's log line:
which headers the line keeps, by name and by prefix, and which credential
headers it always hides. The module imports no framework and no Node API. It
takes `REDACTED` from `log-filter.ts`, so a hidden credential reads the same
as a value a scope rule hid.

## Why the line keeps a short list

A request's log line is written for every request, so it carries only the
headers that help a reader: the client, the content and what it accepts. The
picker works on the header names, not on a rule over the finished line. A
config can add a header to the list, and it can never add a credential.

Three rules, in the order the picker applies them:

- A credential header is always kept as a key, with the value `'[redacted]'`.
  The credential headers are `authorization`, `proxy-authorization`, `cookie`,
  `set-cookie` and `x-api-key`. No allow list, prefix or config reaches them.
- A header that `deny` names is dropped. `deny` wins over `allow` and over
  `prefixes`.
- A header that `allow` names, or whose name starts with one of `prefixes`, is
  kept. Any other header is dropped.

Names are matched without regard to case, and they come out lowercased. The
picker returns a new record and never changes the headers it is given.

## The default allow list

With no `headers.allow`, the picker keeps `user-agent`, `content-type`,
`content-length` and `accept`. An `allow` list given in the config replaces
that default; it does not add to it. `prefixes` adds to the list whatever
`allow` holds.

## The config

`RequestLogConfig` has one optional part, `headers`, with three lists:

- `allow`: the header names kept by name.
- `deny`: the header names dropped by name.
- `prefixes`: the name prefixes that keep a header.

`RequestLogConfigSchema` parses the config and lowercases every name at parse.
The schema is the `requestLog` key of `BaseServiceConfigSchema`, so a service
that parses its config gets the same picker a direct call would.

## AppError's toString()

The error text that goes on a log line comes from `AppError.toString()`. It
returns one line, `<name>: <message> (<code>)`, where the name is the error's
class name. Details are left out, so the text is safe to put on a log line.
A subclass that wants other text can override `toString()` again.

The text is the standard `toString()` every error already has. The module does
not bind a second method for logging.

## How it is tested

`src/request-log.test.ts` covers the schema first: a header list that is not
an array of strings is refused, names are lowercased at parse, and an empty
config is accepted. Then the picker: a credential is redacted even when `allow`
names it, every credential header is redacted whatever its case, `deny` beats
both `prefixes` and `allow`, an unlisted header is dropped, a prefix keeps a
custom header, the default list applies with no config and is replaced by a
given `allow`, names match without regard to case, and the input is never
changed.

`src/request-log.integration.test.ts` runs the config through
`BaseServiceConfigSchema` and checks that the parsed, lowercased lists filter
the headers.

`src/errors.test.ts` covers `AppError.toString()`: the details are left out,
and a subclass may override it again.

## Usage

Keep the headers a service's request lines carry, and keep a tenant header by
prefix:

```ts
import { requestHeaderFilter } from '@open-tomato/service';

const filter = requestHeaderFilter({ headers: { prefixes: ['x-tenant-'] } });
filter({
  'User-Agent': 'curl/8',
  Authorization: 'Bearer fake-token-abcd',
  'X-Tenant-Id': 'acme',
});
// { 'user-agent': 'curl/8', authorization: '[redacted]', 'x-tenant-id': 'acme' }
```

Put an error's one-line text on a log line:

```ts
import { NotFoundError } from '@open-tomato/service';

const err = new NotFoundError('order not found', { orderId: 'o-1' });
String(err); // 'NotFoundError: order not found (NOT_FOUND)'
```
