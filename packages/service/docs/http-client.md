# http-client

`createHttpClient` wraps any SDK or HTTP client in a `Proxy` that runs every
method call through a circuit breaker and a retry, in that order, and serves
the `Dependency` surface on the same object, so a client sits beside the
service's other dependencies.

## Status

A client's status follows its breaker: closed reads `running`, open reads
`error`, half-open reads `degraded`. `stop()` holds it at `stopped` until
`start()` hands it back to the breaker. An open breaker rejects a call with
`CircuitOpenError` without spending any retry.

`opts.name` is required and checked at run time; a missing or blank name
throws `TypeError`. `retry` defaults to 3 attempts with exponential backoff
and no jitter, `circuitBreaker` to a threshold of 5 and a 30 s timeout.

## What a failed call throws

A call rejects with the client's own error, the same object, once the
retries are spent. The client also marks it as an upstream's, so
`toErrorResponse` answers a 4xx it carries with a generic 502: a peer that
answers 404 or 401 refused this service, and its caller did nothing wrong. A
`ZodError` counts too, since a client that parses a peer's body throws one
when the body is wrong.

A peer that says "no such order" has not failed, so let the client's method
return `undefined` for it, and throw where the caller is answered:

```ts
import { createHttpClient, NotFoundError } from '@open-tomato/service';

const orders = createHttpClient({
  async find(id: string): Promise<unknown> {
    const res = await fetch(`http://orders:3000/orders/${id}`);
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`orders answered ${res.status}`);
    return res.json();
  },
}, { name: 'orders' });

export async function readOrder(id: string): Promise<unknown> {
  const order = await orders.find(id);
  if (order === undefined) throw new NotFoundError('order not found');
  return order;
}
```

An `AppError` thrown inside the client's method keeps its status as well,
but it is a failed call like any other: it is tried again until the attempts
run out, and five in a row open the breaker, which then answers 503 to every
caller.

Only the client's own methods are wrapped. A method of an object the client
holds, such as `sdk.orders.find()`, runs without the retry, the breaker and
the mark, and so does a method or an iterator of a value a call returned.
Give each such call a method of its own on the object you wrap.

## check and required

Two more options, both optional, are left for a health runner to read:

- `check(signal)` probes the peer, such as a `fetch` of its ready route
  that rejects on any answer but a 2xx. It is served as given, outside the
  retry and the breaker, so it runs once per call in every breaker state,
  open included, and its verdict never changes `status`.
- `required` says whether the client counts towards readiness. Unset, it
  reads `undefined`, which for a client means it does not count: a peer
  that counted by default would drain every caller, even the endpoints
  that never use it. Mark only an essential peer `required: true`, and give
  that client a check, so its readiness does not flap at every half-open.

Both names always belong to the `Dependency` surface. Left out of the
options, each reads `undefined`, even when the wrapped client has a member
of that name: an SDK's own `check` may mean anything, so a health runner
must never call it by accident. An assignment to `required` on the client
never changes what it reads.

`TypedClient<T>` says the same. Over an SDK with a `check` or a `required` of
its own, it leaves both names out of the SDK's side, so `client.check` is the
optional probe from the options and an unguarded `client.check(signal)` does
not compile. Call the SDK's own method on the SDK itself, not on the client.
To probe through it, say so in the options:
`check: async () => { await sdk.check(); }`.

Such a client does not stand in for the SDK's class where that class's own
`check` or `required` is expected. A client over an SDK with neither name is
typed `T & Dependency` and stays assignable to the class, private members
included.

Two services that mark each other required, each checking the other's
ready route, never come back after an outage: avoid a cycle of required
peers.

## Usage

```ts
import { createHttpClient } from '@open-tomato/service';

declare const authSdk: { verify(token: string): Promise<boolean> };

const auth = createHttpClient(authSdk, {
  name: 'auth',
  required: true,
  async check(signal) {
    const res = await fetch('https://auth.example.com/health/ready', { signal });
    if (!res.ok) throw new Error(`AUTH_NOT_READY_${res.status}`);
  },
});

console.info(auth.name, auth.required); // auth true
```

## Tests

`src/http-client.test.ts` drives the proxy over fake SDKs whose methods are
mocks: values and arguments passing through, the status following the
breaker and `stop()`, retries before a breaker failure, an open breaker
spending no retry, and the name rule. For `check` it covers its absence,
the signal reaching the given check and not the SDK, a check running once
while the breaker is open, a rejecting check leaving the status as it was,
and a given check served before the SDK's own. For `required` it covers
unset, `true` and `false`, an assignment that changes nothing, and the
option types. Over an SDK with its own `check` and `required` it covers
both names reading from the options alone, a health run that never calls
the SDK's `check`, and a given check that calls it on purpose.

The type has cases of its own, which `check-types` proves rather than the
test run: over such an SDK an unguarded `check` call is refused and a guarded
one compiles, and `required` reads as an optional flag even where the SDK's
is a string. A client over a class with a private member and neither name is
assignable to that class, and one `TypedClient<unknown>[]` holds both kinds.
