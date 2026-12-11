// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { CreationService } from '../core/creation/index.js';
import { GenerationService } from '../core/generation/index.js';
import { LspApi, LspService, type LspClientHost, type LspTarget } from '../core/lsp/index.js';
import type { FolderIdentity } from '../core/workspace/index.js';
import {
  type McpCredentialStore,
  type McpService,
  type McpSettings,
  type McpTarget,
  createMcpService,
} from '../core/mcp/index.js';
import {
  type AuthSessionContext,
  type PlatformTransportPort,
  createFeatureTransport,
} from '../core/platform/index.js';
import { PlatformHttp, type PlatformOrigin } from '../core/platformHttp.js';
import { type PlatformProject, ProjectsApi } from '../core/projectsApi.js';
import { AccountApi, type PlatformUser, SessionService } from '../core/sessionService.js';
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

export type { SyncedFileRef } from '../core/workspace/index.js';

export type AuthState =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'signedOut' }
  | { readonly kind: 'signedIn'; readonly origin: PlatformOrigin; readonly user: PlatformUser };

/** Transitional alias for the active connected workspace owned by WorkspaceManager. */
export type ActiveWorkspace = ConnectedWorkspace;

function productCode(): string {
  return vscode.env.appName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'vscode';
}

function sessionSecretKey(): string {
  return `datamimic.session.${productCode()}`;
}

/**
 * Transitional extension facade owning the platform session, APIs, active synced workspace, and diagnostics log.
 * Retained while Epic #3 migrates consumers to typed module ports (removed in ARCH-11).
 */
export class DatamimicPlatformService implements vscode.Disposable {
  public readonly output: vscode.OutputChannel;
  public readonly clientBindingId: string = `dm-vscode-${randomUUID()}`;
  public readonly sessions: SessionService;
  public readonly http: PlatformHttp;
  public readonly transport: PlatformTransportPort;
  public readonly account: AccountApi;
  public readonly projects: ProjectsApi;
  public readonly workspaceApi: WorkspaceApi;
  public readonly locksApi: LocksApi;
  public readonly uploadsApi: UploadTaskApi;
  /** Single owner of creation wizard preparation, target checks, uploads, and post-create pull. */
  public readonly creationService: CreationService;
  /** Single owner of generation start, run observation, history, comments, artifacts, and Operate. */
  public readonly generationService: GenerationService;
  private readonly lspApi: LspApi;
  private readonly mcpStore: McpCredentialStore;
  private readonly mcpLockDir: string;
  public readonly workspaceManager: WorkspaceManager;

  private readonly onAuthChangedEmitter = new vscode.EventEmitter<AuthState>();
  public readonly onAuthChanged = this.onAuthChangedEmitter.event;

  private readonly onWorkspaceStateChangedEmitter = new vscode.EventEmitter<WorkspaceState>();
  public readonly onWorkspaceStateChanged = this.onWorkspaceStateChangedEmitter.event;

  private readonly onWorkspaceChangedEmitter = new vscode.EventEmitter<ActiveWorkspace | null>();
  public readonly onWorkspaceChanged = this.onWorkspaceChangedEmitter.event;

  private readonly onWorkspaceUpdateEmitter = new vscode.EventEmitter<{
    workspace: ActiveWorkspace;
    update: WorkspaceUpdate;
  }>();
  public readonly onWorkspaceUpdate = this.onWorkspaceUpdateEmitter.event;

  private currentAuth: AuthState = { kind: 'unknown' };
  private detectedFolder: DetectedProjectFolder | null = null;
  private lastPublishedActive: ActiveWorkspace | null = null;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(context: vscode.ExtensionContext) {
    this.output = vscode.window.createOutputChannel('DATAMIMIC');
    this.disposables.push(
      this.output,
      this.onAuthChangedEmitter,
      this.onWorkspaceStateChangedEmitter,
      this.onWorkspaceChangedEmitter,
      this.onWorkspaceUpdateEmitter,
    );

    const secretKey = sessionSecretKey();
    this.sessions = new SessionService(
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
        this.log('Platform session expired.');
        void this.handleSessionEnded(false);
      },
    );

    this.http = new PlatformHttp(this.sessions, this.clientBindingId);
    this.transport = createFeatureTransport(this.http);
    this.account = new AccountApi(this.http);
    this.projects = new ProjectsApi(this.http);
    this.workspaceApi = new WorkspaceApi(this.http);
    this.locksApi = new LocksApi(this.http);
    this.uploadsApi = new UploadTaskApi(this.http);
    this.creationService = new CreationService({
      workspaceApi: this.workspaceApi,
      uploadsApi: this.uploadsApi,
      currentAuthContext: () => this.sessions.currentContext(),
    });
    this.generationService = new GenerationService({
      http: this.http,
      currentAuthContext: () => this.sessions.currentContext(),
    });
    this.lspApi = new LspApi(this.http);

