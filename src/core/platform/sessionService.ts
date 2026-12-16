// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type WebSocket from 'ws';
import { AsyncMutex } from './asyncUtils.js';
import { PlatformErrorCode, PlatformException, SessionExpiredException } from './errors.js';
import { type AuthSessionContext, PlatformOrigin, type PlatformUser } from './identity.js';
import {
  expectFiniteNumber,
  expectNonEmptyString,
  expectOptionalNullableString,
  expectRecord,
} from './jsonDecode.js';
import {
  type OAuthGrant,
  refreshOAuthGrant,
  revokeOAuthGrant,
} from './oauthClient.js';
import {
  EMPTY_BODY,
  PlatformHeader,
  type PlatformHttpClient,
  SESSION_COOKIE,
  openPlatformWebSocket,
  orThrow,
  sendPlatformRequest,
  sessionsEqual,
} from './platformHttp.js';

export type { PlatformUser };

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
 * Internal owner of the platform credential session (cookie or OAuth).
 * Never exported from `src/core/platform/index.ts`.
 */
export class SessionService {
  readonly #storage: SessionStorage;
  readonly #onExpired: () => void;
  #loaded = false;
  #cached: StoredSession | null = null;
  /** Advances on sign-in, sign-out, and expiry. A token refresh keeps it. */
  #epoch = 0;
  /**
   * Makes each session change check and save as one step. Without it, a slow save lets an older change
   * overwrite a newer one. Never hold it across a server request or a sign-in confirmation.
   */
  readonly #changes = new AsyncMutex();
  readonly #signInEpochs = new WeakMap<StoredSession, number>();
  #refreshInFlight: { target: StoredSession; promise: Promise<StoredSession | null> } | null = null;

  constructor(storage: SessionStorage, onExpired: () => void = () => {}) {
    this.#storage = storage;
    this.#onExpired = onExpired;
  }

