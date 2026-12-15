# Create a route: one API endpoint in a Next.js app set up on the core

Create-route adds one endpoint to an app that already has the core: its
contract, its route file, its entry in the operations list and its test. The
routes of `examples/next-hello/` are the reference. Each route answers through
the envelope, awaits `ensureStarted()` before it touches a dependency, and
appears in `/api/docs` with the same shape as an Express route.

## 1. Ask

Ask the user these questions in one message, then wait for the answers. Write
no file before they are answered.

1. **Method and path.** One of `GET`, `POST`, `PUT`, `PATCH` or `DELETE`, and a
   path that begins `/api/`. A dynamic segment is written `[name]`, as in
   `app/api/docs/[asset]/route.ts`.
2. **Input.** For `POST`, `PUT` and `PATCH`, the body's fields, each with its
   type, whether it is optional, and a one-line description. For a dynamic
   segment, its name and type. A `GET` with no segment takes no input.
3. **Output.** The fields of the success `data`, each with its type and a
   one-line description. A list is written as the item's fields.
4. **Summary.** One line saying what the operation does. It is the line the
   API document shows.
5. **Dependency.** The database table or the client the route reads or writes,
   or none. A route with no dependency does not call `ensureStarted()`.

Read the answers back as one list, and wait for a yes before writing.

## 2. Check the app

- `src/service/runtime.ts`, `src/api/envelope.ts` and `src/api/operations.ts`
  exist. If one is missing, the core is not set up: go to
  [bootstrap.md](bootstrap.md) first.
- No file exists at the route's `app/api/` path, and `src/api/operations.ts`
  has no entry for the same method and path. An existing one is the user's to
  replace: ask before overwriting it.
- A database table the route reads or writes is in `src/db/schema.ts`, and
  its migration is in `drizzle/`. A route over a table the schema lacks waits
  for the user to add it. A dependency the app does not have is added by
  bootstrap's steps, not here.

## 3. Write the files

Paths are from the app's root. Write them in the order below.

The blocks are templates for one example resource, `orders`: a list at
`GET /api/orders`, a create at `POST /api/orders` and one order at
`GET /api/orders/[id]`. Each block is valid TypeScript as it stands. To write
another resource, replace `Order`, `orders` and `order` in every block alike,
and the `id` segment with the route's own. The table `orders` is the table the
user named. Delete the blocks the answers rule out.

The import paths use `<up>`, which stands for the run of `../` that goes back
to the app's root: one `../` for each directory from the route's directory up
to the root, the `app/` directory included. From `app/api/orders/route.ts`
that is `../../../`; from `app/api/orders/[id]/route.ts` it is `../../../../`.
Replace `<up>` with that run in every import and in the test's mock path.

### The contract

Write `src/api/contracts/orders.ts`. Every field has a `describe`, because the
API document reads the descriptions.

```ts
import { z } from 'zod';

/** One order, as the routes answer it. */
export const OrderSchema = z.object({
  id: z.number().int()
    .positive()
    .describe('The row id, assigned by the database.'),
  item: z.string().describe('What the order is for.'),
}).describe('One order.');

/** The body of `POST /api/orders`. */
export const OrderRequestSchema = z.object({
  item: z.string().describe('What the order is for.'),
}).describe('One order to place.');

/** The `data` of `GET /api/orders`: every order, by ascending id. */
export const ListOrdersResponseSchema = z.array(OrderSchema)
  .describe('Every order, by ascending id.');

/** The dynamic segments of `GET /api/orders/[id]`. */
export const OrderParamsSchema = z.object({
  id: z.string().describe('The order\'s row id.'),
});

/** A parsed `POST /api/orders` body. */
export type OrderRequest = z.input<typeof OrderRequestSchema>;

/** A parsed order. */
export type Order = z.output<typeof OrderSchema>;
```

A route that takes no body has no request schema, and one that answers no
field of its own has no response schema. Drop the lines the answers rule out.

### The route files

Write `app/api/orders/route.ts` for the list and the create, and
`app/api/orders/[id]/route.ts` for the route by id. Export one function per
method the operation has. A route that reads data sets `dynamic` to
`'force-dynamic'`, so the build does not render it once.

The list, a `GET` that reads the database:

