// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as path from 'node:path';
import { type PlatformTransport, type ProjectRef, createProjectRef } from '../platform/index.js';
import { FileSaver } from './fileSaver.js';
import { LatestResult } from './latestResult.js';
import { LockService } from './lockService.js';
import type { LocksApi } from './locksApi.js';
import { FileBases, type ProjectFolder } from './projectFolder.js';
import { type LocalEditor, ProjectSync } from './projectSync.js';
import { type WorkspaceApi, type WorkspaceTree, isTreeEntryReadOnly } from './workspaceApi.js';
import {
  StreamState,
  type WorkspaceEvent,
  WorkspaceEventStream,
} from './workspaceEvents.js';
import type {
  FileEvent,
  FileNotice,
  FileResolution,
  FileState,
  FlushOptions,
  FlushResult,
  SyncIssue,
  SyncedFileRef,
  WorkspacePathMapper,
  WorkspacePort,
  WorkspaceUpdate,
  WorkspaceUpdateListener,
} from './workspacePort.js';

export type { FileNotice, WorkspaceUpdate, WorkspaceUpdateListener };

export function createWorkspacePathMapper(folder: ProjectFolder, project: ProjectRef): WorkspacePathMapper {
  return Object.freeze({
    root: folder.root,
    resolve: (projectPath: string) => folder.resolve(projectPath),
    pathOf: (localPath: string) => folder.pathOf(localPath),
    syncedFile: (localPath: string): SyncedFileRef | null => {
      const rel = folder.pathOf(localPath);
      if (!rel) {
        return null;
      }
      return Object.freeze({
        project,
        path: rel,
        localPath: path.resolve(localPath),
      });
    },
  });
}

export interface WorkspaceSessionOptions {
  readonly projectId: string;
  readonly folder: ProjectFolder;
  readonly workspace: WorkspaceApi;
  readonly locksApi: LocksApi;
  readonly transport: Pick<PlatformTransport, 'clientBindingId' | 'currentContext' | 'openWebSocket'>;
  readonly editor: LocalEditor;
  readonly log?: (message: string) => void;
  readonly projectRef?: ProjectRef;
  readonly canEditProject?: boolean;
  readonly projectRole?: string | null;
}

/**
 * Coordinates one synced platform project folder: tree, live locks, edit leases, uploads, and three-way sync.
 * Internal to `src/core/workspace/`; callers interact exclusively through [WorkspacePort].
 */
export class WorkspaceSession implements WorkspacePort {
  #closing = false;
  #shutdownPromise: Promise<void> | null = null;
  readonly #listeners = new Set<WorkspaceUpdateListener>();
  readonly #trees = new LatestResult<WorkspaceTree>();
  #currentStreamState: StreamState = StreamState.IDLE;
  readonly #shown = new Set<string>();
  readonly #folder: ProjectFolder;
  readonly #workspace: WorkspaceApi;
  #canEditProject: boolean;
  #projectRole: string | null;
  readonly #bases: FileBases;
  readonly #locks: LockService;
  readonly #saver: FileSaver;
  readonly #sync: ProjectSync;
  readonly #stream: WorkspaceEventStream;

  public readonly projectId: string;
  public readonly project: ProjectRef;
  public readonly paths: WorkspacePathMapper;

  constructor(options: WorkspaceSessionOptions) {
    const {
      projectId,
      folder,
      workspace,
      locksApi,
      transport,
      editor,
      log = () => {},
      projectRef,
      canEditProject = true,
      projectRole = null,
    } = options;
    this.projectId = projectId;
    this.#folder = folder;
    this.#workspace = workspace;
    this.#canEditProject = canEditProject;
    this.#projectRole = projectRole;

    const resolvedOrigin = projectRef?.origin ?? transport.currentContext()?.origin;
    if (!resolvedOrigin) {
      throw new Error('Cannot create WorkspaceSession without an authenticated origin.');
    }
    this.project = projectRef ?? createProjectRef(resolvedOrigin, projectId);
    this.paths = createWorkspacePathMapper(folder, this.project);

    this.#bases = new FileBases(folder);

    this.#locks = new LockService(
      projectId,
      locksApi,
      (p) => this.#shown.has(p) || this.#saver.needsLease(p),
      (p) => this.#emit({ kind: 'fileChanged', path: p }),
      () => !this.#closing,
    );

