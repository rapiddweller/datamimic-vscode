// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as path from 'node:path';
import {
  type AuthSessionContext,
  type PlatformProject,
  type PlatformTransport,
  type ProjectRef,
  createProjectRef,
  isAuthContextValid,
} from '../platform/index.js';
import { LocksApi } from './locksApi.js';
import { type FolderIdentity, ProjectFolder, type SyncClaim } from './projectFolder.js';
import type { LocalEditor } from './projectSync.js';
import { WorkspaceApi } from './workspaceApi.js';
import type { WorkspacePathMapper, WorkspacePort } from './workspacePort.js';
import { WorkspaceSession, type WorkspaceUpdate, createWorkspacePathMapper } from './workspaceSession.js';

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

/** Read-only detected local DATAMIMIC folder identity and path mapper (never exposes ProjectFolder internals). */
export interface DetectedProjectFolder {
  readonly identity: FolderIdentity;
  readonly paths: WorkspacePathMapper;
}

export interface PreparedProjectFolder {
  readonly targetDir: string;
  readonly alreadyActive: boolean;
}

export interface CreateWorkspaceManagerOptions {
  readonly transport: PlatformTransport;
  readonly editor: LocalEditor;
  readonly log?: (message: string) => void;
  readonly shutdownTimeoutMs?: number;
  /** Optional hook invoked after claiming and validating a folder, before activating it (used for testing). */
  readonly beforeActivate?: (context: { readonly project: ProjectRef; readonly root: string }) => Promise<void>;
}

interface ActiveEntry {
  readonly active: ConnectedWorkspace;
  readonly session: WorkspaceSession;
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

export function createWorkspaceManager(options: CreateWorkspaceManagerOptions): WorkspaceManager {
  return new WorkspaceManager(options);
}

/**
 * Single lifecycle owner for workspace detection, folder claiming, initial download/sync,
 * activation, project switching, and idempotent shutdown.
 */
export class WorkspaceManager {
  #currentState: WorkspaceState = Object.freeze({ kind: 'disconnected' });
  #currentEntry: ActiveEntry | null = null;
  #transitionSeq = 0;
  #queue: Promise<void> = Promise.resolve();
  readonly #stateListeners = new Set<WorkspaceStateListener>();
  readonly #updateListeners = new Set<WorkspaceManagerUpdateListener>();
  readonly #options: CreateWorkspaceManagerOptions;
  readonly #workspaceApi: WorkspaceApi;
  readonly #locksApi: LocksApi;
  readonly #log: (message: string) => void;
  readonly #shutdownTimeoutMs: number;

  constructor(options: CreateWorkspaceManagerOptions) {
    this.#options = options;
    this.#workspaceApi = new WorkspaceApi(options.transport.http);
    this.#locksApi = new LocksApi(options.transport.http);
    const rawLog = options.log;
    this.#log = (message: string) => {
      try {
        rawLog?.(message);
      } catch {
        // Isolate external logger failures so they never break lifecycle transitions.
      }
    };
    this.#shutdownTimeoutMs = options.shutdownTimeoutMs ?? 10_000;
  }

  get state(): WorkspaceState {
    return this.#currentState;
  }

  get active(): ConnectedWorkspace | null {
    return this.#currentState.kind === 'connected' ? this.#currentState.active : null;
  }

  subscribeState(listener: WorkspaceStateListener): () => void {
    this.#stateListeners.add(listener);
    return () => {
      this.#stateListeners.delete(listener);
    };
  }

