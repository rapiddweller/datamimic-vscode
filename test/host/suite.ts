// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ProjectFolder } from '../../src/core/workspace/projectFolder.js';
import type { ExtensionTestSeam } from '../../src/ide/composition.js';
import { FakePlatform, waitFor } from '../fakePlatform.js';

const EXTENSION_ID = 'rapiddweller.datamimic-vscode';

async function testActivationCommandsAndCapabilities(ext: vscode.Extension<ExtensionTestSeam | undefined>): Promise<void> {
  const pkg = ext.packageJSON as {
    capabilities: { virtualWorkspaces: { supported: boolean }; untrustedWorkspaces: { supported: boolean } };
    contributes: { commands: Array<{ command: string }> };
  };
  assert.equal(pkg.capabilities.virtualWorkspaces.supported, false);
  assert.equal(pkg.capabilities.untrustedWorkspaces.supported, false);

  const registered = await vscode.commands.getCommands(true);
  for (const cmd of pkg.contributes.commands) {
    assert.ok(registered.includes(cmd.command), `Expected command ${cmd.command} to be registered`);
  }

  const tasksBeforeConnect = await vscode.tasks.fetchTasks({ type: 'datamimic' });
  assert.equal(tasksBeforeConnect.length, 0, 'Expected no datamimic tasks before connecting a workspace');
}

async function testFullLifecycleAgainstFakePlatform(
  seam: ExtensionTestSeam,
  workspaceRoot: string,
  originUrl: string,
  platform: FakePlatform,
): Promise<void> {
  const folder = new ProjectFolder(workspaceRoot);
  folder.writeIdentity({
    origin: platform.origin,
    projectId: 'host-proj-1',
    projectName: 'HostDemo',
  });

  await seam.signIn(originUrl, platform.validEmail, platform.validPassword);
  await waitFor(() => seam.getWorkspaceState().kind === 'connected', 8_000);
  assert.equal(seam.getAuthKind(), 'signedIn');

  const tasksAfterConnect = await vscode.tasks.fetchTasks({ type: 'datamimic' });
  assert.ok(tasksAfterConnect.length >= 1, 'Expected datamimic TaskProvider to provide tasks once connected');

  const localXml = path.join(workspaceRoot, 'datamimic.xml');
  await waitFor(() => fs.existsSync(localXml), 8_000);
  assert.equal(fs.readFileSync(localXml, 'utf8'), '<setup/>');
  assert.equal(seam.hasMcpDefinition(), true);

  // Negative test: blocked save must not dispatch a generation task
  const blocked = await seam.startGeneration('standard', true);
  assert.equal(blocked.kind, 'blocked');
  assert.equal(platform.tasks.size, 0);

  // Valid generation start + run observation + panel/task execution
  const started = await seam.startGeneration('standard', false);
  assert.equal(started.kind, 'started');
  assert.equal(platform.tasks.size, 1);
  if (started.kind === 'started') {
    const fakeTask = platform.tasks.get(started.taskId)!;
    fakeTask.status = 'SUCCESS';
    fakeTask.log += 'Host test complete\n';
    fakeTask.logCompleted = true;

    const snap = await started.run.refreshNow();
    assert.equal(snap.status, 'SUCCESS');
  }

  // Native VS Code Task execution via TaskProvider
  console.log('[host-test] executing native VS Code task');
  const tasks = await vscode.tasks.fetchTasks({ type: 'datamimic' });
  const standardTask = tasks.find((t) => t.definition.taskType === 'standard') ?? tasks[0];
  assert.ok(standardTask, 'Expected standard datamimic task');
  const taskExitCode = await new Promise<number | undefined>((resolve, reject) => {
    const timer = setTimeout(() => {
      sub.dispose();
      reject(new Error('Native VS Code task did not complete within 15s'));
    }, 15_000);
    const sub = vscode.tasks.onDidEndTaskProcess((e) => {
      if (e.execution.task.definition.type === 'datamimic') {
        clearTimeout(timer);
        sub.dispose();
        resolve(e.exitCode);
      }
    });
    void vscode.tasks.executeTask(standardTask).then(
      async () => {
        await waitFor(() => platform.tasks.size >= 2, 10_000);
        for (const task of platform.tasks.values()) {
          task.status = 'SUCCESS';
          task.log += 'Task done\n';
          task.logCompleted = true;
        }
      },
      (err) => {
        clearTimeout(timer);
        sub.dispose();
        reject(err);
      },
    );
  });
  assert.equal(taskExitCode, 0);

  // Sign-out tears down workspace, LSP, and MCP cleanly
  const revoked = await seam.signOut();
  assert.equal(revoked, true);
  assert.equal(seam.getAuthKind(), 'signedOut');
  assert.equal(seam.getWorkspaceState().kind, 'disconnected');
  assert.equal(seam.getLspState().status, 'SIGNED_OUT');
  assert.equal(seam.hasMcpDefinition(), false);
}

export async function run(): Promise<void> {
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  assert.ok(workspaceFolder, 'Expected an open test workspace folder');

  const platform = new FakePlatform();
  await platform.start();
  platform.addProject('host-proj-1', 'HostDemo');
  platform.putFile('host-proj-1', 'datamimic.xml', '<setup/>');

  try {
    console.log('[host-test] activating extension');
    const ext = vscode.extensions.getExtension<ExtensionTestSeam | undefined>(EXTENSION_ID);
    assert.ok(ext, `Extension ${EXTENSION_ID} not found`);
    const seam = await ext.activate();
    assert.ok(ext.isActive, 'Extension should be active');
    assert.ok(seam, 'Expected ExtensionTestSeam in ExtensionMode.Test');

    console.log('[host-test] verifying commands and capabilities');
    await testActivationCommandsAndCapabilities(ext);
    console.log('[host-test] verifying full lifecycle against FakePlatform');
    await testFullLifecycleAgainstFakePlatform(seam, workspaceFolder, platform.origin.value, platform);
    console.log('[host-test] all assertions passed');
  } finally {
    await platform.stop();
  }
}
