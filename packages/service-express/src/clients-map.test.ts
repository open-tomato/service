import type { TypedClient } from '@open-tomato/service';

import { createHttpClient } from '@open-tomato/service';
import { describe, expect, expectTypeOf, it } from 'vitest';

import { buildClientsMap } from './clients-map.js';

/** An SDK with a private member and neither `check` nor `required`. */
class PlainSdk {
  private readonly region = 'eu';

  async describe(): Promise<string> {
    return `region ${this.region}`;
  }
}

/** An SDK with a `check` of its own, which the client's type leaves out. */
class SdkWithCheck {
  private readonly region = 'us';

  async check(): Promise<string> {
    return 'sdk';
  }

  async describe(): Promise<string> {
    return `region ${this.region}`;
  }
}

describe('buildClientsMap', () => {
  it('throws an error naming a client that is not in the list', () => {
    const listed = createHttpClient(new PlainSdk(), { name: 'listed' });
    const missing = createHttpClient(new PlainSdk(), { name: 'missing-api' });
    const clients = buildClientsMap([listed]);

    expect(() => clients.get(missing)).toThrow(
      'Client "missing-api" not found in createService clients array',
    );
  });

  it('returns a client over an SDK with neither key, typed as that class', async () => {
    const client = createHttpClient(new PlainSdk(), { name: 'plain' });
    const clients = buildClientsMap([client]);

    const found = clients.get(client);

    expect(found).toBe(client);
    expectTypeOf(found).toEqualTypeOf<PlainSdk>();
    await expect(found.describe()).resolves.toBe('region eu');
  });

  it('returns a client over an SDK with its own check, typed without check and required', async () => {
    const client = createHttpClient(new SdkWithCheck(), { name: 'own-check' });
    const clients = buildClientsMap([client]);

    const found = clients.get(client);

    expect(found).toBe(client);
    expectTypeOf(found).toEqualTypeOf<Omit<SdkWithCheck, 'check' | 'required'>>();
    // @ts-expect-error -- the SDK's own check is not on the type
    expect(found.check).toBeUndefined();
    await expect(found.describe()).resolves.toBe('region us');
  });

  it('holds clients over both kinds of SDK in one list', () => {
    const plain = createHttpClient(new PlainSdk(), { name: 'plain' });
    const ownCheck = createHttpClient(new SdkWithCheck(), { name: 'own-check' });
    const list: TypedClient<unknown>[] = [plain, ownCheck];

    const clients = buildClientsMap(list);

    expect(clients.get(plain)).toBe(plain);
    expect(clients.get(ownCheck)).toBe(ownCheck);
  });
});
