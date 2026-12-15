// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { CreationService } from '../core/creation/index.js';
import {
  GenerationService,
  type ObservedGenerationRun,
  type StartGenerationResult,
  type TaskType,
} from '../core/generation/index.js';
import { LspApi, LspService, type LspState, type LspTarget } from '../core/lsp/index.js';
import { type McpCredentialStore, type McpTarget, createMcpService } from '../core/mcp/index.js';
import {
  PlatformHttp,
  PlatformOrigin,
  type PlatformProject,
  SessionService,
} from '../core/platform/index.js';
import {
  type ConnectedWorkspace,
  type DetectedProjectFolder,
  LocksApi,
  type SyncedFileRef,
  UploadTaskApi,
  WorkspaceApi,
  WorkspaceManager,
  type WorkspaceState,
  type WorkspaceUpdate,
} from '../core/workspace/index.js';
import { signInInteractive, signOutInteractive } from './authUi.js';
import { PlatformOAuthBroker } from './oauthBrowserFlow.js';
import {
  generateModelFromFileCommand,
  migrateFromFileCommand,
  newFileFromTemplateCommand,
} from './creation/creationCommands.js';
import { EditingController } from './editingController.js';
import { GenerationPanelManager } from './generation/generationPanel.js';
import {
  DatamimicTaskProvider,
  GenerationTasksProvider,
  type TaskTreeNode,
  launchGenerationInteractive,
} from './generation/generationTasksProvider.js';
import { HostedLanguageServerController } from './lspController.js';
import { DatamimicMcpProvider } from './mcpProvider.js';
import { PlatformSessionAdapter } from './platformSessionAdapter.js';
import { type ProjectTreeNode, ProjectsTreeProvider } from './projectsTreeProvider.js';

export interface ExtensionTestSeam {
  signIn(originUrl: string, email: string, password: string): Promise<void>;
  signOut(): Promise<boolean>;
  reconcile(): Promise<void>;
  getWorkspaceState(): WorkspaceState;
  getAuthKind(): string;
  getLspState(): LspState;
  hasMcpDefinition(): boolean;
  startGeneration(taskType?: TaskType, failSave?: boolean): Promise<StartGenerationResult>;
}

export interface ExtensionComposition {
  initialize(): Promise<void>;
  shutdown(): Promise<void>;
  readonly testSeam?: ExtensionTestSeam;
}

function productCode(): string {
  return vscode.env.appName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'vscode';
}

function sessionSecretKey(): string {
  return `datamimic.session.${productCode()}`;
}

function projectsBaseDirectory(): string {
  const configured = vscode.workspace.getConfiguration('datamimic').get<string>('projectsDirectory', '').trim();
  if (configured) {
    return configured.startsWith('~') ? path.join(os.homedir(), configured.slice(1)) : path.resolve(configured);
  }
  return path.join(os.homedir(), 'DATAMIMIC');
}

function openFolderRoots(): string[] {
  if (!vscode.workspace.isTrusted && (vscode.workspace.workspaceFolders?.length ?? 0) > 0) {
    return [];
  }
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((wf) => wf.uri.scheme === 'file')
    .map((wf) => wf.uri.fsPath);
}

/**
 * Single composition root wiring the six core modules to narrow VS Code adapters.
 * Registers all disposables once and owns orderly shutdown.
 */
