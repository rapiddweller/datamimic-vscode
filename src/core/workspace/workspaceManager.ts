// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as path from 'node:path';
import { type AuthSessionContext, type ProjectRef, createProjectRef } from '../platform/index.js';
import type { PlatformProject } from '../projectsApi.js';
import type { SessionService } from '../sessionService.js';
import type { LocksApi } from './locksApi.js';
import { type FolderIdentity, ProjectFolder, type SyncClaim } from './projectFolder.js';
import type { LocalEditor } from './projectSync.js';
import type { WorkspaceApi } from './workspaceApi.js';
import type { WorkspacePathMapper, WorkspacePort } from './workspacePort.js';
import { WorkspaceSession, type WorkspaceUpdate } from './workspaceSession.js';

/** Readonly snapshot of an active, connected DATAMIMIC workspace. */
export interface ConnectedWorkspace {
  readonly identity: FolderIdentity;
  readonly project: ProjectRef;
  readonly auth: AuthSessionContext;
  readonly paths: WorkspacePathMapper;
  readonly workspace: WorkspacePort;
}

/** Lifecycle state machine of the single active Workspace owner. */
export type WorkspaceState =
  | { readonly kind: 'disconnected' }
  | {
      readonly kind: 'connecting';
      readonly project: ProjectRef;
      readonly auth: AuthSessionContext;
      readonly root: string;
    }
  | { readonly kind: 'connected'; readonly active: ConnectedWorkspace }
  | { readonly kind: 'disconnecting'; readonly project: ProjectRef; readonly root: string }
  | {
      readonly kind: 'failed';
      readonly project?: ProjectRef;
      readonly root?: string;
      readonly reason: string;
    };

export type WorkspaceStateListener = (state: WorkspaceState) => void;
export type WorkspaceManagerUpdateListener = (event: {
  readonly active: ConnectedWorkspace;
  readonly update: WorkspaceUpdate;
}) => void;

export interface DetectedProjectFolder {
  readonly folder: ProjectFolder;
  readonly identity: FolderIdentity;
}

export interface PreparedProjectFolder {
  readonly targetDir: string;
  readonly alreadyActive: boolean;
}

export interface WorkspaceManagerOptions {
  readonly workspaceApi: WorkspaceApi;
  readonly locksApi: LocksApi;
  readonly sessions: SessionService;
  readonly clientBindingId: string;
  readonly editor: LocalEditor;
  readonly log?: (message: string) => void;
  readonly shutdownTimeoutMs?: number;
  /** Optional hook invoked after claiming and validating a folder, before activating it (used for testing). */
  readonly beforeActivate?: (context: { readonly project: ProjectRef; readonly root: string }) => Promise<void>;
}

interface ActiveEntry {
  readonly active: ConnectedWorkspace;
  readonly releaseClaim: () => void;
  unsubscribeUpdates: () => void;
  shutdownPromise: Promise<void> | null;
}

function wrapClaimOnce(claim: SyncClaim): () => void {
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    claim.close();
  };
}

/**
 * Single lifecycle owner for workspace detection, folder claiming, initial download/sync,
 * activation, project switching, and idempotent shutdown.
 */
export class WorkspaceManager {
  private currentState: WorkspaceState = { kind: 'disconnected' };
  private currentEntry: ActiveEntry | null = null;
  private transitionSeq = 0;
  private queue: Promise<void> = Promise.resolve();
  private readonly stateListeners = new Set<WorkspaceStateListener>();
  private readonly updateListeners = new Set<WorkspaceManagerUpdateListener>();
  private readonly log: (message: string) => void;
  private readonly shutdownTimeoutMs: number;

  constructor(private readonly options: WorkspaceManagerOptions) {
    this.log = options.log ?? (() => {});
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 10_000;
  }

  get state(): WorkspaceState {
    return this.currentState;
  }

  get active(): ConnectedWorkspace | null {
    return this.currentState.kind === 'connected' ? this.currentState.active : null;
  }

  subscribeState(listener: WorkspaceStateListener): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  subscribeUpdates(listener: WorkspaceManagerUpdateListener): () => void {
    this.updateListeners.add(listener);
    return () => {
      this.updateListeners.delete(listener);
    };
  }

  /**
   * Preserves the documented first-project-folder rule: returns the first local folder
   * with a valid persisted DATAMIMIC identity.
   */
  detectProjectFolder(folderRoots: readonly string[]): DetectedProjectFolder | null {
    for (const root of folderRoots) {
      const folder = new ProjectFolder(root);
      const stored = folder.readStoredIdentity();
      if (stored.kind === 'valid') {
        return { folder, identity: stored.identity };
      }
    }
    return null;
  }

