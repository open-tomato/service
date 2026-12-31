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

### A start and a stop that overlap

A `stop()` can come while `onStart` still runs, for example when a restart
overlaps the rollback of a failed start. `onStop` then runs before the
resource is open, so on its own it would leave open what `onStart` opens
later. Once the overtaken `onStart` resolves, the last call decides:

- **The last call was a stop.** The dependency stays `stopped`, and `onStop`
  runs once more to close what was opened. A hook such as `() => pool.end()`
  can therefore be called twice. The overtaken `start()` rejects with "was
  stopped while it was starting"; when that second `onStop` rejects within 10
  seconds, its error is the `cause`.
- **The last call was a newer start.** Nothing is closed, the overtaken
  `start()` resolves, and the newer one sets the status. So a restart of a
  dependency that is starting does not fail the start that began it. When
  the newer one has failed by then, the dependency reads `running` on what
  the older one opened. When it fails later, the status is `error`, as after
  any failed start.

An overtaken `onStart` that rejects leaves the status alone, and its
`start()` rejects with that error.

A `start()` that comes while an `onStop` runs reads `starting` and waits for
it before it calls `onStart`, so the two hooks do not work on the resource at
once. A close can hang, so the wait ends after 10 seconds. When that close
settles later all the same, it may have taken the new resource down, so the
dependency reads `error` and a health poll starts it again. Two restarts that
overlap in their stop end with the dependency open, and the second `start()`
to come rejects with "already starting".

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
that throws. For a stop during a start, gates hold the hooks open: the late
close and its order after the stop, a start that fails late, a close that
rejects, two overtaken starts with one close, a newer start that runs, is in
progress or has failed, a start that comes during a stop or a late close, a
stop that comes while it waits, two overlapping restarts, and a close that
hangs, on fake timers.
