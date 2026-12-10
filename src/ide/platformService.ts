// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { GenerationApi } from '../core/generation/generationApi.js';
import { LspApi } from '../core/lsp/hostedLsp.js';
import {
  McpAccess,
  McpCredentialLock,
  type McpCredentialStore,
  ProjectTokensApi,
} from '../core/mcp/mcpAccess.js';
import {
  type AuthSessionContext,
  type PlatformTransportPort,
  createFeatureTransport,
} from '../core/platform/index.js';
import { PlatformHttp, type PlatformOrigin } from '../core/platformHttp.js';
import { type PlatformProject, ProjectsApi } from '../core/projectsApi.js';
import { AccountApi, type PlatformUser, SessionService } from '../core/sessionService.js';
import { LocksApi } from '../core/workspace/locksApi.js';
import {
  type FolderIdentity,
  ProjectFolder,
  type SyncClaim,
} from '../core/workspace/projectFolder.js';
import type { LocalEditor } from '../core/workspace/projectSync.js';
import { UploadTaskApi } from '../core/workspace/uploadTaskApi.js';
import { WorkspaceApi } from '../core/workspace/workspaceApi.js';
import { WorkspaceSession, type WorkspaceUpdate } from '../core/workspace/workspaceSession.js';

export type AuthState =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'signedOut' }
  | { readonly kind: 'signedIn'; readonly origin: PlatformOrigin; readonly user: PlatformUser };

export interface SyncedFileRef {
  readonly session: WorkspaceSession;
  readonly path: string;
  readonly localPath: string;
}