  /**
   * Downloads a platform project into its target folder under [baseDir] using a fenced sync claim
   * and temporary session. If that folder is already active for this project, refreshes and syncs it in place.
   */
  async prepareProjectFolder(
    baseDir: string,
    project: PlatformProject,
    auth: AuthSessionContext,
  ): Promise<PreparedProjectFolder> {
    const targetDir = ProjectFolder.locationFor(baseDir, auth.origin, project);
    const resolvedTarget = path.resolve(targetDir);

    const active = this.active;
    if (
      active &&
      active.paths.root === resolvedTarget &&
      active.project.projectId === project.id &&
      active.project.origin.equals(auth.origin) &&
      active.auth.epoch === auth.epoch
    ) {
      await active.workspace.refreshAndSync();
      return { targetDir, alreadyActive: true };
    }

    const folder = new ProjectFolder(targetDir);
    const identity: FolderIdentity = {
      origin: auth.origin,
      projectId: project.id,
      projectName: project.name,
    };
    const projectRef = createProjectRef(auth.origin, project.id);

    const releaseClaim = wrapClaimOnce(folder.claimForSync());
    try {
      folder.initializeIdentity(identity);
      folder.validateSyncMetadata();

      if (!this.isAuthCurrent(auth)) {
        throw new Error('Platform session ended while preparing the project folder.');
      }

      const tempWorkspace: WorkspacePort = new WorkspaceSession(
        project.id,
        folder,
        this.options.workspaceApi,
        this.options.locksApi,
        this.options.sessions,
        this.options.clientBindingId,
        {
          hasUnsavedEdits: () => false,
          filesChanged: () => {},
        },
        (msg) => this.log(msg),
        projectRef,
      );

      try {
        await tempWorkspace.syncNow();
      } finally {
        await tempWorkspace.beginShutdown(this.isAuthCurrent(auth));
      }

      if (!this.isAuthCurrent(auth)) {
        throw new Error('Platform session ended while preparing the project folder.');
      }

      return { targetDir, alreadyActive: false };
    } finally {
      releaseClaim();
    }
  }

