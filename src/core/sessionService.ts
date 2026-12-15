// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type WebSocket from 'ws';
import {
  EMPTY_BODY,
  PlatformErrorCode,
  PlatformException,
  PlatformHeader,
  PlatformHttp,
  PlatformOrigin,
  SESSION_COOKIE,
  SessionExpiredException,
  openPlatformWebSocket,
  orThrow,
  sendPlatformRequest,
  sessionsEqual,
} from './platformHttp.js';
import type { AuthSessionContext } from './platform/identity.js';
import {
  type OAuthGrant,
  refreshOAuthGrant,
  revokeOAuthGrant,
} from './platform/oauthClient.js';
import {
  expectFiniteNumber,
  expectNonEmptyString,
  expectOptionalNullableString,
  expectRecord,
} from './platform/jsonDecode.js';

export interface CookieSession {
  readonly kind?: 'cookie';
  readonly origin: PlatformOrigin;
  readonly sessionId: string;
}

export interface OAuthSession {
  readonly kind: 'oauth';
  readonly origin: PlatformOrigin;
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly clientId: string;
  readonly expiresAt?: number;
}

export type StoredSession = CookieSession | OAuthSession;

type SerializedSession =
  | {
      kind?: 'cookie';
      origin: string;
      sessionId: string;
    }
  | {
      kind: 'oauth';
      origin: string;
      accessToken: string;
      refreshToken?: string;
      clientId: string;
      expiresAt?: number;
    };

export interface PlatformUser {
  readonly id: number;
  readonly email: string;
  readonly first_name?: string | null;
  readonly last_name?: string | null;
}

export interface PlatformSocketHandle {
  readonly socket: WebSocket;
  expire(): Promise<void>;
}

export interface SessionStorage {
  load(): Promise<string | undefined> | string | undefined;
  save(value: string | undefined): Promise<void> | void;
}

const LOGIN_PATH = '/api/v2/session/login';
const LOGOUT_PATH = '/api/v2/session/logout';

/** Extracts a named cookie value from Set-Cookie header values. */
export function extractCookieValue(setCookieHeaders: string[], cookieName: string): string | undefined {
  for (const header of setCookieHeaders) {
    const firstPair = header.split(';')[0]?.trim();
    if (!firstPair) {
      continue;
    }
    const eqIdx = firstPair.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    const name = firstPair.slice(0, eqIdx).trim();
    if (name === cookieName) {
      const value = firstPair.slice(eqIdx + 1).trim();
      return value.replace(/^"|"$/g, '');
    }
  }
  return undefined;
}

/**
 * Manages the platform browser session used as the IDE credential.
 * The platform keeps the session server-side for DM_BROWSER_SESSION_EXPIRE_SECONDS (30 days by default).
 * Passwords are never stored.
 */
export class SessionService {
  private loaded = false;
  private cached: StoredSession | null = null;
  private epoch = 0;

  constructor(
    private readonly storage: SessionStorage,
    private readonly onExpired: () => void = () => {},
  ) {}

  /** Loads the stored session from secure storage into memory. */
  async initialize(): Promise<StoredSession | null> {
    if (this.loaded) {
      return this.cached;
    }
    const raw = await this.storage.load();
    this.cached = decodeStoredSession(raw);
    if (this.cached) {
      this.epoch += 1;
    }
    this.loaded = true;
    return this.cached;
  }

  /** Synchronously returns the currently loaded session. Call initialize() once at startup. */
  current(): StoredSession | null {
    return this.cached;
  }

  /** Returns an opaque authenticated session context bound to the current epoch without exposing credentials. */
  currentContext(): AuthSessionContext | null {
    const session = this.cached;
    if (!session) {
      return null;
    }
    const boundEpoch = this.epoch;
    const isCurrent = (): boolean => this.epoch === boundEpoch && sessionsEqual(this.cached, session);
    return Object.freeze({
      epoch: boundEpoch,
      origin: session.origin,
      isCurrent,
      assertCurrent(): void {
        if (!isCurrent()) {
          throw new SessionExpiredException();
        }
      },
      runIfCurrent<T>(action: () => T): T | undefined {
        return isCurrent() ? action() : undefined;
      },
    });
  }

