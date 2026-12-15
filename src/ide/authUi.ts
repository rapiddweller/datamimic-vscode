// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as vscode from 'vscode';
import { PlatformOrigin, type PlatformUser } from '../core/platform/index.js';
import type { AuthState } from './platformSessionAdapter.js';

export interface AuthUiHost {
  readonly authState: AuthState;
  detectedOrigin(): PlatformOrigin | null;
  signIn(origin: PlatformOrigin, email: string, password: string): Promise<PlatformUser>;
  signInWithBrowser(origin: PlatformOrigin): Promise<PlatformUser>;
  signOut(): Promise<boolean>;
  log(message: string): void;
}

const LAST_ORIGIN_KEY = 'datamimic.lastOrigin';
const LAST_EMAIL_KEY = 'datamimic.lastEmail';

/** Guides the user through signing in to a DATAMIMIC Enterprise Platform using session credentials. */
export async function signInInteractive(
  host: AuthUiHost,
  context: vscode.ExtensionContext,
): Promise<boolean> {
  let originRaw =
    host.detectedOrigin()?.value ??
    context.globalState.get<string>(LAST_ORIGIN_KEY) ??
    'https://';
  let email = context.globalState.get<string>(LAST_EMAIL_KEY) ?? '';

  while (true) {
    const enteredUrl = await vscode.window.showInputBox({
      title: 'DATAMIMIC: Sign In',
      prompt: 'Enter the public URL of your DATAMIMIC Platform (for example, http://localhost:3000)',
      value: originRaw,
      ignoreFocusOut: true,
      validateInput: (value) => {
        try {
          PlatformOrigin.parse(value);
          return undefined;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      },
    });
    if (enteredUrl === undefined) {
      return false;
    }
    const origin = PlatformOrigin.parse(enteredUrl);
    originRaw = origin.value;

    const method = await vscode.window.showQuickPick(
      [
        {
          label: '$(globe) Sign in in Browser (SSO / OAuth)',
          description: 'Recommended',
          detail: `Open ${origin.value} in your browser and return to the IDE`,
          id: 'browser' as const,
        },
        {
          label: '$(key) Sign in with Email and Password',
          detail: `Enter credentials directly for ${origin.value}`,
          id: 'password' as const,
        },
      ],
      {
        title: `DATAMIMIC: Choose Sign-In Method (${origin.value})`,
        placeHolder: 'Select how to authenticate with the DATAMIMIC Platform',
        ignoreFocusOut: true,
      },
    );
    if (!method) {
      return false;
    }

    await context.globalState.update(LAST_ORIGIN_KEY, origin.value);

    if (method.id === 'browser') {
      try {
        const user = await host.signInWithBrowser(origin);
        void vscode.window.showInformationMessage(`Signed in to DATAMIMIC as ${user.email} (${origin.value}).`);
        return true;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        host.log(`Browser sign-in failed on ${origin.value}: ${detail}`);
        const retry = await vscode.window.showErrorMessage(`DATAMIMIC sign-in failed: ${detail}`, 'Try Again');
        if (retry !== 'Try Again') {
          return false;
        }
        continue;
      }
    }

    const enteredEmail = await vscode.window.showInputBox({
      title: 'DATAMIMIC: Sign In (1/2)',
      prompt: 'Enter your DATAMIMIC account email',
      value: email,
      ignoreFocusOut: true,
      validateInput: (value) => (value.trim().length > 0 ? undefined : 'Enter your email address.'),
    });
    if (enteredEmail === undefined) {
      return false;
    }
    email = enteredEmail.trim();

    const password = await vscode.window.showInputBox({
      title: 'DATAMIMIC: Sign In (2/2)',
      prompt: `Enter password for ${email} on ${origin.value} (never stored on disk)`,
      password: true,
      ignoreFocusOut: true,
      validateInput: (value) => (value.length > 0 ? undefined : 'Enter your password.'),
    });
    if (password === undefined) {
      return false;
    }

    await context.globalState.update(LAST_EMAIL_KEY, email);

    try {
      const user = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Signing in to ${origin.value}…`,
          cancellable: false,
        },
        () => host.signIn(origin, email, password),
      );
      void vscode.window.showInformationMessage(`Signed in to DATAMIMIC as ${user.email} (${origin.value}).`);
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      host.log(`Sign-in failed for ${email} on ${origin.value}: ${detail}`);
      const retry = await vscode.window.showErrorMessage(`DATAMIMIC sign-in failed: ${detail}`, 'Try Again');
      if (retry !== 'Try Again') {
        return false;
      }
    }
  }
}

export async function signOutInteractive(host: AuthUiHost): Promise<void> {
  if (host.authState.kind !== 'signedIn') {
    void vscode.window.showInformationMessage('You are not signed in to DATAMIMIC.');
    return;
  }
  const revoked = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Signing out of DATAMIMIC…',
      cancellable: false,
    },
    () => host.signOut(),
  );
  if (revoked) {
    void vscode.window.showInformationMessage('Signed out of DATAMIMIC.');
  } else {
    void vscode.window.showWarningMessage(
      'Signed out locally, but the server session could not be revoked. It will expire on its own.',
    );
  }
}