export function composeExtension(context: vscode.ExtensionContext): ExtensionComposition {
  const output = vscode.window.createOutputChannel('DATAMIMIC');
  const log = (message: string): void => {
    const timestamp = new Date().toISOString();
    output.appendLine(`[${timestamp}] ${message}`);
  };

  const clientBindingId = `dm-vscode-${randomUUID()}`;
  const secretKey = sessionSecretKey();

  const onWorkspaceChangedEmitter = new vscode.EventEmitter<ConnectedWorkspace | null>();
  const onWorkspaceUpdateEmitter = new vscode.EventEmitter<{
    workspace: ConnectedWorkspace;
    update: WorkspaceUpdate;
  }>();

  let shutdownStarted = false;
  let detectedFolder: DetectedProjectFolder | null = null;
  let lastPublishedActive: ConnectedWorkspace | null = null;

  const sessions = new SessionService(
    {
      load: async () => context.secrets.get(secretKey),
      save: async (value) => {
        if (value === undefined) {
          await context.secrets.delete(secretKey);
        } else {
          await context.secrets.store(secretKey, value);
        }
      },
    },
    () => {
      log('Platform session expired.');
      void handleSessionEnded(false);
    },
  );

  const http = new PlatformHttp(sessions, clientBindingId);
  const workspaceApi = new WorkspaceApi(http);
  const locksApi = new LocksApi(http);
  const uploadsApi = new UploadTaskApi(http);
  const lspApi = new LspApi(http);

  const creationService = new CreationService({
    workspaceApi,
    uploadsApi,
    currentAuthContext: () => sessions.currentContext(),
  });

  const generationService = new GenerationService({
    http,
    currentAuthContext: () => sessions.currentContext(),
  });

  const mcpStore: McpCredentialStore = {
    load: async (key) => context.secrets.get(`datamimic.mcp.${key}`),
    save: async (key, value) => {
      await context.secrets.store(`datamimic.mcp.${key}`, value);
    },
  };
  const mcpLockDir = path.join(context.globalStorageUri.fsPath, 'mcp-locks');

  const workspaceManager = new WorkspaceManager({
    workspaceApi,
    locksApi,
    sessions,
    clientBindingId,
    editor: {
      hasUnsavedEdits: (localFile) => {
        const resolved = path.resolve(localFile);
        return vscode.workspace.textDocuments.some(
          (doc) => doc.uri.scheme === 'file' && path.resolve(doc.uri.fsPath) === resolved && doc.isDirty,
        );
      },
      filesChanged: () => {
        // VS Code automatically reloads clean buffers when files change atomically on disk.
      },
    },
    log,
  });

  const closeActiveWorkspace = async (releaseLocks: boolean): Promise<void> => {
    await workspaceManager.close(releaseLocks);
    await vscode.commands.executeCommand('setContext', 'datamimic.projectConnected', false);
  };

  const detectWorkspaceFolder = (): string[] => {
    const roots = openFolderRoots();
    detectedFolder = workspaceManager.detectProjectFolder(roots);
    return roots;
  };

  const platformSession = new PlatformSessionAdapter({
    sessions,
    http,
    onBeforeLogin: async () => {
      await closeActiveWorkspace(true);
    },
    onBeforeLogout: async () => {
      await closeActiveWorkspace(true);
    },
    onSignedIn: async () => {
      await reconcileActiveWorkspace();
    },
    log,
  });

  const reconcileActiveWorkspace = async (): Promise<void> => {
    const roots = detectWorkspaceFolder();
    const authContext = platformSession.authState.kind === 'signedIn' ? sessions.currentContext() : null;
    await workspaceManager.reconcile(roots, authContext);
  };

  const handleSessionEnded = async (releaseLocks: boolean): Promise<void> => {
    await closeActiveWorkspace(releaseLocks);
    platformSession.markSignedOut();
    const choice = await vscode.window.showWarningMessage(
      'Your DATAMIMIC session has ended. Sign in again to resume syncing and locks.',
      'Sign In',
    );
    if (choice === 'Sign In') {
      await vscode.commands.executeCommand('datamimic.signIn');
    }
  };

  const openProject = async (project: PlatformProject): Promise<void> => {
    const authContext = sessions.currentContext();
    if (platformSession.authState.kind !== 'signedIn' || !authContext) {
      throw new Error('Sign in to a DATAMIMIC Platform first.');
    }

    const baseDir = projectsBaseDirectory();
    const prepared = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Opening DATAMIMIC project "${project.name}"`,
        cancellable: false,
      },
      async (progress) => {
        progress.report({ message: 'Downloading project files…' });
        return workspaceManager.prepareProjectFolder(baseDir, project, authContext);
      },
    );

    if (prepared.alreadyActive) {
      void vscode.window.showInformationMessage(`Project "${project.name}" is already open in this window.`);
      return;
    }

    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(prepared.targetDir), {
      forceNewWindow: false,
    });
  };

  const syncedFile = (uriOrPath: vscode.Uri | string): SyncedFileRef | null => {
    const active = workspaceManager.active;
    if (!active) {
      return null;
    }
    const localPath = typeof uriOrPath === 'string' ? uriOrPath : uriOrPath.scheme === 'file' ? uriOrPath.fsPath : null;
    if (!localPath) {
      return null;
    }
    return active.paths.syncedFile(localPath);
  };

  const unsubWorkspaceState = workspaceManager.subscribeState((state) => {
    const nextActive = state.kind === 'connected' ? state.active : null;
    if (state.kind === 'failed') {
      void vscode.window.showWarningMessage(state.reason);
    }
    if (nextActive !== lastPublishedActive) {
      lastPublishedActive = nextActive;
      void vscode.commands.executeCommand('setContext', 'datamimic.projectConnected', nextActive !== null);
      onWorkspaceChangedEmitter.fire(nextActive);
    }
  });

  const unsubWorkspaceUpdates = workspaceManager.subscribeUpdates(({ active, update }) => {
    onWorkspaceUpdateEmitter.fire({ workspace: active, update });
  });

  const unsubAuthGeneration = platformSession.onAuthChanged((auth) => {
    if (auth.kind !== 'signedIn') {
      generationService.invalidateSession();
    }
  });

  const oauthBroker = new PlatformOAuthBroker();
  context.subscriptions.push(oauthBroker, vscode.window.registerUriHandler(oauthBroker));

  const authUiHost = {
    get authState() {
      return platformSession.authState;
    },
    detectedOrigin: () => detectedFolder?.identity.origin ?? null,
    signIn: (origin: Parameters<PlatformSessionAdapter['signIn']>[0], email: string, password: string) =>
      platformSession.signIn(origin, email, password),
    signInWithBrowser: async (origin: Parameters<PlatformSessionAdapter['signIn']>[0]) =>
      platformSession.signInWithOAuth(origin, await oauthBroker.authorizeInBrowser(origin)),
    signOut: () => platformSession.signOut(),
    log,
  };

  const projectsProvider = new ProjectsTreeProvider({
    get authState() {
      return platformSession.authState;
    },
    onAuthChanged: platformSession.onAuthChanged,
    onWorkspaceChanged: onWorkspaceChangedEmitter.event,
    listProjects: () => platformSession.listProjects(),
    detectedOrigin: () => detectedFolder?.identity.origin ?? null,
    activeProjectId: () => workspaceManager.active?.identity.projectId ?? null,
    log,
  });

  const editing = new EditingController({
    get activeWorkspace() {
      return workspaceManager.active;
    },
    onWorkspaceChanged: onWorkspaceChangedEmitter.event,
    onWorkspaceUpdate: onWorkspaceUpdateEmitter.event,
    syncedFile,
    log,
  });

  const lsp = new HostedLanguageServerController({
    onAuthChanged: platformSession.onAuthChanged,
    onWorkspaceChanged: onWorkspaceChangedEmitter.event,
    isSignedIn: () => platformSession.authState.kind === 'signedIn',
    createService: (host, onTurnedOff) =>
      new LspService({
        api: lspApi,
        sessions,
        clientBindingId,
        currentAuthContext: () => sessions.currentContext(),
        host,
        log,
        onTurnedOff,
      }),
    lspTarget: (): LspTarget | null =>
      detectedFolder ? { identity: detectedFolder.identity, paths: detectedFolder.folder } : null,
    log,
  });

  const generationUiHost = {
    generationService,
    onWorkspaceChanged: onWorkspaceChangedEmitter.event,
    get activeWorkspace() {
      return workspaceManager.active;
    },
    currentAuthContext: () => sessions.currentContext(),
    log,
  };

  const tasksProvider = new GenerationTasksProvider(generationUiHost);
  const panels = new GenerationPanelManager(generationService, () => {
    void tasksProvider.refresh();
  });

  const mcp = new DatamimicMcpProvider({
    onAuthChanged: platformSession.onAuthChanged,
    onWorkspaceChanged: onWorkspaceChangedEmitter.event,
    createService: (settings) =>
      createMcpService({
        http,
        productCode: productCode(),
        store: mcpStore,
        lockDir: mcpLockDir,
        currentAuthContext: () => sessions.currentContext(),
        settings,
        log,
        warn: (msg) => {
          log(`MCP warning: ${msg}`);
          void vscode.window.showWarningMessage(msg);
        },
      }),
    mcpTarget: (): McpTarget | null => {
      const active = workspaceManager.active;
      return active ? { project: active.project, projectName: active.identity.projectName, root: active.paths.root } : null;
    },
    log,
  });

  const openRun = (run: ObservedGenerationRun, comment?: Parameters<GenerationPanelManager['openRun']>[1]) => {
    panels.openRun(run, comment);
    void tasksProvider.refresh();
  };

  const taskProvider = new DatamimicTaskProvider(generationUiHost, (run) => openRun(run));

  const creationUiHost = {
    creationService,
    get activeWorkspace() {
      return workspaceManager.active;
    },
    currentAuthContext: () => sessions.currentContext(),
  };

  const shutdown = async (): Promise<void> => {
    if (shutdownStarted) {
      return;
    }
    shutdownStarted = true;
    mcp.shutdown();
    generationService.dispose();
    await closeActiveWorkspace(platformSession.authState.kind === 'signedIn');
  };

  context.subscriptions.push(
    output,
    onWorkspaceChangedEmitter,
    onWorkspaceUpdateEmitter,
    { dispose: unsubWorkspaceState },
    { dispose: unsubWorkspaceUpdates },
    unsubAuthGeneration,
    platformSession,
    projectsProvider,
    editing,
    lsp,
    tasksProvider,
    panels,
    mcp,
    {
      dispose: () => {
        void shutdown();
      },
    },
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void reconcileActiveWorkspace();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      void reconcileActiveWorkspace();
    }),
    vscode.window.registerTreeDataProvider('datamimic.projects', projectsProvider),
    vscode.window.registerTreeDataProvider('datamimic.generationTasks', tasksProvider),
    vscode.tasks.registerTaskProvider(DatamimicTaskProvider.type, taskProvider),

    vscode.commands.registerCommand('datamimic.signIn', async () => {
      await signInInteractive(authUiHost, context);
    }),

    vscode.commands.registerCommand('datamimic.signOut', async () => {
      await signOutInteractive(authUiHost);
    }),

    vscode.commands.registerCommand('datamimic.refreshProjects', async () => {
      await projectsProvider.refresh();
      if (workspaceManager.active) {
        await workspaceManager.active.workspace.syncNow();
      }
    }),

    vscode.commands.registerCommand('datamimic.openProject', async (node?: ProjectTreeNode) => {
      try {
        if (node && node.kind === 'project') {
          await openProject(node.project);
          return;
        }
        if (platformSession.authState.kind !== 'signedIn') {
          const ok = await signInInteractive(authUiHost, context);
          if (!ok) {
            return;
          }
        }
        const list = await platformSession.listProjects();
        if (list.length === 0) {
          void vscode.window.showInformationMessage('No projects found on the DATAMIMIC Platform.');
          return;
        }
        const picked = await vscode.window.showQuickPick(
          list.map((project) => ({ label: project.name, description: project.id, project })),
          { title: 'Open DATAMIMIC Project' },
        );
        if (picked) {
          await openProject(picked.project);
        }
      } catch (error) {
        void vscode.window.showErrorMessage(
          `Could not open project: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }),

    vscode.commands.registerCommand('datamimic.syncNow', async () => {
      const workspace = workspaceManager.active;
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
      await newFileFromTemplateCommand(creationUiHost, uri);
    }),

    vscode.commands.registerCommand('datamimic.generateModelFromFile', async (uri?: vscode.Uri) => {
      await generateModelFromFileCommand(creationUiHost, uri);
    }),

    vscode.commands.registerCommand('datamimic.migrateFromFile', async (uri?: vscode.Uri) => {
      await migrateFromFileCommand(creationUiHost, uri);
    }),

    vscode.commands.registerCommand('datamimic.generateData', async () => {
      await launchGenerationInteractive(generationUiHost, (run) => openRun(run));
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
      const workspace = workspaceManager.active;
      const auth = sessions.currentContext();
      if (!workspace || !auth || !node || node.kind !== 'task') {
        return;
      }
      const run = generationService.observe({
        project: workspace.project,
        taskId: node.task.taskId,
        auth,
      });
      panels.openRun(run, node.task.comment);
    }),

    vscode.commands.registerCommand('datamimic.stopTask', async (node?: TaskTreeNode) => {
      const workspace = workspaceManager.active;
      const auth = sessions.currentContext();
      if (!workspace || !auth || !node || node.kind !== 'task') {
        return;
      }
      try {
        await generationService.stop({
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
      workspaceManager.active?.workspace.reconnect();
    }),

    vscode.commands.registerCommand('datamimic.reconnectMcp', async () => {
      await mcp.reconnect();
    }),

    vscode.commands.registerCommand('datamimic.showOutput', () => {
      output.show(true);
    }),
  );

  const testSeam: ExtensionTestSeam | undefined =
    context.extensionMode === vscode.ExtensionMode.Test
      ? {
          signIn: async (originUrl, email, password) => {
            await platformSession.signIn(PlatformOrigin.parse(originUrl), email, password);
          },
          signOut: () => platformSession.signOut(),
          reconcile: () => reconcileActiveWorkspace(),
          getWorkspaceState: () => workspaceManager.state,
          getAuthKind: () => platformSession.authState.kind,
          getLspState: () => lsp.getState(),
          hasMcpDefinition: () => mcp.provideMcpServerDefinitions().length > 0,
          startGeneration: async (taskType = 'standard', failSave = false) => {
            const active = workspaceManager.active;
            const auth = sessions.currentContext();
            if (!active || !auth) {
              throw new Error('No active workspace or session.');
            }
            return generationService.start({
              workspace: active.workspace,
              auth,
              taskType,
              editorSaver: failSave
                ? {
                    saveDirtyDocuments: async () => ({
                      savedPaths: [],
                      failed: [{ path: 'datamimic.xml', reason: 'Simulated host save failure' }],
                    }),
                  }
                : undefined,
            });
          },
        }
      : undefined;

  return {
    initialize: async () => {
      detectWorkspaceFolder();
      await platformSession.initialize();
      await lsp.onContextChanged();
      await mcp.onContextChanged();
    },
    shutdown,
    testSeam,
  };
}