  private async store(session: StoredSession | null): Promise<void> {
    const serialized = session ? JSON.stringify(serializeSession(session)) : undefined;
    await this.storage.save(serialized);
    this.epoch += 1;
    this.cached = session;
    this.loaded = true;
  }

  private refreshInFlight: { target: StoredSession; promise: Promise<StoredSession | null> } | null = null;

  /**
   * Forgets [rejected] only if it is still the current session so an in-flight request
   * with an older session cannot cancel a newer sign-in.
   */
  async expire(rejected: StoredSession): Promise<void> {
    if (!sessionsEqual(this.cached, rejected)) {
      return;
    }
    await this.store(null);
    this.onExpired();
  }

  /** Runs [action] only while [expected] is still the active credential. */
  publishIfCurrent(expected: StoredSession, action: () => void): boolean {
    if (!sessionsEqual(this.cached, expected)) {
      return false;
    }
    action();
    return true;
  }

  /** Opens an authenticated platform WebSocket without exposing raw session credentials. */
  openWebSocket(clientBindingId: string, pathAndQuery: string): PlatformSocketHandle | null {
    const session = this.current();
    if (!session) {
      return null;
    }
    const socket = openPlatformWebSocket(session, clientBindingId, pathAndQuery);
    return {
      socket,
      expire: () => this.expire(session),
    };
  }

  /** Signs in with email and password. Runs [beforeReplace] after validating the new cookie while current() is still the old session. */
  async login(
    origin: PlatformOrigin,
    email: string,
    password: string,
    beforeReplace?: () => Promise<void> | void,
  ): Promise<StoredSession> {
    let response;
    try {
      const raw = await sendPlatformRequest(origin, 'POST', LOGIN_PATH, {
        kind: 'form',
        fields: { username: email, password },
      });
      response = orThrow(raw, 'POST', LOGIN_PATH);
    } catch (error) {
      if (error instanceof PlatformException && error.code === PlatformErrorCode.AUTH_ORIGIN_FORBIDDEN) {
        throw new PlatformException(
          error.status,
          error.code,
          'The platform only accepts sign-ins from its public URL. Use the exact address you open in the browser (for example, localhost and 127.0.0.1 are different).',
        );
      }
      throw error;
    }

    const sessionId = extractCookieValue(response.headers(PlatformHeader.SET_COOKIE), SESSION_COOKIE);
    if (!sessionId) {
      throw new Error('The platform accepted the sign-in but returned no session.');
    }

    const session: StoredSession = { kind: 'cookie', origin, sessionId };
    return this.replaceSession(session, beforeReplace);
  }

  /** Signs in with an OAuth grant obtained via browser authorization. */
  async loginWithOAuth(
    origin: PlatformOrigin,
    grant: OAuthGrant,
    beforeReplace?: () => Promise<void> | void,
  ): Promise<StoredSession> {
    const session: StoredSession = {
      kind: 'oauth',
      origin,
      accessToken: grant.accessToken,
      refreshToken: grant.refreshToken,
      clientId: grant.clientId,
      expiresAt: grant.expiresAt,
    };
    return this.replaceSession(session, beforeReplace);
  }

