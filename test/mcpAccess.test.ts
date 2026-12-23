// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMcpService } from '../src/core/mcp/index.js';
import { MCP_RENEWAL_MARGIN_MS, McpAccess, McpCredentialLock, McpRenewalSchedule, ProjectTokensApi } from '../src/core/mcp/mcpAccess.js';
import { createPlatformRuntime, createProjectRef } from '../src/core/platform/index.js';
import { PlatformHttp } from '../src/core/platform/platformHttp.js';
import { SessionService } from '../src/core/platform/sessionService.js';
import { FakePlatform } from './fakePlatform.js';

describe('Project-scoped MCP token lifecycle and renewal schedule', () => {
  let platform: FakePlatform;
  let tempRoot: string;

  beforeEach(async () => {
    platform = new FakePlatform();
    await platform.start();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-vscode-mcp-'));
  });

  afterEach(async () => {
    await platform.stop();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('creates, reuses, rotates near expiry, revokes previous token after publish, handles name conflict, and detects external revocation', async () => {
    const project = platform.addProject('p-mcp', 'AgentProject');
    const sessions = new SessionService({ load: () => undefined, save: () => {} });
    await sessions.initialize();
    await sessions.login(platform.origin, platform.validEmail, platform.validPassword);

    const storeData = new Map<string, string>();
    let currentTime = new Date('2026-12-08T10:00:00Z');
    const warnings: string[] = [];

    const access = new McpAccess(
      new ProjectTokensApi(new PlatformHttp(sessions, 'ide-binding')),
      'vscode',
      {
        load: (k) => storeData.get(k),
        save: (k, v) => {
          storeData.set(k, v);
        },
      },
      new McpCredentialLock(path.join(tempRoot, 'locks')),
      (w) => warnings.push(w),
      () => currentTime,
    );

    // Retry once on TOKEN_NAME_CONFLICT
    platform.tokenNameConflictOnce = true;
    const server1 = await access.publish(platform.origin, 'p-mcp', '/workspace/a');
    expect(server1.url).toBe(`${platform.origin.value}/api/v2/mcp/projects/p-mcp`);
    expect(server1.headers['Authorization']).toMatch(/^Bearer pat-secret-/);
    expect(server1.headers['X-DATAMIMIC-Client-Binding']).toMatch(/^dm-agent-/);
    expect(project.tokens.size).toBe(1);
    const firstTokenName = Array.from(project.tokens.keys())[0];
    expect(project.tokens.get(firstTokenName)?.role).toBe('editor');

    // Reuse same token when > 4 hours remain
    currentTime = new Date('2026-12-08T20:00:00Z');
    const server2 = await access.publish(platform.origin, 'p-mcp', '/workspace/a');
    expect(server2.headers['Authorization']).toBe(server1.headers['Authorization']);
    expect(project.tokens.size).toBe(1);

    // Within 4-hour renewal margin -> creates replacement and revokes previous only after publish succeeds
    currentTime = new Date('2026-12-09T07:00:00Z');
    const server3 = await access.publish(platform.origin, 'p-mcp', '/workspace/a');
    expect(server3.headers['Authorization']).not.toBe(server1.headers['Authorization']);
    expect(project.tokens.has(firstTokenName)).toBe(false);
    expect(project.tokens.size).toBe(1);

    // External revocation detected -> clears stored credential and tells user to reconnect
    project.tokens.clear();
    await expect(access.publish(platform.origin, 'p-mcp', '/workspace/a')).rejects.toThrow(/revoked/);

    // Next reconnect creates a fresh replacement token cleanly
    const server4 = await access.publish(platform.origin, 'p-mcp', '/workspace/a');
    expect(server4.headers['Authorization']).toMatch(/^Bearer pat-secret-/);
    expect(project.tokens.size).toBe(1);
    expect(warnings).toEqual([]);

    // Empty assignable roles fails fast
    project.assignableRoles = [];
    await expect(access.publish(platform.origin, 'p-mcp', '/workspace/a')).rejects.toThrow(
      /does not allow MCP token creation/,
    );

    // Extra unrecognized platform roles (e.g. 'admin') do not break token creation when a known role exists
    project.assignableRoles = ['admin', 'editor', 'runner', 'viewer'];
    const server5 = await access.publish(platform.origin, 'p-mcp', '/workspace/a');
    expect(server5.headers['Authorization']).toMatch(/^Bearer pat-secret-/);
  });

  it('completes a real Streamable HTTP MCP agent initialize and tools/list handshake and rejects revoked tokens', async () => {
    const project = platform.addProject('p-agent', 'AgentLive');
    const runtime = createPlatformRuntime({
      storage: { load: () => undefined, save: () => {} },
      clientBindingId: 'ide-agent-test',
    });
    await runtime.auth.initialize();
    await runtime.auth.login(platform.origin, platform.validEmail, platform.validPassword);

    const storeData = new Map<string, string>();
    const workspaceRoot = path.join(tempRoot, 'agent-ws');
    fs.mkdirSync(workspaceRoot, { recursive: true });

    const service = createMcpService({
      transport: runtime.transport,
      productCode: 'vscode',
      store: {
        load: (k) => storeData.get(k),
        save: (k, v) => {
          storeData.set(k, v);
        },
      },
      lockDir: path.join(tempRoot, 'agent-locks'),
      settings: () => ({ enabled: true, writeCursorConfig: true }),
      log: () => {},
      warn: () => {},
    });

    try {
      await service.connect({
        project: createProjectRef(platform.origin, 'p-agent'),
        projectName: 'AgentLive',
        root: workspaceRoot,
      });

      const def = await service.resolve();
      expect(def).not.toBeNull();
      expect(def?.headers?.Authorization).toMatch(/^Bearer pat-secret-/);
      expect(def?.headers?.['X-DATAMIMIC-Client-Binding']).toMatch(/^dm-agent-/);

      // Simulate an MCP agent calling initialize + tools/list on the resolved server definition
      const initRes = await fetch(def!.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...def!.headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      expect(initRes.status).toBe(200);
      const initBody = (await initRes.json()) as { result: { serverInfo: { name: string } } };
      expect(initBody.result.serverInfo.name).toBe('datamimic-p-agent');

      const toolsRes = await fetch(def!.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...def!.headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      expect(toolsRes.status).toBe(200);
      const toolsBody = (await toolsRes.json()) as { result: { tools: Array<{ name: string }> } };
      expect(toolsBody.result.tools.map((t) => t.name)).toContain('datamimic_list_files');

      // Cursor config file carries the same working URL and Bearer token
      const cursorConfig = JSON.parse(
        fs.readFileSync(path.join(workspaceRoot, '.cursor', 'mcp.json'), 'utf8'),
      ) as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> };
      expect(cursorConfig.mcpServers['datamimic-platform'].url).toBe(def!.url);
      expect(cursorConfig.mcpServers['datamimic-platform'].headers.Authorization).toBe(def!.headers!.Authorization);

      // Revoking the token on the platform immediately causes MCP requests to fail with 401
      project.tokens.clear();
      const revokedRes = await fetch(def!.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...def!.headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
      });
      expect(revokedRes.status).toBe(401);
    } finally {
      service.dispose();
    }
  });

  it('schedules renewal 4 hours before expiry and caps transient retries at 17 attempts', () => {
    const now = new Date('2026-12-08T10:00:00Z');
    const schedule = new McpRenewalSchedule(() => now);

    const renewalMs = schedule.next({
      server: {
        url: 'https://dm.example.com/api/v2/mcp/projects/p1',
        headers: {},
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
      },
      retryable: false,
    });
    expect(renewalMs).toBe(24 * 60 * 60 * 1_000 - MCP_RENEWAL_MARGIN_MS);

    // Non-retryable failure stops retries
    expect(schedule.next({ server: null, retryable: false })).toBeNull();

    // Retryable failures: 5m, 10m, 15m, ..., 17 total
    const delays: number[] = [];
    for (let i = 0; i < 20; i++) {
      const next = schedule.next({ server: null, retryable: true });
      if (next === null) {
        break;
      }
      delays.push(next / 60_000);
    }
    expect(delays).toHaveLength(17);
    expect(delays.slice(0, 4)).toEqual([5, 10, 15, 15]);
  });
});