    this.#saver = new FileSaver(
      projectId,
      workspace,
      this.#locks,
      this.#bases,
      async (p) => (await this.#loadTree()).entry(p)?.etag ?? undefined,
      (p) => this.#emit({ kind: 'fileChanged', path: p }),
      (p) => this.#releaseIfIdle(p),
      () => !this.#closing,
    );

    this.#sync = new ProjectSync(
      folder,
      projectId,
      workspace,
      this.#bases,
      this.#saver,
      this.#locks,
      () => this.#tree(),
      () => this.#loadTree(),
      () => !this.#closing,
      editor,
      (update) => this.#emit(update),
    );

    this.#stream = new WorkspaceEventStream(
      transport,
      projectId,
      (event) => this.#onEvent(event),
      (state) => {
        this.#currentStreamState = state;
        if (state !== StreamState.LIVE) {
          this.#locks.onStreamDown();
        }
        if (state === StreamState.LIVE) {
          this.#saver.retryTransientFailures();
        }
        this.#emit({ kind: 'streamChanged', state });
      },
      log,
    );
  }

  get root(): string {
    return this.#folder.root;
  }

  get streamState(): StreamState {
    return this.#currentStreamState;
  }

  subscribe(listener: WorkspaceUpdateListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  start(): void {
    if (this.#closing) {
      return;
    }
    this.#stream.start();
    this.#sync.requestSync();
  }

  reconnect(): void {
    this.start();
  }

  /** Stops accepting work and tears down the event stream and edit leases. */
  beginShutdown(release: boolean): Promise<void> {
    if (this.#shutdownPromise) {
      return this.#shutdownPromise;
    }
    this.#closing = true;
    this.#stream.close();
    this.#shutdownPromise = (async () => {
      if (release) {
        await this.#locks.releaseAll();
      } else {
        this.#locks.dropAll();
      }
    })();
    return this.#shutdownPromise;
  }

  async syncNow(): Promise<void> {
    if (this.#closing) {
      return;
    }
    await this.#refreshAccess();
    await this.#sync.syncNow();
  }

  async #refreshAccess(): Promise<void> {
    const access = await this.#workspace.access(this.projectId);
    if (access.canEdit === this.#canEditProject && access.role === this.#projectRole) {
      return;
    }
    const editChanged = access.canEdit !== this.#canEditProject;
    this.#canEditProject = access.canEdit;
    this.#projectRole = access.role;
    if (editChanged) {
      if (!access.canEdit) {
        this.#locks.onStreamDown();
      } else {
        for (const projectPath of this.#shown) {
          if (!this.#isReadOnly(projectPath)) {
            this.#locks.requestLease(projectPath);
          }
        }
      }
    }
    this.#emit({ kind: 'treeChanged' });
  }

  async refreshAndSync(): Promise<void> {
    await this.#loadTree();
    await this.#sync.syncNow();
  }

  applyFileEvent(event: FileEvent): void {
    if (this.#closing) {
      return;
    }
    switch (event.kind) {
      case 'visible':
        if (!this.#isReadOnly(event.path)) {
          this.#shown.add(event.path);
          this.#locks.requestLease(event.path);
        }
        return;
      case 'hidden':
        this.#shown.delete(event.path);
        if (!event.unsavedEdits) {
          this.#releaseIfIdle(event.path);
        }
        return;
      case 'localChanged':
        this.#sync.localChanged(event.path);
        return;
      case 'directoryCreated':
        this.#sync.directoryCreated(event.path);
        return;
      case 'deleted':
        this.#sync.deleted(event.path);
        return;
      case 'moved':
        this.#sync.moved(event.from, event.to);
        return;
      case 'externalChange':
        this.#sync.requestSync();
        return;
    }
  }

  getFileState(projectPath: string): FileState {
    const readOnly = this.#isReadOnly(projectPath);
    return Object.freeze({
      path: projectPath,
      readOnly,
      readOnlyReason: !this.#canEditProject ? 'role' : readOnly ? 'platform' : undefined,
      projectRole: this.#projectRole,
      lockHeld: this.#locks.generation(projectPath) !== undefined,
      access: this.#locks.access(projectPath),
      upload: this.#saver.state(projectPath),
      notice: this.#notice(projectPath),
      hasPlatformUpdate: this.#hasPlatformUpdate(projectPath),
    });
  }

  async resolveFileIssue(resolution: FileResolution): Promise<void> {
    if (this.#closing) {
      throw new Error('Workspace session is closed.');
    }
    switch (resolution.kind) {
      case 'keepLocal':
        await this.#sync.keepLocalVersion(resolution.path);
        return;
      case 'usePlatform':
        await this.#sync.usePlatformVersion(resolution.path);
        return;
      case 'retryUpload':
        this.#saver.retry(resolution.path);
        return;
      case 'takeOverLock':
        await this.#locks.takeover(resolution.path, resolution.generation);
        this.#sync.requestSync();
        return;
      case 'restoreMissing':
        await this.#sync.restoreMissing(resolution.paths);
        return;
      case 'deleteMissing':
        await this.#sync.deleteMissing(resolution.paths);
        return;
    }
  }

  requestLeaseIfNeeded(projectPath: string): void {
    if (!this.#closing && !this.#isReadOnly(projectPath)) {
      this.#locks.requestLease(projectPath);
    }
  }

  async flush(options: FlushOptions = {}): Promise<FlushResult> {
    if (this.#closing) {
      return {
        kind: 'blocked',
        issues: [{ kind: 'staleContext', reason: 'Workspace session is closed.' }],
      };
    }

    const issues: SyncIssue[] = [];
    const timeoutMs = options.timeoutMs ?? 15_000;

    if (options.editorSaver) {
      try {
        const saveResult = await options.editorSaver.saveDirtyDocuments(this.paths);
        for (const failure of saveResult.failed) {
          issues.push({ kind: 'saveFailed', path: failure.path, reason: failure.reason });
        }
        for (const savedPath of saveResult.savedPaths) {
          if (!this.#closing) {
            this.#sync.localChanged(savedPath);
          }
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        issues.push({ kind: 'saveFailed', path: '', reason });
      }
    }

    if (this.#closing) {
      return {
        kind: 'blocked',
        issues: [{ kind: 'staleContext', reason: 'Workspace session closed while saving.' }],
      };
    }

    try {
      await this.#sync.syncNow();
    } catch (error) {
      if (this.#closing) {
        return {
          kind: 'blocked',
          issues: [{ kind: 'staleContext', reason: 'Workspace session closed during sync.' }],
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      issues.push({ kind: 'syncFailed', message });
    }

    await this.#sync.awaitUploads(timeoutMs);

    if (this.#closing) {
      return {
        kind: 'blocked',
        issues: [{ kind: 'staleContext', reason: 'Workspace session closed while awaiting uploads.' }],
      };
    }

    for (const conflictPath of this.#sync.conflicts()) {
      issues.push({ kind: 'conflict', path: conflictPath });
    }

    const timedOutPaths: string[] = [];
    for (const unconfirmedPath of this.#saver.unconfirmedPaths()) {
      const uploadState = this.#saver.state(unconfirmedPath);
      if (uploadState.kind === 'failed') {
        issues.push({ kind: 'uploadFailed', path: unconfirmedPath, message: uploadState.message });
      } else {
        issues.push({ kind: 'uploadPending', path: unconfirmedPath });
        timedOutPaths.push(unconfirmedPath);
      }
    }
    if (timedOutPaths.length > 0) {
      issues.push({ kind: 'timeout', paths: timedOutPaths });
    }

    return issues.length === 0 ? { kind: 'synchronized' } : { kind: 'blocked', issues };
  }

  isFileSynced(projectPath: string): boolean {
    const file = this.#folder.resolve(projectPath);
    if (!file) {
      return false;
    }
    try {
      return (
        fs.statSync(file).isFile() &&
        this.#bases.get(projectPath) !== undefined &&
        !this.#sync.isConflict(projectPath)
      );
    } catch {
      return false;
    }
  }

  async #tree(): Promise<WorkspaceTree> {
    return this.#trees.current ?? this.#loadTree();
  }

  async #loadTree(): Promise<WorkspaceTree> {
    const ticket = this.#trees.begin();
    const fetched = await this.#workspace.tree(this.projectId);
    const newest = this.#trees.offer(ticket, fetched);
    this.#emit({ kind: 'treeChanged' });
    return newest;
  }

  #isReadOnly(projectPath: string): boolean {
    if (!this.#canEditProject) {
      return true;
    }
    const entry = this.#trees.current?.entry(projectPath);
    return entry ? isTreeEntryReadOnly(entry) : false;
  }

  #hasPlatformUpdate(projectPath: string): boolean {
    const latest = this.#trees.current?.entry(projectPath)?.etag;
    if (!latest) {
      return false;
    }
    return latest !== this.#bases.get(projectPath)?.etag && !this.#saver.needsLease(projectPath);
  }

  #notice(projectPath: string): FileNotice | null {
    const upload = this.#saver.state(projectPath);
    if (
      this.#sync.isConflict(projectPath) ||
      (upload.kind === 'failed' && upload.failure === 'CONCURRENT_CHANGE')
    ) {
      return {
        kind: 'conflict',
        deletedOnPlatform: this.#trees.current?.entry(projectPath) === undefined,
      };
    }
    if (upload.kind === 'failed') {
      return { kind: 'uploadFailed', failure: upload.failure, message: upload.message };
    }
    const access = this.#locks.access(projectPath);
    if (access.kind === 'lockedBy') {
      return {
        kind: 'lockedBy',
        ownerName: access.ownerName,
        relation: access.relation,
        generation: access.generation,
      };
    }
    if (this.#hasPlatformUpdate(projectPath)) {
      return { kind: 'platformUpdated' };
    }
    if (access.kind === 'waitingForLiveUpdates') {
      return { kind: 'liveUpdatesDown', state: this.#currentStreamState };
    }
    return null;
  }

  #releaseIfIdle(projectPath: string): void {
    if (this.#closing || this.#shown.has(projectPath)) {
      return;
    }
    this.#saver.stopWaitingForVersion(projectPath);
    if (this.#saver.needsLease(projectPath)) {
      return;
    }
    void this.#locks.release(projectPath);
  }

  #onEvent(event: WorkspaceEvent): void {
    if (this.#closing) {
      return;
    }
    switch (event.type) {
      case 'ping':
        return;
      case 'snapshot':
        this.#locks.onLocks(event.locks);
        for (const p of this.#shown) {
          this.#locks.requestLease(p);
        }
        if (event.tree_revision !== this.#trees.current?.revision) {
          this.#refreshTreeInBackground();
        }
        return;
      case 'collaboration_changed':
        this.#locks.onLocks(event.locks);
        return;
      case 'workspace_changed':
        this.#refreshTreeInBackground();
        return;
    }
  }

  #refreshTreeInBackground(): void {
    if (this.#closing) {
      return;
    }
    void this.#loadTree()
      .then(() => this.#sync.requestSync())
      .catch(() => {
        // The next workspace event retries the refresh.
      });
  }

  #emit(update: WorkspaceUpdate): void {
    for (const listener of this.#listeners) {
      try {
        listener(update);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
}