  subscribeUpdates(listener: WorkspaceManagerUpdateListener): () => void {
    this.#updateListeners.add(listener);
    return () => {
      this.#updateListeners.delete(listener);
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
        const projectRef = createProjectRef(stored.identity.origin, stored.identity.projectId);
        return Object.freeze({
          identity: Object.freeze({ ...stored.identity }),
          paths: createWorkspacePathMapper(folder, projectRef),
        });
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
      return Object.freeze({ targetDir, alreadyActive: true });
    }

    const folder = new ProjectFolder(targetDir);
    const identity: FolderIdentity = Object.freeze({
      origin: auth.origin,
      projectId: project.id,
      projectName: project.name,
    });
    const projectRef = createProjectRef(auth.origin, project.id);

    const releaseClaim = wrapClaimOnce(folder.claimForSync());
    try {
      folder.initializeIdentity(identity);
      folder.validateSyncMetadata();

      if (!this.#isAuthCurrent(auth)) {
        throw new Error('Platform session ended while preparing the project folder.');
      }

      const tempWorkspace = new WorkspaceSession({
        projectId: project.id,
        folder,
        workspace: this.#workspaceApi,
        locksApi: this.#locksApi,
        transport: this.#options.transport,
        editor: {
          hasUnsavedEdits: () => false,
          filesChanged: () => {},
        },
        log: (msg) => this.#log(msg),
        projectRef,
      });

      try {
        await tempWorkspace.syncNow();
      } finally {
        await tempWorkspace.beginShutdown(this.#isAuthCurrent(auth));
      }

      if (!this.#isAuthCurrent(auth)) {
        throw new Error('Platform session ended while preparing the project folder.');
      }

      return Object.freeze({ targetDir, alreadyActive: false });
    } finally {
      releaseClaim();
    }
  }

  /**
   * Reconciles the open local folder roots and authenticated session against the single active workspace.
   * Transitions are serialized and fenced so a stale open cannot publish active state.
   */
  reconcile(folderRoots: readonly string[], auth: AuthSessionContext | null): Promise<void> {
    const seq = ++this.#transitionSeq;
    const rootsCopy = [...folderRoots];
    return this.#enqueue(async () => {
      if (seq !== this.#transitionSeq) {
        return;
      }

      // Inspect folders in order; report corrupt identity without overwriting it.
      let detected: { folder: ProjectFolder; identity: FolderIdentity } | null = null;
      let invalidFolder: { root: string; reason: string } | null = null;
      for (const root of rootsCopy) {
        const folder = new ProjectFolder(root);
        const stored = folder.readStoredIdentity();
        if (stored.kind === 'valid') {
          detected = { folder, identity: Object.freeze({ ...stored.identity }) };
          break;
        }
        if (stored.kind === 'invalid' && !invalidFolder) {
          invalidFolder = { root: folder.root, reason: stored.reason };
        }
      }

      if (!detected) {
        await this.#closeCurrent(auth !== null);
        if (seq !== this.#transitionSeq) {
          return;
        }
        if (invalidFolder) {
          const reason = `Invalid DATAMIMIC folder identity in ${invalidFolder.root}: ${invalidFolder.reason}`;
          this.#log(reason);
          this.#setState(Object.freeze({ kind: 'failed', root: invalidFolder.root, reason }));
        } else {
          this.#setState(Object.freeze({ kind: 'disconnected' }));
        }
        return;
      }

      if (!auth || !this.#isAuthCurrent(auth) || !detected.identity.origin.equals(auth.origin)) {
        const hadAuth = auth !== null && this.#isAuthCurrent(auth);
        await this.#closeCurrent(hadAuth);
        if (seq !== this.#transitionSeq) {
          return;
        }
        if (auth && !detected.identity.origin.equals(auth.origin)) {
          this.#log(
            `Workspace folder belongs to ${detected.identity.origin.value}, but signed in to ${auth.origin.value}.`,
          );
        }
        this.#setState(Object.freeze({ kind: 'disconnected' }));
        return;
      }

      const existing = this.#currentEntry?.active;
      if (
        existing &&
        existing.paths.root === detected.folder.root &&
        existing.identity.projectId === detected.identity.projectId &&
        existing.identity.origin.equals(detected.identity.origin) &&
        existing.auth.epoch === auth.epoch
      ) {
        return;
      }

      await this.#closeCurrent(true);
      if (seq !== this.#transitionSeq || !this.#isAuthCurrent(auth)) {
        return;
      }

      const projectRef = createProjectRef(detected.identity.origin, detected.identity.projectId);
      this.#setState(
        Object.freeze({
          kind: 'connecting',
          project: projectRef,
          auth,
          root: detected.folder.root,
        }),
      );

