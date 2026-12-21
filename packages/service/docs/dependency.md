# dependency

`createDependency` turns lifecycle hooks into a `Dependency`: any resource,
such as a database pool, a cache or a queue, that a service starts, stops
and reports on through one surface. Given a `client`, it answers a
`TypedDependency<T>` whose `client` carries the resource with its type.

## Lifecycle

The status starts `stopped` and changes only through the lifecycle:

- `start()` moves to `starting`, runs `onStart`, and lands on `running`, or
  on `error` when `onStart` rejects. Starting a dependency that is
  `running` or `starting` throws; one in `error` may start again.
- `stop()` moves through `stopping` to `stopped` once `onStop` settles,
  even when it rejects. Stopping a stopped or stopping dependency is a
  no-op.
- `pause()` and `resume()` move between `running` and `paused` through
  `onPause` and `onResume`; either landing in `error` when its hook
  rejects, and either throwing from any other status.

`healthDetail()` is carried when given, and stays synchronous.

## check and required

A dependency can carry two more options, both optional, and both left for a
health runner to read:

- `check(signal)` resolves when the dependency still works and rejects when
  it does not. It is carried onto the returned object as given and is
  absent when not given. Nothing in the lifecycle calls it, and its verdict
  never changes `status`: a running dependency whose check rejects still
  reads `running`. The runner holds the verdict instead.
- `required` says whether the dependency counts towards readiness. Unset,
  it reads `undefined`, which counts: a database, a cache or a queue counts
  by default. It is read-only on the returned object, and assigning to it
  throws.

The signal aborts when the check outlasts its timeout. A check that honours
it gives back what it holds, such as a pool connection. A check over a
driver throws the driver's fault code only, never its message, which can
carry the connection's address.

## Usage

```ts
import { createDependency } from '@open-tomato/service';

declare const pool: {
  connect(): Promise<void>;
  end(): Promise<void>;
  query(sql: string, opts: { signal: AbortSignal }): Promise<unknown>;
};

const db = createDependency({
  name: 'postgres',
  client: pool,
  async onStart() { await pool.connect(); },
  async onStop() { await pool.end(); },
  async check(signal) {
    try {
      await pool.query('select 1', { signal });
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      throw new Error(typeof code === 'string'
        ? code
        : 'DB_CHECK_FAILED');
    }
  },
});

await db.start();
await db.check?.(AbortSignal.timeout(2_000));
```

## Tests

`src/dependency.test.ts` drives each transition and each invalid one with
hooks that record their calls or reject. For `check` it covers its absence,
the signal reaching the given check, a rejecting check leaving `running`
as it was, the lifecycle never calling it, and a typed dependency carrying
it. For `required` it covers unset, `true` and `false`, and an assignment
that throws.