  /** Rotates an OAuth refresh token once across concurrent 401 responses. */
  async refresh(rejected: StoredSession): Promise<StoredSession | null> {
    if (this.refreshInFlight && sessionsEqual(this.refreshInFlight.target, rejected)) {
      return this.refreshInFlight.promise;
    }
    if (!sessionsEqual(this.cached, rejected) || rejected.kind !== 'oauth' || !rejected.refreshToken) {
      return null;
    }
    const refreshToken = rejected.refreshToken;
    const promise = (async (): Promise<StoredSession | null> => {
      try {
        const grant = await refreshOAuthGrant(rejected.origin, rejected.clientId, refreshToken);
        if (!sessionsEqual(this.cached, rejected)) {
          return null;
        }
        const next: StoredSession = {
          kind: 'oauth',
          origin: rejected.origin,
          accessToken: grant.accessToken,
          refreshToken: grant.refreshToken ?? refreshToken,
          clientId: rejected.clientId,
          expiresAt: grant.expiresAt,
        };
        await this.store(next);
        return next;
      } catch {
        await this.expire(rejected);
        return null;
      } finally {
        if (this.refreshInFlight?.target === rejected) {
          this.refreshInFlight = null;
        }
      }
    })();
    this.refreshInFlight = { target: rejected, promise };
    return promise;
  }

  private async replaceSession(
    session: StoredSession,
    beforeReplace?: () => Promise<void> | void,
  ): Promise<StoredSession> {
    const previous = this.current();
    try {
      if (beforeReplace) {
        await beforeReplace();
      }
    } catch (error) {
      await this.revoke(session);
      throw error;
    }

    await this.store(session);
    if (previous) {
      await this.revoke(previous);
    }
    return session;
  }

  /** Signs out and attempts server-side session revocation. Returns false if revocation failed. */
  async logout(): Promise<boolean> {
    const session = this.current();
    if (!session) {
      return true;
    }
    await this.store(null);
    return this.revoke(session);
  }

  private async revoke(session: StoredSession): Promise<boolean> {
    if (session.kind === 'oauth') {
      const token = session.refreshToken ?? session.accessToken;
      const hint = session.refreshToken ? 'refresh_token' : 'access_token';
      return revokeOAuthGrant(session.origin, session.clientId, token, hint);
    }
    try {
      const response = await sendPlatformRequest(session.origin, 'POST', LOGOUT_PATH, EMPTY_BODY, {
        [PlatformHeader.COOKIE]: `${SESSION_COOKIE}=${session.sessionId}`,
      });
      orThrow(response, 'POST', LOGOUT_PATH);
      return true;
    } catch {
      return false;
    }
  }
}

function serializeSession(session: StoredSession): SerializedSession {
  if (session.kind === 'oauth') {
    return {
      kind: 'oauth',
      origin: session.origin.value,
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      clientId: session.clientId,
      expiresAt: session.expiresAt,
    };
  }
  return {
    kind: 'cookie',
    origin: session.origin.value,
    sessionId: session.sessionId,
  };
}

function decodeStoredSession(raw: string | undefined): StoredSession | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<SerializedSession>;
    if (!parsed.origin) {
      return null;
    }
    const origin = PlatformOrigin.parse(parsed.origin);
    if (parsed.kind === 'oauth') {
      if (!parsed.accessToken || !parsed.clientId) {
        return null;
      }
      return {
        kind: 'oauth',
        origin,
        accessToken: parsed.accessToken,
        refreshToken: typeof parsed.refreshToken === 'string' && parsed.refreshToken ? parsed.refreshToken : undefined,
        clientId: parsed.clientId,
        expiresAt: typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt) ? parsed.expiresAt : undefined,
      };
    }
    if (!('sessionId' in parsed) || !parsed.sessionId) {
      return null;
    }
    return {
      kind: 'cookie',
      origin,
      sessionId: parsed.sessionId,
    };
  } catch {
    return null;
  }
}

export class AccountApi {
  constructor(private readonly http: PlatformHttp) {}

  async me(): Promise<PlatformUser> {
    const raw = await this.http.getJson<unknown>('/api/v2/me');
    const obj = expectRecord(raw, 'account response');
    return {
      id: expectFiniteNumber(obj.id, 'account.id'),
      email: expectNonEmptyString(obj.email, 'account.email'),
      first_name: expectOptionalNullableString(obj.first_name, 'account.first_name'),
      last_name: expectOptionalNullableString(obj.last_name, 'account.last_name'),
    };
  }
}
