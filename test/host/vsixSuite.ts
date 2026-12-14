// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';

const EXTENSION_ID = 'rapiddweller.datamimic-vscode';

export async function run(): Promise<void> {
  const ext = vscode.extensions.getExtension(EXTENSION_ID);
  assert.ok(ext, `Installed VSIX extension ${EXTENSION_ID} not found`);

  const exports = await ext.activate();
  assert.equal(ext.isActive, true, 'Installed VSIX extension must activate');
  assert.equal(exports, undefined, 'Production VSIX must not expose test seam exports');

  const pkg = ext.packageJSON as {
    publisher: string;
    name: string;
    contributes: { commands: Array<{ command: string }> };
  };
  assert.equal(pkg.publisher, 'rapiddweller');
  assert.equal(pkg.name, 'datamimic-vscode');

  const registered = await vscode.commands.getCommands(true);
  for (const cmd of pkg.contributes.commands) {
    assert.ok(registered.includes(cmd.command), `VSIX missing registered command: ${cmd.command}`);
  }
}
