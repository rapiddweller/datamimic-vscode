// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountApi, SessionService } from '../src/core/platform/sessionService.js';
import { PlatformErrorCode, PlatformException, PlatformOrigin, SessionExpiredException, buildNativeOAuthRedirectUri, buildOAuthAuthorizationUrl, createOAuthState, createPkcePair, createProjectRef, exchangeOAuthCode, registerOAuthClient, parseProjectId, projectRefsEqual, parsePlatformInstant } from '../src/core/platform/index.js';
import { ProjectsApi } from '../src/core/platform/projectsApi.js';
import { PlatformHttp } from '../src/core/platform/platformHttp.js';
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
    const current = sessions.current();
    expect(current?.kind).toBe('cookie');
    if (current?.kind === 'cookie' && session.kind === 'cookie') {
      expect(current.sessionId).toBe(session.sessionId);
    }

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
    if (session2.kind === 'cookie') {
      expect(platform.revokedSessions.has(session2.sessionId)).toBe(true);
    }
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

  it('distinguishes same project ID on different origins and rejects invalid project IDs', () => {
    const a = createProjectRef(PlatformOrigin.parse('https://alpha.example.com'), 'proj-1');
    const b = createProjectRef(PlatformOrigin.parse('https://beta.example.com'), 'proj-1');
    const aSame = createProjectRef(PlatformOrigin.parse('https://ALPHA.example.com:443/'), 'proj-1');

    expect(projectRefsEqual(a, b)).toBe(false);
    expect(projectRefsEqual(a, aSame)).toBe(true);
    expect(projectRefsEqual(a, null)).toBe(false);
    expect(projectRefsEqual(null, null)).toBe(true);

    expect(() => parseProjectId('')).toThrow();
    expect(() => parseProjectId('   ')).toThrow();
    expect(() => parseProjectId('a/b')).toThrow();
    expect(() => parseProjectId('..')).toThrow();
  });

  it('invalidates bound session contexts and deferred transport calls on replacement, expiry, and logout', async () => {
    const sessions = new SessionService({ load: () => undefined, save: () => {} });
    await sessions.initialize();
    expect(sessions.currentContext()).toBeNull();

    await sessions.login(platform.origin, platform.validEmail, platform.validPassword);
    const ctx1 = sessions.currentContext()!;
    expect(ctx1).not.toBeNull();
    expect(ctx1.isCurrent()).toBe(true);
    expect(Object.keys(ctx1)).not.toContain('sessionId');
    const firstSession = sessions.current()!;
    expect(firstSession.kind).toBe('cookie');
    if (firstSession.kind === 'cookie') {
      expect(JSON.stringify(ctx1)).not.toContain(firstSession.sessionId);
    }

    const transport = new PlatformHttp(sessions, 'binding-ctx');
    const pinned1 = transport.forContext(ctx1);
    expect((await new AccountApi(pinned1).me()).email).toBe(platform.validEmail);

    // Replacing session invalidates ctx1 and blocks deferred requests and stale publication
    await sessions.login(platform.origin, platform.validEmail, platform.validPassword);
    const ctx2 = sessions.currentContext()!;
    expect(ctx2.epoch).toBeGreaterThan(ctx1.epoch);
    expect(ctx1.isCurrent()).toBe(false);
    expect(() => ctx1.assertCurrent()).toThrow(SessionExpiredException);

    let publishedStale = false;
    expect(ctx1.runIfCurrent(() => { publishedStale = true; return 1; })).toBeUndefined();
    expect(publishedStale).toBe(false);
    await expect(new AccountApi(pinned1).me()).rejects.toBeInstanceOf(SessionExpiredException);
    expect(() => transport.forContext(ctx1)).toThrow(SessionExpiredException);

    // Logout invalidates ctx2
    await sessions.logout();
    expect(ctx2.isCurrent()).toBe(false);
  });

  it('rejects malformed account and project search responses at the boundary', async () => {
    const sessions = new SessionService({ load: () => undefined, save: () => {} });
    await sessions.initialize();
    await sessions.login(platform.origin, platform.validEmail, platform.validPassword);
    const http = new PlatformHttp(sessions, 'binding-malformed');

    platform.overrideMePayload = { id: 'not-a-number', email: '' };
    await expect(new AccountApi(http).me()).rejects.toThrow(/Invalid account/);

    platform.overrideMePayload = undefined;
    platform.overrideProjectsPayload = { data: [{ identifier: '', name: 123 }], meta: { pagination: {} } };
    await expect(new ProjectsApi(http).list()).rejects.toThrow(/Invalid project/);

    platform.overrideProjectsPayload = { data: 'not-an-array', meta: { pagination: {} } };
    await expect(new ProjectsApi(http).list()).rejects.toThrow(/Invalid project search data/);
  });

  it('supports OAuth PKCE sign-in, single-flight refresh on 401, and logout revocation', async () => {
    let savedSecret: string | undefined;
    let expiredCount = 0;
    const sessions = new SessionService(
      {
        load: () => savedSecret,
        save: (value) => {
          savedSecret = value;
        },
      },
      () => {
        expiredCount += 1;
      },
    );
    await sessions.initialize();

    const redirectUri = buildNativeOAuthRedirectUri(
      platform.origin,
      'vscode://rapiddweller.datamimic/oauth/callback',
    );
    const clientId = await registerOAuthClient(platform.origin, redirectUri);
    const pkce = createPkcePair();
    const state = createOAuthState();
    const authUrl = new URL(
      buildOAuthAuthorizationUrl({
        origin: platform.origin,
        clientId,
        redirectUri,
        codeChallenge: pkce.challenge,
        state,
      }),
    );
    expect(authUrl.searchParams.get('code_challenge')).toBe(pkce.challenge);
    expect(authUrl.searchParams.get('resource')).toBe(`${platform.origin.value}/api/v2`);

    const code = platform.issueOAuthCode(clientId, redirectUri, pkce.challenge);
    const grant = await exchangeOAuthCode({
      origin: platform.origin,
      clientId,
      code,
      redirectUri,
      codeVerifier: pkce.verifier,
    });
    const session = await sessions.loginWithOAuth(platform.origin, grant);
    expect(session.kind).toBe('oauth');
    expect(savedSecret).toBeDefined();

    const http = new PlatformHttp(sessions, 'binding-oauth');
    const me = await new AccountApi(http).me();
    expect(me.email).toBe(platform.validEmail);

    const context = sessions.currentContext()!;
    const pinned = http.forContext(context);

    // Expire only the access token -> concurrent requests trigger one refresh rotation
    platform.activeOAuthTokens.clear();
    const [me1, me2] = await Promise.all([new AccountApi(http).me(), new AccountApi(http).me()]);
    expect(me1.email).toBe(platform.validEmail);
    expect(me2.email).toBe(platform.validEmail);
    expect(expiredCount).toBe(0);

    const refreshedSession = sessions.current();
    expect(refreshedSession?.kind).toBe('oauth');
    if (refreshedSession?.kind === 'oauth' && session.kind === 'oauth') {
      expect(refreshedSession.accessToken).not.toBe(session.accessToken);
      expect(refreshedSession.refreshToken).toBeDefined();
    }

    // A token refresh is the same sign-in: contexts and pinned clients stay usable
    expect(context.isCurrent()).toBe(true);
    expect(sessions.currentContext()!.epoch).toBe(context.epoch);
    expect((await new AccountApi(pinned).me()).email).toBe(platform.validEmail);

    const revoked = await sessions.logout();
    expect(revoked).toBe(true);
    expect(sessions.current()).toBeNull();
    expect(context.isCurrent()).toBe(false);
    await expect(new AccountApi(pinned).me()).rejects.toBeInstanceOf(SessionExpiredException);
    expect(platform.revokedOAuthTokens.size).toBeGreaterThan(0);
  });
});