  /**
   * Reconciles the open local folder roots and authenticated session against the single active workspace.
   * Transitions are serialized and fenced so a stale open cannot publish active state.
   */
  reconcile(folderRoots: readonly string[], auth: AuthSessionContext | null): Promise<void> {
    const seq = ++this.transitionSeq;
    const rootsCopy = [...folderRoots];
    return this.enqueue(async () => {
      if (seq !== this.transitionSeq) {
        return;
      }

      // Inspect folders in order; report corrupt identity without overwriting it.
      let detected: DetectedProjectFolder | null = null;
      let invalidFolder: { root: string; reason: string } | null = null;
      for (const root of rootsCopy) {
        const folder = new ProjectFolder(root);
        const stored = folder.readStoredIdentity();
        if (stored.kind === 'valid') {
          detected = { folder, identity: stored.identity };
          break;
        }
        if (stored.kind === 'invalid' && !invalidFolder) {
          invalidFolder = { root: folder.root, reason: stored.reason };
        }
      }

      if (!detected) {
        await this.closeCurrent(auth !== null);
        if (seq !== this.transitionSeq) {
          return;
        }
        if (invalidFolder) {
          const reason = `Invalid DATAMIMIC folder identity in ${invalidFolder.root}: ${invalidFolder.reason}`;
          this.log(reason);
          this.setState({ kind: 'failed', root: invalidFolder.root, reason });
        } else {
          this.setState({ kind: 'disconnected' });
        }
        return;
      }

      if (!auth || !this.isAuthCurrent(auth) || !detected.identity.origin.equals(auth.origin)) {
        const hadAuth = auth !== null && this.isAuthCurrent(auth);
        await this.closeCurrent(hadAuth);
        if (seq !== this.transitionSeq) {
          return;
        }
        if (auth && !detected.identity.origin.equals(auth.origin)) {
          this.log(
            `Workspace folder belongs to ${detected.identity.origin.value}, but signed in to ${auth.origin.value}.`,
          );
        }
        this.setState({ kind: 'disconnected' });
        return;
      }

      const existing = this.currentEntry?.active;
      if (
        existing &&
        existing.paths.root === detected.folder.root &&
        existing.identity.projectId === detected.identity.projectId &&
        existing.identity.origin.equals(detected.identity.origin) &&
        existing.auth.epoch === auth.epoch
      ) {
        return;
      }

      await this.closeCurrent(true);
      if (seq !== this.transitionSeq || !this.isAuthCurrent(auth)) {
        return;
      }

      const projectRef = createProjectRef(detected.identity.origin, detected.identity.projectId);
      this.setState({
        kind: 'connecting',
        project: projectRef,
        auth,
        root: detected.folder.root,
      });

      let releaseClaim: (() => void) | null = null;
      try {
        detected.folder.validateSyncMetadata();
        releaseClaim = wrapClaimOnce(detected.folder.claimForSync());
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.log(`Could not open workspace ${detected.folder.root}: ${reason}`);
        if (seq === this.transitionSeq) {
          this.setState({
            kind: 'failed',
            project: projectRef,
            root: detected.folder.root,
            reason,
          });
        }
        return;
      }

      try {
        if (this.options.beforeActivate) {
          await this.options.beforeActivate({ project: projectRef, root: detected.folder.root });
        }

        if (seq !== this.transitionSeq || !this.isAuthCurrent(auth)) {
          releaseClaim();
          return;
        }

        const accessInfo = await this.options.workspaceApi.access(detected.identity.projectId);
        if (seq !== this.transitionSeq || !this.isAuthCurrent(auth)) {
          releaseClaim();
          return;
        }

        const workspacePort: WorkspacePort = new WorkspaceSession(
          detected.identity.projectId,
          detected.folder,
          this.options.workspaceApi,
          this.options.locksApi,
          this.options.sessions,
          this.options.clientBindingId,
          this.options.editor,
          (msg) => this.log(msg),
          projectRef,
          accessInfo.canEdit,
          accessInfo.role,
        );

        const connected: ConnectedWorkspace = {
          identity: detected.identity,
          project: projectRef,
          auth,
          paths: workspacePort.paths,
          workspace: workspacePort,
        };

        const entry: ActiveEntry = {
          active: connected,
          releaseClaim,
          unsubscribeUpdates: () => {},
          shutdownPromise: null,
        };

        entry.unsubscribeUpdates = workspacePort.subscribe((update) => {
          if (this.currentEntry !== entry) {
            return;
          }
          for (const listener of this.updateListeners) {
            listener({ active: connected, update });
          }
        });

        this.currentEntry = entry;
        this.setState({ kind: 'connected', active: connected });
        this.log(`Connected workspace "${detected.identity.projectName}" (${detected.identity.projectId}).`);
        workspacePort.start();
      } catch (error) {
        releaseClaim();
        const reason = error instanceof Error ? error.message : String(error);
        this.log(`Failed to activate workspace ${detected.folder.root}: ${reason}`);
        if (seq === this.transitionSeq) {
          this.setState({
            kind: 'failed',
            project: projectRef,
            root: detected.folder.root,
            reason,
          });
        }
      }
    });
  }

  /** Idempotently closes any active workspace and releases its sync claim exactly once. */
  close(releaseLocks: boolean): Promise<void> {
    const seq = ++this.transitionSeq;
    return this.enqueue(async () => {
      await this.closeCurrent(releaseLocks);
      if (seq === this.transitionSeq && this.currentState.kind !== 'disconnected') {
        this.setState({ kind: 'disconnected' });
      }
    });
  }

  private async closeCurrent(releaseLocks: boolean): Promise<void> {
    const entry = this.currentEntry;
    if (!entry) {
      return;
    }
    this.currentEntry = null;
    entry.unsubscribeUpdates();
    this.setState({
      kind: 'disconnecting',
      project: entry.active.project,
      root: entry.active.paths.root,
    });

    if (!entry.shutdownPromise) {
      entry.shutdownPromise = (async () => {
        try {
          await Promise.race([
            entry.active.workspace.beginShutdown(releaseLocks),
            new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, this.shutdownTimeoutMs);
              timer.unref?.();
            }),
          ]);
        } finally {
          entry.releaseClaim();
        }
      })();
    }
    await entry.shutdownPromise;
  }

  private isAuthCurrent(auth: AuthSessionContext): boolean {
    const current = this.options.sessions.currentContext();
    return current !== null && current.epoch === auth.epoch && current.origin.equals(auth.origin);
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private setState(next: WorkspaceState): void {
    this.currentState = next;
    for (const listener of this.stateListeners) {
      listener(next);
    }
  }
}
