// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MCP_RENEWAL_MARGIN_MS, McpAccess, McpCredentialLock, McpRenewalSchedule, ProjectTokensApi } from '../src/core/mcp/mcpAccess.js';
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
