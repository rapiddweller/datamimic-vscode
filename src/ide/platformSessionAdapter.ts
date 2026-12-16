// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as vscode from 'vscode';
import type {
  AuthSessionContext,
  AuthState,
  OAuthGrant,
  PlatformAuthController,
  PlatformOrigin,
  PlatformProject,
  PlatformUser,
} from '../core/platform/index.js';

export interface PlatformSessionAdapterOptions {
  readonly auth: PlatformAuthController;
  readonly onBeforeLogin: () => Promise<void>;
  readonly onBeforeLogout: () => Promise<void>;
  readonly onSignedIn: () => Promise<void>;
  readonly log: (message: string) => void;
}

/**
 * Narrow VS Code adapter for Platform authentication, session state, and project listing.
 * Owns neither workspace sync nor feature lifecycles.
 */
export class PlatformSessionAdapter implements vscode.Disposable {
  private readonly onAuthChangedEmitter = new vscode.EventEmitter<AuthState>();
  public readonly onAuthChanged = this.onAuthChangedEmitter.event;

  private currentAuth: AuthState = { kind: 'unknown' };

  constructor(private readonly options: PlatformSessionAdapterOptions) {}

  get authState(): AuthState {
    return this.currentAuth;
  }

  currentAuthContext(): AuthSessionContext | null {
    return this.options.auth.currentContext();
  }

  async initialize(): Promise<void> {
    const stored = await this.options.auth.initialize();
    if (!stored) {
      this.setAuth({ kind: 'signedOut' });
      return;
    }
    try {
      const user = await this.options.auth.me();
      this.options.log(`Restored session for ${user.email} on ${stored.origin.value}.`);
      this.setAuth({ kind: 'signedIn', origin: stored.origin, user });
      await this.options.onSignedIn();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.options.log(`Stored session could not be verified: ${detail}`);
      this.setAuth({ kind: 'signedOut' });
    }
  }

  async signIn(origin: PlatformOrigin, email: string, password: string): Promise<PlatformUser> {
    await this.options.auth.login(origin, email, password, this.options.onBeforeLogin);
    return this.finishSignIn(origin);
  }

  async signInWithOAuth(
    origin: PlatformOrigin,
    grant: OAuthGrant,
  ): Promise<PlatformUser> {
    await this.options.auth.loginWithOAuth(origin, grant, this.options.onBeforeLogin);
    return this.finishSignIn(origin);
  }

  private async finishSignIn(origin: PlatformOrigin): Promise<PlatformUser> {
    const user = await this.options.auth.me();
    this.options.log(`Signed in as ${user.email} on ${origin.value}.`);
    this.setAuth({ kind: 'signedIn', origin, user });
    await this.options.onSignedIn();
    return user;
  }

  async signOut(): Promise<boolean> {
    await this.options.onBeforeLogout();
    const revoked = await this.options.auth.logout();
    this.options.log(revoked ? 'Signed out cleanly.' : 'Signed out locally; server revocation failed.');
    this.setAuth({ kind: 'signedOut' });
    return revoked;
  }

  markSignedOut(): void {
    this.setAuth({ kind: 'signedOut' });
  }

  async listProjects(): Promise<PlatformProject[]> {
    return this.options.auth.listProjects();
  }

  private setAuth(next: AuthState): void {
    this.currentAuth = next;
    void vscode.commands.executeCommand('setContext', 'datamimic.signedIn', next.kind === 'signedIn');
    this.onAuthChangedEmitter.fire(next);
  }

  dispose(): void {
    this.onAuthChangedEmitter.dispose();
  }
}
