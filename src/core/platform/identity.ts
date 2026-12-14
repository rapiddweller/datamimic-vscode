// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type { PlatformHttp, PlatformOrigin } from '../platformHttp.js';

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
 * Narrow transport construction port for feature adapters.
 * UI adapters must not consume this port.
 */
export interface PlatformTransportPort {
  readonly clientBindingId: string;
  forContext(context: AuthSessionContext): PlatformHttp;
}

export function createFeatureTransport(http: PlatformHttp): PlatformTransportPort {
  return {
    clientBindingId: http.clientBindingId,
    forContext(context: AuthSessionContext): PlatformHttp {
      return http.forContext(context);
    },
  };
}