describe('Session changes during a token refresh', () => {
  const origin = PlatformOrigin.parse('https://platform.example.com');
  const grant = (name: string) => ({ accessToken: name, refreshToken: `refresh-${name}`, clientId: 'client' });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 1));
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  /** Starts a refresh of session A, then runs [change] while storage writes are held back. */
  async function refreshDuring(change: (sessions: SessionService) => Promise<unknown>, refreshStatus = 200) {
    let stored: string | undefined;
    let hold = false;
    const writes: Array<() => void> = [];
    const revoked: string[] = [];
    const sessions = new SessionService({
      load: () => undefined,
      save: async (value) => {
        if (hold) {
          await new Promise<void>((resolve) => writes.push(resolve));
        }
        stored = value;
      },
    });
    await sessions.initialize();
    await sessions.loginWithOAuth(origin, grant('A'));
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      if (String(url).includes('/token')) {
        await answered;
        const body = { access_token: 'A2', refresh_token: 'refresh-A2', token_type: 'bearer', expires_in: 3600 };
        return new Response(JSON.stringify(body), { status: refreshStatus });
      }
      revoked.push(String(init?.body));
      return new Response('{}');
    }) as typeof fetch;

    const refreshing = sessions.refresh(sessions.current()!);
    hold = true;
    const changing = change(sessions);
    await tick();
    answer();
    await tick();
    hold = false;
    writes.forEach((release) => release());
    const [refreshed] = await Promise.all([refreshing, changing]);

    const current = sessions.current();
    return {
      refreshed,
      active: current?.kind === 'oauth' ? current.accessToken : current,
      stored: stored ?? null,
      revoked: revoked.join(' '),
    };
  }

  it('keeps a newer sign-in and revokes the discarded tokens', async () => {
    const result = await refreshDuring((sessions) => sessions.loginWithOAuth(origin, grant('B')));
    expect(result.active).toBe('B');
    expect(result.stored).not.toContain('A2');
    expect(result.refreshed).toBeNull();
    expect(result.revoked).toContain('refresh-A2');
  });

  it.each([
    ['sign-out', (sessions: SessionService) => sessions.logout()],
    ['expiry', (sessions: SessionService) => sessions.expire(sessions.current()!)],
  ])('stays signed out after %s', async (_name, change) => {
    const result = await refreshDuring(change);
    expect(result.active).toBeNull();
    expect(result.stored).toBeNull();
    expect(result.revoked).toContain('refresh-A2');
  });

  it('keeps a newer sign-in when the old refresh fails', async () => {
    const result = await refreshDuring((sessions) => sessions.loginWithOAuth(origin, grant('B')), 400);
    expect(result.active).toBe('B');
    expect(result.stored).toContain('"B"');
  });
});

