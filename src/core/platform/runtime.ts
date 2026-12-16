// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type { AuthSessionContext, PlatformOrigin, PlatformUser } from './identity.js';
import type { OAuthGrant } from './oauthClient.js';
import { PlatformHttp, type PlatformTransport } from './platformHttp.js';
import { type PlatformProject, ProjectsApi } from './projectsApi.js';
import { AccountApi, SessionService, type SessionStorage } from './sessionService.js';

/**
 * Narrow authentication and account capability for the session adapter.
 * Never exposes raw credentials, Set-Cookie headers, or concrete transport internals.
 */
export interface PlatformAuthController {
  initialize(): Promise<AuthSessionContext | null>;
  currentContext(): AuthSessionContext | null;
  login(
    origin: PlatformOrigin,
    email: string,
    password: string,
    beforeReplace?: () => Promise<void> | void,
  ): Promise<AuthSessionContext>;
  loginWithOAuth(
    origin: PlatformOrigin,
    grant: OAuthGrant,
    beforeReplace?: () => Promise<void> | void,
  ): Promise<AuthSessionContext>;
  logout(): Promise<boolean>;
  me(): Promise<PlatformUser>;
  listProjects(): Promise<PlatformProject[]>;
}

export interface CreatePlatformRuntimeOptions {
  readonly storage: SessionStorage;
  readonly clientBindingId: string;
  readonly onSessionExpired?: () => void;
}

export interface PlatformRuntime {
  readonly auth: PlatformAuthController;
  readonly transport: PlatformTransport;
}

/**
 * Single factory assembling Platform session storage, HTTP/WebSocket transport, account lookup,
 * and project discovery behind narrow, immutable capability ports.
 */
export function createPlatformRuntime(options: CreatePlatformRuntimeOptions): PlatformRuntime {
  const sessions = new SessionService(options.storage, options.onSessionExpired);
  const http = new PlatformHttp(sessions, options.clientBindingId);
  const account = new AccountApi(http);
  const projects = new ProjectsApi(http);

  const auth = Object.freeze<PlatformAuthController>({
    async initialize(): Promise<AuthSessionContext | null> {
      const stored = await sessions.initialize();
      return stored ? sessions.currentContext() : null;
    },
    currentContext(): AuthSessionContext | null {
      return sessions.currentContext();
    },
    async login(origin, email, password, beforeReplace): Promise<AuthSessionContext> {
      await sessions.login(origin, email, password, beforeReplace);
      const ctx = sessions.currentContext();
      if (!ctx) {
        throw new Error('Platform login succeeded without establishing an active context.');
      }
      return ctx;
    },
    async loginWithOAuth(origin, grant, beforeReplace): Promise<AuthSessionContext> {
      await sessions.loginWithOAuth(origin, grant, beforeReplace);
      const ctx = sessions.currentContext();
      if (!ctx) {
        throw new Error('OAuth login succeeded without establishing an active context.');
      }
      return ctx;
    },
    logout(): Promise<boolean> {
      return sessions.logout();
    },
    me(): Promise<PlatformUser> {
      return account.me();
    },
    listProjects(): Promise<PlatformProject[]> {
      return projects.list();
    },
  });

  const transport = Object.freeze<PlatformTransport>({
    clientBindingId: options.clientBindingId,
    http,
    currentContext(): AuthSessionContext | null {
      return sessions.currentContext();
    },
    openWebSocket(pathAndQuery: string) {
      return sessions.openWebSocket(options.clientBindingId, pathAndQuery);
    },
  });

  return Object.freeze({ auth, transport });
}
