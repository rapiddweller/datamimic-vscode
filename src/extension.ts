// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as vscode from 'vscode';
import type { ObservedGenerationRun } from './core/generation/index.js';
import { signInInteractive, signOutInteractive } from './ide/authUi.js';
import {
  generateModelFromFileCommand,
  migrateFromFileCommand,
  newFileFromTemplateCommand,
} from './ide/creation/creationCommands.js';
import { EditingController } from './ide/editingController.js';
import { GenerationPanelManager } from './ide/generation/generationPanel.js';
import {
  DatamimicTaskProvider,
  GenerationTasksProvider,
  type TaskTreeNode,
  launchGenerationInteractive,
} from './ide/generation/generationTasksProvider.js';
import { HostedLanguageServerController } from './ide/lspController.js';
import { DatamimicMcpProvider } from './ide/mcpProvider.js';
import { DatamimicPlatformService } from './ide/platformService.js';
import { type ProjectTreeNode, ProjectsTreeProvider } from './ide/projectsTreeProvider.js';

let platformService: DatamimicPlatformService | null = null;
let mcpProvider: DatamimicMcpProvider | null = null;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const platform = new DatamimicPlatformService(context);
  platformService = platform;

  const projectsProvider = new ProjectsTreeProvider(platform);
  const editing = new EditingController(platform);
  const lsp = new HostedLanguageServerController(platform);
  const tasksProvider = new GenerationTasksProvider(platform);
  const panels = new GenerationPanelManager(platform, () => {
    void tasksProvider.refresh();
  });
  const mcp = new DatamimicMcpProvider(platform);
  mcpProvider = mcp;

  const openRun = (run: ObservedGenerationRun, comment?: Parameters<GenerationPanelManager['openRun']>[1]) => {
    panels.openRun(run, comment);
    void tasksProvider.refresh();
  };

  const taskProvider = new DatamimicTaskProvider(platform, (run) => openRun(run));

  context.subscriptions.push(
    platform,
    projectsProvider,
    editing,
    lsp,
    tasksProvider,
    panels,
    mcp,
    vscode.window.registerTreeDataProvider('datamimic.projects', projectsProvider),
    vscode.window.registerTreeDataProvider('datamimic.generationTasks', tasksProvider),
    vscode.tasks.registerTaskProvider(DatamimicTaskProvider.type, taskProvider),

    vscode.commands.registerCommand('datamimic.signIn', async () => {
      await signInInteractive(platform, context);
    }),

    vscode.commands.registerCommand('datamimic.signOut', async () => {
      await signOutInteractive(platform);
    }),

    vscode.commands.registerCommand('datamimic.refreshProjects', async () => {
      await projectsProvider.refresh();
    }),

    vscode.commands.registerCommand('datamimic.openProject', async (node?: ProjectTreeNode) => {
      try {
        if (node && node.kind === 'project') {
          await platform.openProject(node.project);
          return;
        }
        if (platform.authState.kind !== 'signedIn') {
          const ok = await signInInteractive(platform, context);
          if (!ok) {
            return;
          }
        }
        const list = await platform.projects.list();
        if (list.length === 0) {
          void vscode.window.showInformationMessage('No projects found on the DATAMIMIC Platform.');
          return;
        }
        const picked = await vscode.window.showQuickPick(
          list.map((project) => ({ label: project.name, description: project.id, project })),
          { title: 'Open DATAMIMIC Project' },
        );
        if (picked) {
          await platform.openProject(picked.project);
        }
      } catch (error) {
        void vscode.window.showErrorMessage(
          `Could not open project: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }),

    vscode.commands.registerCommand('datamimic.syncNow', async () => {
      const workspace = platform.activeWorkspace;
      if (!workspace) {
        void vscode.window.showWarningMessage('No connected DATAMIMIC project folder in this window.');
        return;
      }
      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Syncing ${workspace.identity.projectName}…`,
            cancellable: false,
          },
          async () => {
            await workspace.workspace.refreshAndSync();
          },
        );
      } catch (error) {
        void vscode.window.showErrorMessage(
          `Sync failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }),

    vscode.commands.registerCommand('datamimic.newFileFromTemplate', async (uri?: vscode.Uri) => {
      await newFileFromTemplateCommand(platform, uri);
    }),

    vscode.commands.registerCommand('datamimic.generateModelFromFile', async (uri?: vscode.Uri) => {
      await generateModelFromFileCommand(platform, uri);
    }),

    vscode.commands.registerCommand('datamimic.migrateFromFile', async (uri?: vscode.Uri) => {
      await migrateFromFileCommand(platform, uri);
    }),

    vscode.commands.registerCommand('datamimic.generateData', async () => {
      await launchGenerationInteractive(platform, (run) => openRun(run));
    }),

    vscode.commands.registerCommand('datamimic.refreshTasks', async () => {
      await tasksProvider.refresh();
    }),

    vscode.commands.registerCommand('datamimic.previousTasksPage', async () => {
      await tasksProvider.goToPage(tasksProvider.currentPage - 1);
    }),

    vscode.commands.registerCommand('datamimic.nextTasksPage', async () => {
      await tasksProvider.goToPage(tasksProvider.currentPage + 1);
    }),

    vscode.commands.registerCommand('datamimic.openTaskDetails', (node?: TaskTreeNode) => {
      const workspace = platform.activeWorkspace;
      const auth = platform.currentAuthContext();
      if (!workspace || !auth || !node || node.kind !== 'task') {
        return;
      }
      const run = platform.generationService.observe({
        project: workspace.project,
        taskId: node.task.taskId,
        auth,
      });
      panels.openRun(run, node.task.comment);
    }),

    vscode.commands.registerCommand('datamimic.stopTask', async (node?: TaskTreeNode) => {
      const workspace = platform.activeWorkspace;
      const auth = platform.currentAuthContext();
      if (!workspace || !auth || !node || node.kind !== 'task') {
        return;
      }
      try {
        await platform.generationService.stop({
          project: workspace.project,
          taskId: node.task.taskId,
          auth,
        });
        void tasksProvider.refresh();
      } catch (error) {
        void vscode.window.showErrorMessage(
          `Stop failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }),

    vscode.commands.registerCommand('datamimic.lspMenu', async () => {
      await lsp.showMenu();
    }),

    vscode.commands.registerCommand('datamimic.fileActions', async () => {
      await editing.showActiveFileActions();
    }),

    vscode.commands.registerCommand('datamimic.takeOverLock', async (localPath?: string) => {
      await editing.takeOverLockFromCommand(localPath);
    }),

    vscode.commands.registerCommand('datamimic.keepLocalVersion', async (localPath?: string) => {
      await editing.keepLocalVersion(localPath);
    }),

    vscode.commands.registerCommand('datamimic.usePlatformVersion', async (localPath?: string) => {
      await editing.usePlatformVersion(localPath);
    }),

    vscode.commands.registerCommand('datamimic.retryUpload', async (localPath?: string) => {
      await editing.retryUpload(localPath);
    }),

    vscode.commands.registerCommand('datamimic.reconnectLiveUpdates', () => {
      platform.activeWorkspace?.workspace.reconnect();
    }),

    vscode.commands.registerCommand('datamimic.reconnectMcp', async () => {
      await mcp.reconnect();
    }),

    vscode.commands.registerCommand('datamimic.showOutput', () => {
      platform.output.show(true);
    }),
  );

  await platform.initialize();
  await lsp.onContextChanged();
  await mcp.onContextChanged();
}

export async function deactivate(): Promise<void> {
  if (mcpProvider) {
    mcpProvider.shutdown();
    mcpProvider = null;
  }
  if (platformService) {
    await platformService.shutdown();
    platformService = null;
  }
}