    this.mcpStore = {
      load: async (key) => context.secrets.get(`datamimic.mcp.${key}`),
      save: async (key, value) => {
        await context.secrets.store(`datamimic.mcp.${key}`, value);
      },
    };
    this.mcpLockDir = path.join(context.globalStorageUri.fsPath, 'mcp-locks');

    this.workspaceManager = new WorkspaceManager({
      workspaceApi: this.workspaceApi,
      locksApi: this.locksApi,
      sessions: this.sessions,
      clientBindingId: this.clientBindingId,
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
      log: (msg) => this.log(msg),
    });

    const unsubState = this.workspaceManager.subscribeState((state) => {
      this.onWorkspaceStateChangedEmitter.fire(state);
      const nextActive = state.kind === 'connected' ? state.active : null;
      if (state.kind === 'failed') {
        void vscode.window.showWarningMessage(state.reason);
      }
      if (nextActive !== this.lastPublishedActive) {
        this.lastPublishedActive = nextActive;
        void vscode.commands.executeCommand('setContext', 'datamimic.projectConnected', nextActive !== null);
        this.onWorkspaceChangedEmitter.fire(nextActive);
      }
    });

    const unsubUpdates = this.workspaceManager.subscribeUpdates(({ active, update }) => {
      this.onWorkspaceUpdateEmitter.fire({ workspace: active, update });
    });

