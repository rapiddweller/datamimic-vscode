// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type * as vscode from 'vscode';
import { type ExtensionComposition, composeExtension } from './ide/composition.js';

let activeComposition: ExtensionComposition | null = null;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const composition = composeExtension(context);
  activeComposition = composition;
  await composition.initialize();
}

export async function deactivate(): Promise<void> {
  if (activeComposition) {
    const current = activeComposition;
    activeComposition = null;
    await current.shutdown();
  }
}
