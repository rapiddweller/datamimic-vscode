// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import {
  EMPTY_BODY,
  PlatformErrorCode,
  PlatformException,
  PlatformHeader,
  PlatformHttp,
  PlatformOrigin,
  SESSION_COOKIE,
  SessionExpiredException,
  orThrow,
  sendPlatformRequest,
  sessionsEqual,
} from './platformHttp.js';
import type { AuthSessionContext } from './platform/identity.js';
import {
  expectFiniteNumber,
  expectNonEmptyString,
  expectOptionalNullableString,
  expectRecord,
} from './platform/jsonDecode.js';

export interface StoredSession {
  readonly origin: PlatformOrigin;
  readonly sessionId: string;
}

interface SerializedSession {
  origin: string;
  sessionId: string;
}

export interface PlatformUser {
  readonly id: number;
  readonly email: string;
  readonly first_name?: string | null;
  readonly last_name?: string | null;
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
    const serialized = session
      ? JSON.stringify({ origin: session.origin.value, sessionId: session.sessionId } satisfies SerializedSession)
      : undefined;
    await this.storage.save(serialized);
    this.epoch += 1;
    this.cached = session;
    this.loaded = true;
  }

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

    const previous = this.current();
    const session: StoredSession = { origin, sessionId };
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

function decodeStoredSession(raw: string | undefined): StoredSession | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<SerializedSession>;
    if (!parsed.origin || !parsed.sessionId) {
      return null;
    }
    return {
      origin: PlatformOrigin.parse(parsed.origin),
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