    this.disposables.push(
      { dispose: unsubState },
      { dispose: unsubUpdates },
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        void this.reconcileActiveWorkspace();
      }),
    );
  }

  get authState(): AuthState {
    return this.currentAuth;
  }

  /** Returns the current opaque authenticated session context from SessionService (no credentials exposed). */
  currentAuthContext(): AuthSessionContext | null {
    return this.sessions.currentContext();
  }

  get workspaceState(): WorkspaceState {
    return this.workspaceManager.state;
  }

  get activeWorkspace(): ActiveWorkspace | null {
    return this.workspaceManager.active;
  }

  get detectedProject(): DetectedProjectFolder | null {
    return this.detectedFolder;
  }

  /** The detected project folder as a narrow language server target (identity and read-only path mapping). */
  lspTarget(): LspTarget | null {
    const detected = this.detectedFolder;
    return detected ? { identity: detected.identity, paths: detected.folder } : null;
  }

  /** Composition wiring: creates the single MCP owner bound to this platform session. */
  createMcpService(settings: () => McpSettings): McpService {
    return createMcpService({
      http: this.http,
      productCode: productCode(),
      store: this.mcpStore,
      lockDir: this.mcpLockDir,
      currentAuthContext: () => this.sessions.currentContext(),
      settings,
      log: (msg) => this.log(msg),
      warn: (msg) => {
        this.log(`MCP warning: ${msg}`);
        void vscode.window.showWarningMessage(msg);
      },
    });
  }

  /** The active workspace as a narrow MCP target (project reference, name, and local root). */
  mcpTarget(): McpTarget | null {
    const active = this.workspaceManager.active;
    return active ? { project: active.project, projectName: active.identity.projectName, root: active.paths.root } : null;
  }

  /** Composition wiring: creates the single language server owner bound to this platform session. */
  createLspService(host: LspClientHost, onTurnedOff: (identity: FolderIdentity) => void): LspService {
    return new LspService({
      api: this.lspApi,
      sessions: this.sessions,
      clientBindingId: this.clientBindingId,
      currentAuthContext: () => this.sessions.currentContext(),
      host,
      log: (msg) => this.log(msg),
      onTurnedOff,
    });
  }

  log(message: string): void {
    const timestamp = new Date().toISOString();
    this.output.appendLine(`[${timestamp}] ${message}`);
  }

  /** Loads any saved session from SecretStorage, validates it against /api/v2/me, and activates matching workspace. */
  async initialize(): Promise<void> {
    this.detectWorkspaceFolder();
    const stored = await this.sessions.initialize();
    if (!stored) {
      this.setAuth({ kind: 'signedOut' });
      return;
    }
    try {
      const user = await this.account.me();
      this.log(`Restored session for ${user.email} on ${stored.origin.value}.`);
      this.setAuth({ kind: 'signedIn', origin: stored.origin, user });
      await this.reconcileActiveWorkspace();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.log(`Stored session could not be verified: ${detail}`);
      this.setAuth({ kind: 'signedOut' });
    }
  }

  async signIn(origin: PlatformOrigin, email: string, password: string): Promise<PlatformUser> {
    await this.sessions.login(origin, email, password, async () => {
      await this.closeActiveWorkspace(true);
    });
    const user = await this.account.me();
    this.log(`Signed in as ${user.email} on ${origin.value}.`);
    this.setAuth({ kind: 'signedIn', origin, user });
    await this.reconcileActiveWorkspace();
    return user;
  }

  async signOut(): Promise<boolean> {
    await this.closeActiveWorkspace(true);
    const revoked = await this.sessions.logout();
    this.log(revoked ? 'Signed out cleanly.' : 'Signed out locally; server revocation failed.');
    this.setAuth({ kind: 'signedOut' });
    return revoked;
  }

  /** Downloads a platform project into ~/DATAMIMIC/<host>/<name>-<id> and opens it in a VS Code window. */
  async openProject(project: PlatformProject): Promise<void> {
    const authContext = this.sessions.currentContext();
    if (this.currentAuth.kind !== 'signedIn' || !authContext) {
      throw new Error('Sign in to a DATAMIMIC Platform first.');
    }

    const baseDir = this.projectsBaseDirectory();
    const prepared = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Opening DATAMIMIC project "${project.name}"`,
        cancellable: false,
      },
      async (progress) => {
        progress.report({ message: 'Downloading project files…' });
        return this.workspaceManager.prepareProjectFolder(baseDir, project, authContext);
      },
    );

    if (prepared.alreadyActive) {
      void vscode.window.showInformationMessage(`Project "${project.name}" is already open in this window.`);
      return;
    }

    const openInNewWindow = (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(prepared.targetDir), {
      forceNewWindow: openInNewWindow,
    });
  }

  /** Maps a local URI or file path to its active synced file reference, if it belongs to the active project. */
  syncedFile(uriOrPath: vscode.Uri | string): SyncedFileRef | null {
    const active = this.workspaceManager.active;
    if (!active) {
      return null;
    }
    const localPath = typeof uriOrPath === 'string' ? uriOrPath : uriOrPath.scheme === 'file' ? uriOrPath.fsPath : null;
    if (!localPath) {
      return null;
    }
    return active.paths.syncedFile(localPath);
  }

  projectsBaseDirectory(): string {
    const configured = vscode.workspace.getConfiguration('datamimic').get<string>('projectsDirectory', '').trim();
    if (configured) {
      return configured.startsWith('~') ? path.join(os.homedir(), configured.slice(1)) : path.resolve(configured);
    }
    return path.join(os.homedir(), 'DATAMIMIC');
  }

  private openFolderRoots(): string[] {
    return (vscode.workspace.workspaceFolders ?? [])
      .filter((wf) => wf.uri.scheme === 'file')
      .map((wf) => wf.uri.fsPath);
  }

  private detectWorkspaceFolder(): string[] {
    const roots = this.openFolderRoots();
    this.detectedFolder = this.workspaceManager.detectProjectFolder(roots);
    return roots;
  }

  async reconcileActiveWorkspace(): Promise<void> {
    const roots = this.detectWorkspaceFolder();
    const authContext = this.currentAuth.kind === 'signedIn' ? this.sessions.currentContext() : null;
    await this.workspaceManager.reconcile(roots, authContext);
  }

  private async handleSessionEnded(releaseLocks: boolean): Promise<void> {
    await this.closeActiveWorkspace(releaseLocks);
    this.setAuth({ kind: 'signedOut' });
    const choice = await vscode.window.showWarningMessage(
      'Your DATAMIMIC session has ended. Sign in again to resume syncing and locks.',
      'Sign In',
    );
    if (choice === 'Sign In') {
      await vscode.commands.executeCommand('datamimic.signIn');
    }
  }

  private async closeActiveWorkspace(releaseLocks: boolean): Promise<void> {
    await this.workspaceManager.close(releaseLocks);
    await vscode.commands.executeCommand('setContext', 'datamimic.projectConnected', false);
  }

  private setAuth(next: AuthState): void {
    this.currentAuth = next;
    if (next.kind !== 'signedIn') {
      // Stop local observation of runs that belong to the ended session.
      this.generationService.invalidateSession();
    }
    void vscode.commands.executeCommand('setContext', 'datamimic.signedIn', next.kind === 'signedIn');
    this.onAuthChangedEmitter.fire(next);
  }

  async shutdown(): Promise<void> {
    this.generationService.dispose();
    await this.closeActiveWorkspace(this.currentAuth.kind === 'signedIn');
  }

  dispose(): void {
    void this.shutdown();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