export interface ActiveWorkspace {
  readonly identity: FolderIdentity;
  readonly folder: ProjectFolder;
  readonly session: WorkspaceSession;
  readonly claim: SyncClaim;
}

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
  public readonly generation: GenerationApi;
  public readonly lsp: LspApi;
  public readonly projectTokens: ProjectTokensApi;
  public readonly mcpAccess: McpAccess;

  private readonly onAuthChangedEmitter = new vscode.EventEmitter<AuthState>();
  public readonly onAuthChanged = this.onAuthChangedEmitter.event;

  private readonly onWorkspaceChangedEmitter = new vscode.EventEmitter<ActiveWorkspace | null>();
  public readonly onWorkspaceChanged = this.onWorkspaceChangedEmitter.event;

  private readonly onWorkspaceUpdateEmitter = new vscode.EventEmitter<{
    workspace: ActiveWorkspace;
    update: WorkspaceUpdate;
  }>();
  public readonly onWorkspaceUpdate = this.onWorkspaceUpdateEmitter.event;

  private currentAuth: AuthState = { kind: 'unknown' };
  private active: ActiveWorkspace | null = null;
  private detectedFolder: { folder: ProjectFolder; identity: FolderIdentity } | null = null;
  private unsubWorkspaceUpdates: (() => void) | null = null;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(context: vscode.ExtensionContext) {
    this.output = vscode.window.createOutputChannel('DATAMIMIC');
    this.disposables.push(
      this.output,
      this.onAuthChangedEmitter,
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
    this.generation = new GenerationApi(this.http);
    this.lsp = new LspApi(this.http);
    this.projectTokens = new ProjectTokensApi(this.http);

    const mcpStore: McpCredentialStore = {
      load: async (key) => context.secrets.get(`datamimic.mcp.${key}`),
      save: async (key, value) => {
        await context.secrets.store(`datamimic.mcp.${key}`, value);
      },
    };
    const lockDir = path.join(context.globalStorageUri.fsPath, 'mcp-locks');
    this.mcpAccess = new McpAccess(
      this.projectTokens,
      productCode(),
      mcpStore,
      new McpCredentialLock(lockDir),
      (msg) => {
        this.log(`MCP warning: ${msg}`);
        void vscode.window.showWarningMessage(msg);
      },
    );

    this.disposables.push(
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

  get activeWorkspace(): ActiveWorkspace | null {
    return this.active;
  }

  get detectedProject(): { folder: ProjectFolder; identity: FolderIdentity } | null {
    return this.detectedFolder;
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
    const auth = this.currentAuth;
    if (auth.kind !== 'signedIn') {
      throw new Error('Sign in to a DATAMIMIC Platform first.');
    }

    const baseDir = this.projectsBaseDirectory();
    const targetDir = ProjectFolder.locationFor(baseDir, auth.origin, project);

    // If this window already has that folder open, just ensure it is synced.
    if (this.active && this.active.folder.root === path.resolve(targetDir)) {
      await this.active.session.refreshTree();
      await this.active.session.sync.syncNow();
      void vscode.window.showInformationMessage(`Project "${project.name}" is already open in this window.`);
      return;
    }

    const folder = new ProjectFolder(targetDir);
    const identity: FolderIdentity = {
      origin: auth.origin,
      projectId: project.id,
      projectName: project.name,
    };

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Opening DATAMIMIC project "${project.name}"`,
        cancellable: false,
      },
      async (progress) => {
        progress.report({ message: 'Downloading project files…' });
        const claim = folder.claimForSync();
        try {
          folder.initializeIdentity(identity);
          const tempSession = new WorkspaceSession(
            project.id,
            folder,
            this.workspaceApi,
            this.locksApi,
            this.sessions,
            this.clientBindingId,
            {
              hasUnsavedEdits: () => false,
              filesChanged: () => {},
            },
            (msg) => this.log(msg),
          );
          try {
            await tempSession.sync.syncNow();
          } finally {
            await tempSession.beginShutdown(true);
          }
        } finally {
          claim.close();
        }
      },
    );

    const openInNewWindow = (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(targetDir), {
      forceNewWindow: openInNewWindow,
    });
  }

  /** Maps a local URI or file path to its active synced file reference, if it belongs to the active project. */
  syncedFile(uriOrPath: vscode.Uri | string): SyncedFileRef | null {
    if (!this.active) {
      return null;
    }
    const localPath = typeof uriOrPath === 'string' ? uriOrPath : uriOrPath.scheme === 'file' ? uriOrPath.fsPath : null;
    if (!localPath) {
      return null;
    }
    const projectPath = this.active.folder.pathOf(localPath);
    if (!projectPath) {
      return null;
    }
    return {
      session: this.active.session,
      path: projectPath,
      localPath: path.resolve(localPath),
    };
  }

  projectsBaseDirectory(): string {
    const configured = vscode.workspace.getConfiguration('datamimic').get<string>('projectsDirectory', '').trim();
    if (configured) {
      return configured.startsWith('~') ? path.join(os.homedir(), configured.slice(1)) : path.resolve(configured);
    }
    return path.join(os.homedir(), 'DATAMIMIC');
  }

  private detectWorkspaceFolder(): void {
    this.detectedFolder = null;
    for (const wf of vscode.workspace.workspaceFolders ?? []) {
      if (wf.uri.scheme !== 'file') {
        continue;
      }
      const folder = new ProjectFolder(wf.uri.fsPath);
      const identity = folder.identity();
      if (identity) {
        this.detectedFolder = { folder, identity };
        return;
      }
    }
  }

  async reconcileActiveWorkspace(): Promise<void> {
    this.detectWorkspaceFolder();
    const detected = this.detectedFolder;
    const auth = this.currentAuth;

    if (!detected || auth.kind !== 'signedIn' || !detected.identity.origin.equals(auth.origin)) {
      await this.closeActiveWorkspace(auth.kind === 'signedIn');
      if (detected && auth.kind === 'signedIn' && !detected.identity.origin.equals(auth.origin)) {
        this.log(
          `Workspace folder belongs to ${detected.identity.origin.value}, but signed in to ${auth.origin.value}.`,
        );
      }
      return;
    }

    if (
      this.active &&
      this.active.folder.root === detected.folder.root &&
      this.active.identity.projectId === detected.identity.projectId &&
      this.active.identity.origin.equals(detected.identity.origin)
    ) {
      return;
    }

    await this.closeActiveWorkspace(true);

    let claim: SyncClaim;
    try {
      claim = detected.folder.claimForSync();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.log(`Could not claim folder for sync: ${detail}`);
      void vscode.window.showWarningMessage(detail);
      return;
    }

    const editor: LocalEditor = {
      hasUnsavedEdits: (localFile) => {
        const resolved = path.resolve(localFile);
        return vscode.workspace.textDocuments.some(
          (doc) => doc.uri.scheme === 'file' && path.resolve(doc.uri.fsPath) === resolved && doc.isDirty,
        );
      },
      filesChanged: () => {
        // VS Code automatically reloads clean buffers when files change atomically on disk.
      },
    };

    const session = new WorkspaceSession(
      detected.identity.projectId,
      detected.folder,
      this.workspaceApi,
      this.locksApi,
      this.sessions,
      this.clientBindingId,
      editor,
      (msg) => this.log(msg),
    );

    const workspace: ActiveWorkspace = {
      identity: detected.identity,
      folder: detected.folder,
      session,
      claim,
    };
    this.active = workspace;
    this.unsubWorkspaceUpdates = session.onUpdate((update) => {
      this.onWorkspaceUpdateEmitter.fire({ workspace, update });
    });

    await vscode.commands.executeCommand('setContext', 'datamimic.projectConnected', true);
    this.log(`Connected workspace "${detected.identity.projectName}" (${detected.identity.projectId}).`);
    session.start();
    this.onWorkspaceChangedEmitter.fire(workspace);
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
    const current = this.active;
    if (!current) {
      await vscode.commands.executeCommand('setContext', 'datamimic.projectConnected', false);
      return;
    }
    this.active = null;
    this.unsubWorkspaceUpdates?.();
    this.unsubWorkspaceUpdates = null;
    await vscode.commands.executeCommand('setContext', 'datamimic.projectConnected', false);
    this.onWorkspaceChangedEmitter.fire(null);
    try {
      await Promise.race([
        current.session.beginShutdown(releaseLocks),
        new Promise<void>((resolve) => setTimeout(resolve, 10_000)),
      ]);
    } finally {
      current.claim.close();
    }
  }

  private setAuth(next: AuthState): void {
    this.currentAuth = next;
    void vscode.commands.executeCommand('setContext', 'datamimic.signedIn', next.kind === 'signedIn');
    this.onAuthChangedEmitter.fire(next);
  }

  async shutdown(): Promise<void> {
    await this.closeActiveWorkspace(this.currentAuth.kind === 'signedIn');
  }

  dispose(): void {
    void this.shutdown();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
