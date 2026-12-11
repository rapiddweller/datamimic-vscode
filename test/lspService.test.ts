// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LspApi,
  LspService,
  type LspClientHost,
  type LspClientSession,
  type LspPathMapper,
  type LspTarget,
} from '../src/core/lsp/index.js';
import { PlatformHttp } from '../src/core/platformHttp.js';
import { SessionService } from '../src/core/sessionService.js';
import { FakePlatform, waitFor } from './fakePlatform.js';

class FakeHost implements LspClientHost {
  starts: LspClientSession[] = [];
  stops = 0;
  gate: Promise<void> | null = null;
  openStreams = false;

  async start(session: LspClientSession): Promise<void> {
    this.starts.push(session);
    if (this.gate) {
      await this.gate;
    }
    if (this.openStreams) {
      await session.openStream();
    }
  }

  async stop(): Promise<void> {
    this.stops += 1;
  }
}

describe('LspService: one owned connection with fencing', () => {
  let platform: FakePlatform;
  let sessions: SessionService;
  let host: FakeHost;
  let service: LspService;
  let target: LspTarget;

  beforeEach(async () => {
    platform = new FakePlatform();
    await platform.start();
    platform.addProject('p-lsp', 'LSP Project');
    sessions = new SessionService({ load: () => undefined, save: () => {} });
    await sessions.initialize();
    await sessions.login(platform.origin, platform.validEmail, platform.validPassword);
    const http = new PlatformHttp(sessions, 'lsp-svc-client');
    host = new FakeHost();
    service = new LspService({
      api: new LspApi(http),
      sessions,
      clientBindingId: http.clientBindingId,
      currentAuthContext: () => sessions.currentContext(),
      host,
      log: () => {},
      reconnectWaitsMs: [10],
    });
    const paths: LspPathMapper = {
      root: '/work/proj',
      resolve: (p) => `/work/proj/${p}`,
      pathOf: (f) => (f.startsWith('/work/proj/') ? f.slice('/work/proj/'.length) : null),
    };
    target = { identity: { origin: platform.origin, projectId: 'p-lsp', projectName: 'LSP Project' }, paths };
  });

  afterEach(async () => {
    await service.dispose();
    await platform.stop();
  });

  it('connects, maps canonical URIs, and rejects paths of other projects', async () => {
    await service.connect(target);
    expect(service.getState().status).toBe('CONNECTED');
    const session = host.starts[0];
    expect(session.toProtocolUri('/work/proj/models/a b.xml')).toBe('datamimic://project/p-lsp/models/a%20b.xml');
    expect(session.toProtocolUri('/elsewhere/a.xml')).toBeNull();
    expect(session.toLocalPath('datamimic://project/p-lsp/models/a%20b.xml')).toBe('/work/proj/models/a b.xml');
    expect(session.toLocalPath('datamimic://project/other/a.xml')).toBeNull();
    expect(session.isProjectFile('/elsewhere/a.xml')).toBe(false);
  });

  it('keeps exactly one connection on repeated connect and cleans up idempotently', async () => {
    await service.connect(target);
    await service.connect(target);
    expect(host.starts).toHaveLength(2);
    expect(host.stops).toBe(1);
    await service.disconnect();
    await service.disconnect();
    expect(host.stops).toBe(2);
    expect(service.getState().status).toBe('SIGNED_OUT');
  });

  it('ignores a stale startup that finishes after a newer connect', async () => {
    let release!: () => void;
    host.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = service.connect(target);
    await waitFor(() => host.starts.length === 1);
    host.gate = null;
    await service.connect(target);
    expect(service.getState().status).toBe('CONNECTED');
    release();
    await first;
    expect(service.getState().status).toBe('CONNECTED');
    await expect(host.starts[0].openStream()).rejects.toThrow(/obsolete/);
  });

  it('reports signed out after sign-out and turned off when the platform disables the server', async () => {
    await service.turnOff(target);
    expect(service.getState().status).toBe('TURNED_OFF');
    await service.connect(target);
    expect(service.getState().status).toBe('TURNED_OFF');
    await sessions.logout();
    await service.connect(target);
    expect(service.getState().status).toBe('SIGNED_OUT');
  });

  it('does not let a stale stream callback change state after disconnect', async () => {
    host.openStreams = true;
    await service.connect(target);
    await waitFor(() => service.getState().status === 'CONNECTED');
    const session = host.starts[0];
    await service.disconnect();
    await expect(session.openStream()).rejects.toThrow(/obsolete/);
    expect(service.getState().status).toBe('SIGNED_OUT');
  });
});