      let releaseClaim: (() => void) | null = null;
      try {
        detected.folder.validateSyncMetadata();
        releaseClaim = wrapClaimOnce(detected.folder.claimForSync());
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.#log(`Could not open workspace ${detected.folder.root}: ${reason}`);
        if (seq === this.#transitionSeq) {
          this.#setState(
            Object.freeze({
              kind: 'failed',
              project: projectRef,
              root: detected.folder.root,
              reason,
            }),
          );
        }
        return;
      }

      try {
        if (this.#options.beforeActivate) {
          await this.#options.beforeActivate({ project: projectRef, root: detected.folder.root });
        }

        if (seq !== this.#transitionSeq || !this.#isAuthCurrent(auth)) {
          releaseClaim();
          return;
        }

        const accessInfo = await this.#workspaceApi.access(detected.identity.projectId);
        if (seq !== this.#transitionSeq || !this.#isAuthCurrent(auth)) {
          releaseClaim();
          return;
        }

        const workspacePort = new WorkspaceSession({
          projectId: detected.identity.projectId,
          folder: detected.folder,
          workspace: this.#workspaceApi,
          locksApi: this.#locksApi,
          transport: this.#options.transport,
          editor: this.#options.editor,
          log: (msg) => this.#log(msg),
          projectRef,
          canEditProject: accessInfo.canEdit,
          projectRole: accessInfo.role,
        });

        const connected: ConnectedWorkspace = Object.freeze({
          identity: detected.identity,
          project: projectRef,
          auth,
          paths: workspacePort.paths,
          workspace: workspacePort,
        });

        const entry: ActiveEntry = {
          active: connected,
          session: workspacePort,
          releaseClaim,
          unsubscribeUpdates: () => {},
          shutdownPromise: null,
        };

        entry.unsubscribeUpdates = workspacePort.subscribe((update) => {
          if (this.#currentEntry !== entry) {
            return;
          }
          for (const listener of Array.from(this.#updateListeners)) {
            if (!this.#updateListeners.has(listener)) {
              continue;
            }
            try {
              listener({ active: connected, update });
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error);
              this.#log(`Workspace update listener failed: ${detail}`);
            }
          }
        });

        this.#currentEntry = entry;
        this.#setState(Object.freeze({ kind: 'connected', active: connected }));
        this.#log(`Connected workspace "${detected.identity.projectName}" (${detected.identity.projectId}).`);
        workspacePort.start();
      } catch (error) {
        releaseClaim();
        const reason = error instanceof Error ? error.message : String(error);
        this.#log(`Failed to activate workspace ${detected.folder.root}: ${reason}`);
        if (seq === this.#transitionSeq) {
          this.#setState(
            Object.freeze({
              kind: 'failed',
              project: projectRef,
              root: detected.folder.root,
              reason,
            }),
          );
        }
      }
    });
  }

  /** Idempotently closes any active workspace and releases its sync claim exactly once. */
  close(releaseLocks: boolean): Promise<void> {
    const seq = ++this.#transitionSeq;
    return this.#enqueue(async () => {
      await this.#closeCurrent(releaseLocks);
      if (seq === this.#transitionSeq && this.#currentState.kind !== 'disconnected') {
        this.#setState(Object.freeze({ kind: 'disconnected' }));
      }
    });
  }

  async #closeCurrent(releaseLocks: boolean): Promise<void> {
    const entry = this.#currentEntry;
    if (!entry) {
      return;
    }
    this.#currentEntry = null;
    entry.unsubscribeUpdates();
    this.#setState(
      Object.freeze({
        kind: 'disconnecting',
        project: entry.active.project,
        root: entry.active.paths.root,
      }),
    );

    if (!entry.shutdownPromise) {
      entry.shutdownPromise = (async () => {
        try {
          await Promise.race([
            entry.session.beginShutdown(releaseLocks),
            new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, this.#shutdownTimeoutMs);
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

  #isAuthCurrent(auth: AuthSessionContext): boolean {
    return isAuthContextValid(auth, this.#options.transport.currentContext());
  }

  #enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(task, task);
    this.#queue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  #setState(next: WorkspaceState): void {
    this.#currentState = next;
    for (const listener of Array.from(this.#stateListeners)) {
      if (!this.#stateListeners.has(listener)) {
        continue;
      }
      try {
        listener(next);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        this.#log(`Workspace state listener failed: ${detail}`);
      }
    }
  }
}
