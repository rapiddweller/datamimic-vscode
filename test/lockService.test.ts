// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { describe, expect, it } from 'vitest';
import type { LockGrant, LocksApi } from '../src/core/workspace/locksApi.js';
import { LockService } from '../src/core/workspace/lockService.js';

const PATH = 'datamimic.xml';
const grant = (generation: string): LockGrant => ({ generation, renewAfterSeconds: 30 }) as LockGrant;
const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

/** A platform that grants leases when the test says so. */
function slowPlatform() {
  const released: string[] = [];
  const pending: Array<(value: LockGrant) => void> = [];
  const wait = () => new Promise<LockGrant>((resolve) => pending.push(resolve));
  const api = {
    acquire: wait,
    takeover: wait,
    release: async (_ref: unknown, generation: string) => {
      released.push(generation);
    },
    heartbeat: async () => {
      throw new Error('A closed workspace must not renew a lease.');
    },
  } as unknown as LocksApi;
  return { api, released, grantNext: (generation: string) => pending.shift()!(grant(generation)) };
}

function lockService(api: LocksApi) {
  let open = true;
  const service = new LockService('p', api, () => true, () => {}, () => open);
  service.onLocks({});
  return { service, close: () => (open = false) };
}

describe('Edit leases of a closing workspace', () => {
  it('releases a lease that the platform grants after the workspace closed', async () => {
    const { api, released, grantNext } = slowPlatform();
    const { service, close } = lockService(api);
    service.requestLease(PATH);
    await tick();

    close();
    await service.releaseAll();
    grantNext('g1');
    await tick();

    expect(released).toEqual(['g1']);
    expect(service.generation(PATH)).toBeUndefined();
    expect(service.access(PATH).kind).toBe('acquiring');
  });

  it('releases a taken-over lease that arrives after the workspace closed', async () => {
    const { api, released, grantNext } = slowPlatform();
    const { service, close } = lockService(api);
    const taking = service.takeover(PATH, 'old');
    await tick();

    close();
    grantNext('g2');

    await expect(taking).rejects.toThrow(/closed/);
    expect(released).toEqual(['g2']);
    expect(service.generation(PATH)).toBeUndefined();
  });

  it('keeps a lease that arrives while the workspace is open', async () => {
    const { api, released, grantNext } = slowPlatform();
    const { service } = lockService(api);
    const leasing = service.lease(PATH);
    await tick();

    grantNext('g3');

    await expect(leasing).resolves.toMatchObject({ generation: 'g3' });
    expect(released).toEqual([]);
    expect(service.generation(PATH)).toBe('g3');
    await service.releaseAll();
  });
});
