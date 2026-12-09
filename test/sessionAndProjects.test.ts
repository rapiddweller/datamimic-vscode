// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PlatformErrorCode,
  PlatformException,
  PlatformHttp,
  PlatformOrigin,
  SessionExpiredException,
} from '../src/core/platformHttp.js';
import { parsePlatformInstant } from '../src/core/platformTime.js';
import { ProjectsApi } from '../src/core/projectsApi.js';
import { AccountApi, SessionService } from '../src/core/sessionService.js';
import { FakePlatform } from './fakePlatform.js';

describe('Session, Origin, and Projects API', () => {
  let platform: FakePlatform;

  beforeEach(async () => {
    platform = new FakePlatform();
    await platform.start();
  });

  afterEach(async () => {
    await platform.stop();
  });

  it('normalizes valid PlatformOrigins and rejects paths, queries, or credentials', () => {
    expect(PlatformOrigin.parse('HTTPS://Example.COM:443/').value).toBe('https://example.com');
    expect(PlatformOrigin.parse('http://localhost:80').value).toBe('http://localhost');
    expect(PlatformOrigin.parse('http://localhost:3000/').value).toBe('http://localhost:3000');
    expect(PlatformOrigin.parse('https://dm.example.com:8443').webSocketUrl('/lsp/p1')).toBe(
      'wss://dm.example.com:8443/lsp/p1',
    );
    expect(() => PlatformOrigin.parse('ftp://example.com')).toThrow();
    expect(() => PlatformOrigin.parse('https://example.com/subpath')).toThrow();
    expect(() => PlatformOrigin.parse('https://user:pass@example.com')).toThrow();
    expect(() => PlatformOrigin.parse('https://example.com?a=1')).toThrow();
  });

  it('parses both naive UTC and offset platform timestamps', () => {
    expect(parsePlatformInstant('2026-12-08T10:00:00').toISOString()).toBe('2026-12-08T10:00:00.000Z');
    expect(parsePlatformInstant('2026-12-08T12:00:00+02:00').toISOString()).toBe('2026-12-08T10:00:00.000Z');
    expect(() => parsePlatformInstant('not-a-time')).toThrow();
  });

  it('stores only session ID on login, fetches account, lists projects, handles 401 and logout revocation', async () => {
    let savedSecret: string | undefined;
    let expiredCount = 0;
    const sessions = new SessionService(
      {
        load: () => savedSecret,
        save: (v) => {
          savedSecret = v;
        },
      },
      () => {
        expiredCount += 1;
      },
    );
    await sessions.initialize();
    const session = await sessions.login(platform.origin, platform.validEmail, platform.validPassword);

    expect(savedSecret).toBeDefined();
    expect(savedSecret).not.toContain(platform.validPassword);
    expect(sessions.current()?.sessionId).toBe(session.sessionId);

    platform.addProject('p-1', 'Alpha');
    platform.addProject('p-2', 'Beta');

    const http = new PlatformHttp(sessions, 'binding-1');
    const me = await new AccountApi(http).me();
    expect(me.email).toBe(platform.validEmail);

    const projects = await new ProjectsApi(http).list();
    expect(projects.map((p) => p.id)).toEqual(['p-1', 'p-2']);

    // Simulate server revoking session -> 401 expires local session once
    platform.activeSessions.clear();
    await expect(new AccountApi(http).me()).rejects.toBeInstanceOf(SessionExpiredException);
    expect(expiredCount).toBe(1);
    expect(sessions.current()).toBeNull();

    // Sign in again and logout -> server receives revocation
    const session2 = await sessions.login(platform.origin, platform.validEmail, platform.validPassword);
    const revoked = await sessions.logout();
    expect(revoked).toBe(true);
    expect(platform.revokedSessions.has(session2.sessionId)).toBe(true);
    expect(sessions.current()).toBeNull();
  });

  it('translates AUTH_ORIGIN_FORBIDDEN into an actionable public URL hint', async () => {
    const sessions = new SessionService({ load: () => undefined, save: () => {} });
    await sessions.initialize();
    const port = new URL(platform.origin.value).port;
    const localhostOrigin = PlatformOrigin.parse(`http://localhost:${port}`);

    await expect(sessions.login(localhostOrigin, platform.validEmail, platform.validPassword)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PlatformException &&
        err.code === PlatformErrorCode.AUTH_ORIGIN_FORBIDDEN &&
        err.detail.includes('localhost and 127.0.0.1'),
    );
  });
});