```ts
import { asc } from 'drizzle-orm';

import { ListOrdersResponseSchema } from '<up>src/api/contracts/orders.js';
import { answerError, ok } from '<up>src/api/envelope.js';
import { orders } from '<up>src/db/schema.js';
import { ensureStarted, getRuntime } from '<up>src/service/runtime.js';

/** Every request reads the table afresh; Next.js never renders this route at build time. */
export const dynamic = 'force-dynamic';

/**
 * `GET /api/orders`: every order, by ascending id, in the success envelope.
 * It awaits the holder's `ensureStarted()` first, so a lazy start, or a cold
 * function that runs before `register()` resolves, starts Postgres here.
 * Any failure is answered by the envelope's error helper: reported once, and
 * answered in the failure envelope.
 *
 * @param request - The request, read by the error helper for its method, path and trace id.
 * @throws The error itself when the service's `errors.throwOnError` escalates it.
 */
export async function GET(request: Request): Promise<Response> {
  try {
    await ensureStarted();
    const rows = await getRuntime().deps.postgres.client.db
      .select({ id: orders.id, item: orders.item })
      .from(orders)
      .orderBy(asc(orders.id));
    const parsed = ListOrdersResponseSchema.safeParse(rows);
    if (!parsed.success) {
      // The core answers a `ZodError` as the caller's 422; an answer off the contract is this service's fault.
      throw new Error('an order row is off the contract', { cause: parsed.error });
    }
    return ok(parsed.data);
  } catch (error) {
    return answerError(error, request);
  }
}
```

The create, a `POST` that takes a body. A body that is not JSON, or one the
contract refuses, is the caller's 422: the core answers a `ValidationError`,
and a `ZodError` it reads through `zodToValidationError`, with the field
errors. The create answers 201 through the second argument of `ok`:

```ts
import { ValidationError } from '@open-tomato/service';

import { OrderRequestSchema, OrderSchema } from '<up>src/api/contracts/orders.js';
import { answerError, ok } from '<up>src/api/envelope.js';
import { orders } from '<up>src/db/schema.js';
import { ensureStarted, getRuntime } from '<up>src/service/runtime.js';

/**
 * `POST /api/orders`: places one order. The body is parsed with the
 * operation's request contract before any dependency is touched.
 *
 * @param request - The request, its body read as JSON.
 * @throws The error itself when the service's `errors.throwOnError` escalates it.
 */
export async function POST(request: Request): Promise<Response> {
  try {
    let body: unknown;
    try {
      body = await request.json();
    } catch (cause) {
      throw new ValidationError('The request body is not JSON.', undefined, { cause });
    }
    const parsed = OrderRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw parsed.error;
    }
    await ensureStarted();
    const [row] = await getRuntime().deps.postgres.client.db
      .insert(orders)
      .values(parsed.data)
      .returning({ id: orders.id, item: orders.item });
    return ok(OrderSchema.parse(row), { status: 201 });
  } catch (error) {
    return answerError(error, request);
  }
}
```

The route by id takes its segment from `context.params`, which Next.js 16
hands over as a promise, and parses it with the params contract before use:

```ts
import { NotFoundError } from '@open-tomato/service';
import { eq } from 'drizzle-orm';

import { OrderParamsSchema, OrderSchema } from '<up>src/api/contracts/orders.js';
import { answerError, ok } from '<up>src/api/envelope.js';
import { orders } from '<up>src/db/schema.js';
import { ensureStarted, getRuntime } from '<up>src/service/runtime.js';

/** Every request reads the table afresh; Next.js never renders this route at build time. */
export const dynamic = 'force-dynamic';

/** The route's dynamic segments, as Next.js hands them over. */
export interface OrderRouteContext {
  readonly params: Promise<{ readonly id: string }>;
}

/**
 * `GET /api/orders/[id]`: one order, in the success envelope. A segment that
 * is not an order's id is answered as a 404, with a message that does not
 * echo it.
 *
 * @param request - The request, read by the error helper for its method, path and trace id.
 * @param context - The route's dynamic segments.
 * @throws The error itself when the service's `errors.throwOnError` escalates it.
 */
export async function GET(request: Request, context: OrderRouteContext): Promise<Response> {
  try {
    const parsed = OrderParamsSchema.safeParse(await context.params);
    if (!parsed.success) {
      throw new NotFoundError('No such order');
    }
    await ensureStarted();
    const [row] = await getRuntime().deps.postgres.client.db
      .select({ id: orders.id, item: orders.item })
      .from(orders)
      .where(eq(orders.id, Number(parsed.data.id)));
    if (row === undefined) {
      throw new NotFoundError('No such order');
    }
    return ok(OrderSchema.parse(row));
  } catch (error) {
    return answerError(error, request);
  }
}
```

