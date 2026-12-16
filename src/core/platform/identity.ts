// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

/** The platform's public origin. Cookie sessions accept unsafe requests only when they carry this exact Origin. */
export class PlatformOrigin {
  readonly #value: string;

  private constructor(value: string) {
    this.#value = value;
    Object.freeze(this);
  }

  get value(): string {
    return this.#value;
  }

  static parse(raw: string): PlatformOrigin {
    const trimmed = raw.trim();
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new Error('This is not a valid URL.');
    }
    const protocol = url.protocol.toLowerCase();
    if (protocol !== 'http:' && protocol !== 'https:') {
      throw new Error('The platform URL must start with http:// or https://.');
    }
    if (!url.hostname) {
      throw new Error('The platform URL must contain a host name.');
    }
    if (url.username || url.password || url.search || url.hash) {
      throw new Error('The platform URL must not contain credentials, a query, or a fragment.');
    }
    if (url.pathname && url.pathname !== '/') {
      throw new Error("Use the platform's public URL without a path.");
    }
    const scheme = protocol.slice(0, -1);
    const defaultPort = scheme === 'https' ? '443' : '80';
    const port = !url.port || url.port === defaultPort ? '' : `:${url.port}`;
    return new PlatformOrigin(`${scheme}://${url.hostname.toLowerCase()}${port}`);
  }

  webSocketUrl(pathAndQuery: string): string {
    const url = new URL(this.#value);
    const wsScheme = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${wsScheme}//${url.host}${pathAndQuery}`;
  }

  equals(other: PlatformOrigin | null | undefined): boolean {
    return other !== null && other !== undefined && this.#value === other.value;
  }

  toString(): string {
    return this.#value;
  }

  toJSON(): string {
    return this.#value;
  }
}

/** Validated DATAMIMIC project identifier. */
export function parseProjectId(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\u0000')
  ) {
    throw new Error(`Invalid project ID: ${raw}`);
  }
  return trimmed;
}

/** Unique identity of one platform project. Same projectId on different origins is a different project. */
export interface ProjectRef {
  readonly origin: PlatformOrigin;
  readonly projectId: string;
}

export function createProjectRef(origin: PlatformOrigin, projectId: string): ProjectRef {
  return Object.freeze({
    origin,
    projectId: parseProjectId(projectId),
  });
}

/** Single canonical identity comparison for project references. */
export function projectRefsEqual(a: ProjectRef | null | undefined, b: ProjectRef | null | undefined): boolean {
  if (!a || !b) {
    return a === b;
  }
  return a.origin.equals(b.origin) && a.projectId === b.projectId;
}

/**
 * Opaque authenticated session context bound to one sign-in epoch.
 * Carries no credentials and becomes invalid on sign-out, expiry, or session replacement.
 */
export interface AuthSessionContext {
  readonly epoch: number;
  readonly origin: PlatformOrigin;
  isCurrent(): boolean;
  assertCurrent(): void;
  /** Runs [action] only while this session epoch is still active; returns undefined if stale. */
  runIfCurrent<T>(action: () => T): T | undefined;
}

/**
 * Single authority for validating that [expected] matches [actual] (and optionally belongs to [project]).
 */
export function isAuthContextValid(
  expected: AuthSessionContext,
  actual: AuthSessionContext | null,
  project?: ProjectRef,
): boolean {
  if (actual === null) {
    return false;
  }
  if (actual.epoch !== expected.epoch || !actual.origin.equals(expected.origin)) {
    return false;
  }
  if (project && !project.origin.equals(expected.origin)) {
    return false;
  }
  return expected.isCurrent();
}

export interface PlatformUser {
  readonly id: number;
  readonly email: string;
  readonly first_name?: string | null;
  readonly last_name?: string | null;
}

/** Canonical immutable authentication state shared across IDE adapters without cross-adapter coupling. */
export type AuthState =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'signedOut' }
  | { readonly kind: 'signedIn'; readonly origin: PlatformOrigin; readonly user: PlatformUser };
