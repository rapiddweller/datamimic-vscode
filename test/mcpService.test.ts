// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpService } from '../src/core/mcp/mcpService.js';
import type { McpSettings, McpTarget } from '../src/core/mcp/index.js';
import type { McpAccess, McpServerConfig } from '../src/core/mcp/mcpAccess.js';
import { createProjectRef, PlatformOrigin } from '../src/core/platform/index.js';

const origin = PlatformOrigin.parse('https://platform.example.com');

function makeAuth(epoch: number) {
  const state = { current: true };
  return {
    state,
    context: {
      epoch,
      origin,
      isCurrent: () => state.current,
      assertCurrent: () => {},
      runIfCurrent: <T>(action: () => T) => (state.current ? action() : undefined),
    },
  };
}

describe('McpService: one owner for definition, renewal, and cleanup', () => {
  let root: string;
  let auth = makeAuth(1);
  let signedIn = true;
  let settings: McpSettings;
  let secretCounter: number;
  let gate: Promise<void> | null;
  let publishCalls: number;
  let warnings: string[];
  let logs: string[];
  let lifetimeMs: number;
  let service: McpService;
  let target: McpTarget;

  const access = {
    publish: async (
      _origin: unknown,
      projectId: string,
      _setup: string,
      publishFn: (server: McpServerConfig) => void | Promise<void>,
    ): Promise<McpServerConfig> => {
      publishCalls += 1;
      if (gate) {
        await gate;
      }
      const server: McpServerConfig = {
        url: `${origin.value}/api/v2/mcp/projects/${projectId}`,
        headers: { Authorization: `Bearer test-secret-${++secretCounter}` },
        expiresAt: new Date(Date.now() + lifetimeMs),
      };
      await publishFn(server);
      return server;
    },
  } as unknown as McpAccess;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-mcp-svc-'));
    auth = makeAuth(1);
    signedIn = true;
    settings = { enabled: true, writeCursorConfig: false };
    secretCounter = 0;
    gate = null;
    publishCalls = 0;
    warnings = [];
    logs = [];
    lifetimeMs = 24 * 60 * 60 * 1000;
    target = { project: createProjectRef(origin, 'p1'), projectName: 'Demo', root };
    service = new McpService({
      access,
      currentAuthContext: () => (signedIn ? auth.context : null),
      settings: () => settings,
      log: (m) => logs.push(m),
      warn: (m) => warnings.push(m),
    });
  });

  afterEach(() => {
    service.dispose();
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('exposes a project-scoped definition without credentials until resolved, then renews repeatedly', async () => {
    await service.connect(target);
    expect(service.getDefinition()).toEqual({
      label: 'DATAMIMIC Platform (Demo)',
      url: 'https://platform.example.com/api/v2/mcp/projects/p1',
      version: 'p1:0',
    });
    const first = await service.resolve();
    expect(first?.headers?.Authorization).toBe('Bearer test-secret-1');
    expect(first?.version).toBe('p1:1');
    expect(service.getDefinition()?.headers?.Authorization).toBe('Bearer test-secret-1');
    expect(service.getDefinition()?.version).toBe('p1:1');
    const second = await service.resolve();
    expect(second?.headers?.Authorization).toBe('Bearer test-secret-2');
    expect(second?.version).toBe('p1:2');
    expect(publishCalls).toBe(2);
    expect(logs.join('\n')).not.toContain('test-secret');
  });

  it('keeps connect idempotent when target, session, and settings are unchanged, and deduplicates concurrent resolve calls', async () => {
    let changeEvents = 0;
    service.subscribe(() => {
      changeEvents += 1;
    });

    await service.connect(target);
    expect(changeEvents).toBe(1);

    // Repeating connect with identical binding is a no-op (does not churn VS Code MCP or .cursor/mcp.json)
    await service.connect({ ...target, project: createProjectRef(origin, 'p1') });
    expect(changeEvents).toBe(1);

    // Concurrent resolve() calls share a single publish
    let release!: () => void;
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const p1 = service.resolve();
    const p2 = service.resolve();
    gate = null;
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(publishCalls).toBe(1);
    expect(r1?.headers?.Authorization).toBe('Bearer test-secret-1');
    expect(r2?.headers?.Authorization).toBe('Bearer test-secret-1');
  });

  it('returns nothing when disabled, signed out, or not bound', async () => {
    expect(service.getDefinition()).toBeNull();
    await service.connect(target);
    settings = { enabled: false, writeCursorConfig: false };
    expect(service.getDefinition()).toBeNull();
    expect(await service.resolve()).toBeNull();
    expect(publishCalls).toBe(0);
    settings = { enabled: true, writeCursorConfig: false };
    signedIn = false;
    expect(service.getDefinition()).toBeNull();
    expect(await service.resolve()).toBeNull();
  });

  it('drops a publication that finishes after the project or session changed', async () => {
    await service.connect(target);
    let release!: () => void;
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = service.resolve();
    gate = null;
    await service.connect({ ...target, project: createProjectRef(origin, 'p2'), projectName: 'Other' });
    release();
    expect(await pending).toBeNull();
    expect(service.getDefinition()?.headers).toBeUndefined();

    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const second = service.resolve();
    gate = null;
    auth.state.current = false;
    release();
    expect(await second).toBeNull();
  });

  it('writes the managed Cursor entry, skips stale writes, and removes it on disconnect', async () => {
    settings = { enabled: true, writeCursorConfig: true };
    await service.connect(target);
    const file = path.join(root, '.cursor', 'mcp.json');
    expect(fs.existsSync(file)).toBe(true);
    service.disconnect();
    service.disconnect();
    expect(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '').not.toContain('test-secret');

    let release!: () => void;
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = service.connect(target);
    gate = null;
    service.disconnect();
    release();
    await pending;
    expect(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '').not.toContain('test-secret');
  });

  it('stops the renewal timer on disconnect and shutdown', async () => {
    vi.useFakeTimers();
    lifetimeMs = 5 * 60 * 60 * 1000;
    await service.connect(target);
    await service.resolve();
    expect(publishCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(61 * 60 * 1000);
    expect(publishCalls).toBe(2);
    service.disconnect();
    service.shutdown();
    await vi.advanceTimersByTimeAsync(10 * 60 * 60 * 1000);
    expect(publishCalls).toBe(2);
  });
});