Every `catch` is `answerError`, and no route writes an error body of its own.
Nothing under `src/` imports `next`; the route files are the only place that
does.

### The operations list

Add one entry to the `OPERATIONS` array in `src/api/operations.ts` for each
exported method, and the contract's names to its import beside the others.
The `request` key is present only for an operation with a body, and `params`
only for a dynamic segment. The create's entry, for example:

```ts
export const OPERATIONS: readonly Operation[] = [
  // ... the entries already listed, unchanged
  {
    method: 'POST',
    path: '/api/orders',
    summary: 'Place one order.',
    request: OrderRequestSchema,
    response: OrderSchema,
  },
];
```

The list has no `request` and answers `ListOrdersResponseSchema`; the route by
id has `params: OrderParamsSchema` and answers `OrderSchema`. The API document
reads this list, so a route missing from it is missing from `/api/docs`.

Also add each operation's line to the list in `src/api/operations.test.ts`:
that test compares the whole list by name, so it fails until the new lines are
there.

### The test

Write `app/api/orders/route.test.ts` beside the route. The test mocks the
runtime module, so it runs without Postgres. It asserts the status and the
parsed body of each answer, not the dependency's internals. The list's test:

```ts
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ListOrdersResponseSchema } from '<up>src/api/contracts/orders.js';

import { GET } from './route.js';

/** The faked holder's state, read by the mocked runtime module. */
const held = vi.hoisted(() => ({
  deps: {} as Record<string, unknown>,
}));

vi.mock('<up>src/service/runtime.js', () => ({
  getRuntime: () => ({ deps: held.deps }),
  ensureStarted: async () => {},
}));

/** A fake table whose select runs `rows` through `orderBy`, or rejects it with `failure`. */
function fakeDb(rows: unknown[], failure?: Error) {
  return {
    select: () => ({
      from: () => ({
        orderBy: async () => {
          if (failure !== undefined) throw failure;
          return rows;
        },
      }),
    }),
  };
}

beforeEach(() => {
  held.deps = {};
});

describe('GET /api/orders', () => {
  it('answers the data in the success envelope', async () => {
    // Arrange
    held.deps = { postgres: { client: { db: fakeDb([{ id: 1, item: 'Tea' }]) } } };

    // Act
    const response = await GET(new Request('https://app.example.com/api/orders'));

    // Assert
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ success: true, data: [{ id: 1, item: 'Tea' }] });
    expect(ListOrdersResponseSchema.safeParse(body.data).success).toBe(true);
  });

  it('answers a failure in the failure envelope, with no detail of the error', async () => {
    // Arrange
    held.deps = {
      postgres: { client: { db: fakeDb([], new Error('connect ECONNREFUSED example.com:5432')) } },
    };

    // Act
    const response = await GET(new Request('https://app.example.com/api/orders'));

    // Assert
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      success: false,
      error: { name: 'Error', message: 'An unexpected error occurred' },
    });
  });
});
```

For the create, the test sends a body the contract refuses and asserts a 422
with the `VALIDATION_ERROR` body, and a valid body with a 201. For the route by
id, it asserts a 404 for an id no row has. Each test builds its request with
`new Request(url, { method: 'POST', body: JSON.stringify(value) })`, or the
url alone for a `GET`.

## 4. Wire package.json

Nothing. A route adds no script and no package. A route that needs a package
the app lacks is the user's install, and the package is named only after the
dependency vetting step.

## 5. Verify

- Run the app's type check, such as its `check-types` script, which the example
  runs as `tsc --noEmit -p tsconfig.json`. Fix what it reports in the files this
  action wrote, and report anything it reports elsewhere.
- Run the app's tests, such as its `test` script. The route-coverage test in
  `src/api/route-coverage.test.ts` fails when a route file exports a method no
  operation lists, or an operation has no route file, so a missed entry shows
  there.
- Request the route, and read `/api/docs` for the new operation. Its summary
  and its schemas should match what the user answered.
- Report the files written, the answers the user gave, and anything the check
  left open.
