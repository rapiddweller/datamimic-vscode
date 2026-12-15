// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as vscode from 'vscode';
import {
  NATIVE_CALLBACK_AUTHORITY,
  NATIVE_CALLBACK_PATH,
  type OAuthGrant,
  PlatformOrigin,
  buildNativeOAuthRedirectUri,
  buildOAuthAuthorizationUrl,
  createOAuthState,
  createPkcePair,
  exchangeOAuthCode,
  registerOAuthClient,
} from '../core/platform/index.js';

const OAUTH_TIMEOUT_MS = 5 * 60_000;

interface CallbackResult {
  readonly code?: string;
  readonly error?: string;
  readonly errorDescription?: string;
}

interface PendingFlow {
  readonly resolve: (result: CallbackResult) => void;
  readonly reject: (error: Error) => void;
}

/** Handles IDE URI callbacks for DATAMIMIC browser OAuth sign-in. */
export class PlatformOAuthBroker implements vscode.UriHandler, vscode.Disposable {
  private readonly pending = new Map<string, PendingFlow>();

  handleUri(uri: vscode.Uri): void {
    if (uri.path !== NATIVE_CALLBACK_PATH) {
      return;
    }
    const params = new URLSearchParams(uri.query);
    const state = params.get('state');
    if (!state) {
      return;
    }
    const flow = this.pending.get(state);
    if (!flow) {
      return;
    }
    this.pending.delete(state);
    flow.resolve({
      code: params.get('code') ?? undefined,
      error: params.get('error') ?? undefined,
      errorDescription: params.get('error_description') ?? undefined,
    });
  }

  async authorizeInBrowser(origin: PlatformOrigin): Promise<OAuthGrant> {
    const callbackTarget = vscode.Uri.parse(
      `${vscode.env.uriScheme}://${NATIVE_CALLBACK_AUTHORITY}${NATIVE_CALLBACK_PATH}`,
    );
    const externalCallback = await vscode.env.asExternalUri(callbackTarget);
    const redirectUri = buildNativeOAuthRedirectUri(origin, externalCallback.toString(true));
    const clientId = await registerOAuthClient(origin, redirectUri);
    const pkce = createPkcePair();
    const state = createOAuthState();
    const authUrl = buildOAuthAuthorizationUrl({
      origin,
      clientId,
      redirectUri,
      codeChallenge: pkce.challenge,
      state,
    });

    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Signing in to ${origin.value} in your browser...`,
        cancellable: true,
      },
      async (_progress, token) => {
        const callbackPromise = this.waitForCallback(state, token);
        const opened = await vscode.env.openExternal(vscode.Uri.parse(authUrl));
        if (!opened) {
          this.cancelPending(state, new Error('Could not open the browser for DATAMIMIC sign-in.'));
        }
        return callbackPromise;
      },
    );

    if (result.error) {
      if (result.error === 'access_denied') {
        throw new Error('Browser sign-in was cancelled.');
      }
      throw new Error(result.errorDescription || `Browser sign-in failed (${result.error}).`);
    }
    if (!result.code) {
      throw new Error('The platform returned no authorization code.');
    }

    return exchangeOAuthCode({
      origin,
      clientId,
      code: result.code,
      redirectUri,
      codeVerifier: pkce.verifier,
    });
  }

  private waitForCallback(state: string, token: vscode.CancellationToken): Promise<CallbackResult> {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        cancelSub.dispose();
        this.pending.delete(state);
      };

      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Browser sign-in timed out. Try again.'));
      }, OAUTH_TIMEOUT_MS);

      const cancelSub = token.onCancellationRequested(() => {
        cleanup();
        reject(new Error('Browser sign-in was cancelled.'));
      });

      this.pending.set(state, {
        resolve: (result) => {
          cleanup();
          resolve(result);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      });
    });
  }

  private cancelPending(state: string, error: Error): void {
    const flow = this.pending.get(state);
    if (!flow) {
      return;
    }
    flow.reject(error);
  }

  dispose(): void {
    for (const flow of this.pending.values()) {
      flow.reject(new Error('DATAMIMIC extension is shutting down.'));
    }
    this.pending.clear();
  }
}