  /** Loads the stored session from secure storage into memory. */
  async initialize(): Promise<StoredSession | null> {
    return this.#changes.runExclusive(async () => {
      if (this.#loaded) {
        return this.#cached;
      }
      const raw = await this.#storage.load();
      this.#cached = decodeStoredSession(raw);
      if (this.#cached) {
        this.#epoch += 1;
        this.#signInEpochs.set(this.#cached, this.#epoch);
      }
      this.#loaded = true;
      return this.#cached;
    });
  }

  /** Synchronously returns the currently loaded session. Call initialize() once at startup. */
  current(): StoredSession | null {
    return this.#cached;
  }

  /** Returns an opaque authenticated session context bound to the current epoch without exposing credentials. */
  currentContext(): AuthSessionContext | null {
    const session = this.#cached;
    if (!session) {
      return null;
    }
    const boundEpoch = this.#epoch;
    const isCurrent = (): boolean => this.#epoch === boundEpoch;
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

  /** True while the sign-in that produced [session] is active, also after its tokens rotate. */
  isSameSignIn(session: StoredSession): boolean {
    return this.#cached !== null && this.#signInEpochs.get(session) === this.#epoch;
  }

  /** Call only while holding [#changes]. */
  async #store(session: StoredSession | null, rotated = false): Promise<void> {
    const serialized = session ? JSON.stringify(serializeSession(session)) : undefined;
    await this.#storage.save(serialized);
    if (!rotated) {
      this.#epoch += 1;
    }
    if (session) {
      this.#signInEpochs.set(session, this.#epoch);
    }
    this.#cached = session;
    this.#loaded = true;
  }

  /**
   * Forgets [rejected] only if it is still the current session so an in-flight request
   * with an older session cannot cancel a newer sign-in.
   */
  async expire(rejected: StoredSession): Promise<void> {
    const expired = await this.#changes.runExclusive(async () => {
      if (!sessionsEqual(this.#cached, rejected)) {
        return false;
      }
      await this.#store(null);
      return true;
    });
    if (expired) {
      this.#onExpired();
    }
  }

  /** Runs [action] only while the sign-in of [expected] is still active. */
  publishIfCurrent(expected: StoredSession, action: () => void): boolean {
    if (!this.isSameSignIn(expected)) {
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
    return Object.freeze({
      socket,
      expire: () => this.expire(session),
    });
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

    const session: StoredSession = Object.freeze({ kind: 'cookie', origin, sessionId });
    return this.#replaceSession(session, beforeReplace);
  }

  /** Signs in with an OAuth grant obtained via browser authorization. */
  async loginWithOAuth(
    origin: PlatformOrigin,
    grant: OAuthGrant,
    beforeReplace?: () => Promise<void> | void,
  ): Promise<StoredSession> {
    const session: StoredSession = Object.freeze({
      kind: 'oauth',
      origin,
      accessToken: grant.accessToken,
      refreshToken: grant.refreshToken,
      clientId: grant.clientId,
      expiresAt: grant.expiresAt,
    });
    return this.#replaceSession(session, beforeReplace);
  }

  /** Rotates an OAuth refresh token once across concurrent 401 responses. */
  async refresh(rejected: StoredSession): Promise<StoredSession | null> {
    if (this.#refreshInFlight && sessionsEqual(this.#refreshInFlight.target, rejected)) {
      return this.#refreshInFlight.promise;
    }
    // A request can fail with the old token after another request already rotated it.
    if (this.isSameSignIn(rejected) && !sessionsEqual(this.#cached, rejected)) {
      return this.#cached;
    }
    if (!sessionsEqual(this.#cached, rejected) || rejected.kind !== 'oauth' || !rejected.refreshToken) {
      return null;
    }
    const refreshToken = rejected.refreshToken;
    const promise = (async (): Promise<StoredSession | null> => {
      try {
        const grant = await refreshOAuthGrant(rejected.origin, rejected.clientId, refreshToken);
        const next: StoredSession = Object.freeze({
          kind: 'oauth',
          origin: rejected.origin,
          accessToken: grant.accessToken,
          refreshToken: grant.refreshToken ?? refreshToken,
          clientId: rejected.clientId,
          expiresAt: grant.expiresAt,
        });
        const saved = await this.#changes.runExclusive(async () => {
          if (!sessionsEqual(this.#cached, rejected)) {
            return false;
          }
          await this.#store(next, true);
          return true;
        });
        if (!saved) {
          // The sign-in ended or changed during the refresh. Nothing may use the new tokens.
          await this.#revoke(next);
          return null;
        }
        return next;
      } catch {
        await this.expire(rejected);
        return null;
      } finally {
        if (this.#refreshInFlight?.target === rejected) {
          this.#refreshInFlight = null;
        }
      }
    })();
    this.#refreshInFlight = { target: rejected, promise };
    return promise;
  }

  async #replaceSession(
    session: StoredSession,
    beforeReplace?: () => Promise<void> | void,
  ): Promise<StoredSession> {
    try {
      if (beforeReplace) {
        await beforeReplace();
      }
    } catch (error) {
      await this.#revoke(session);
      throw error;
    }

    const previous = await this.#changes.runExclusive(async () => {
      const replaced = this.#cached;
      await this.#store(session);
      return replaced;
    });
    if (previous) {
      await this.#revoke(previous);
    }
    return session;
  }

  /** Signs out and attempts server-side session revocation. Returns false if revocation failed. */
  async logout(): Promise<boolean> {
    const session = await this.#changes.runExclusive(async () => {
      const ended = this.#cached;
      if (ended) {
        await this.#store(null);
      }
      return ended;
    });
    return session ? this.#revoke(session) : true;
  }

  async #revoke(session: StoredSession): Promise<boolean> {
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
      return Object.freeze({
        kind: 'oauth',
        origin,
        accessToken: parsed.accessToken,
        refreshToken: typeof parsed.refreshToken === 'string' && parsed.refreshToken ? parsed.refreshToken : undefined,
        clientId: parsed.clientId,
        expiresAt: typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt) ? parsed.expiresAt : undefined,
      });
    }
    if (!('sessionId' in parsed) || !parsed.sessionId) {
      return null;
    }
    return Object.freeze({
      kind: 'cookie',
      origin,
      sessionId: parsed.sessionId,
    });
  } catch {
    return null;
  }
}

export class AccountApi {
  readonly #http: PlatformHttpClient;

  constructor(http: PlatformHttpClient) {
    this.#http = http;
  }

  async me(): Promise<PlatformUser> {
    const raw = await this.#http.getJson<unknown>('/api/v2/me');
    const obj = expectRecord(raw, 'account response');
    return Object.freeze({
      id: expectFiniteNumber(obj.id, 'account.id'),
      email: expectNonEmptyString(obj.email, 'account.email'),
      first_name: expectOptionalNullableString(obj.first_name, 'account.first_name'),
      last_name: expectOptionalNullableString(obj.last_name, 'account.last_name'),
    });
  }
}
