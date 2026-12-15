// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as path from 'node:path';
import { type ProjectRef, createProjectRef } from '../platform/index.js';
import type { SessionService } from '../sessionService.js';
import { FileSaver, type UploadFailure } from './fileSaver.js';
import { LatestResult } from './latestResult.js';
import { LockService } from './lockService.js';
import type { LocksApi } from './locksApi.js';
import { FileBases, type ProjectFolder } from './projectFolder.js';
import { type LocalEditor, ProjectSync } from './projectSync.js';
import { type WorkspaceApi, type WorkspaceTree, isTreeEntryReadOnly } from './workspaceApi.js';
import {
  type OwnerRelation,
  StreamState,
  type WorkspaceEvent,
  WorkspaceEventStream,
} from './workspaceEvents.js';
import type {
  FileEvent,
  FileResolution,
  FileState,
  FlushOptions,
  FlushResult,
  SyncIssue,
  SyncedFileRef,
  WorkspacePathMapper,
  WorkspacePort,
} from './workspacePort.js';

export type WorkspaceUpdate =
  | { readonly kind: 'treeChanged' }
  | { readonly kind: 'fileChanged'; readonly path: string }
  | { readonly kind: 'streamChanged'; readonly state: StreamState }
  | { readonly kind: 'missingLocally'; readonly paths: Set<string> }
  | { readonly kind: 'syncProblem'; readonly message: string };

/** The most urgent status notice for an editor showing a platform file. */
export type FileNotice =
  | { readonly kind: 'conflict'; readonly deletedOnPlatform: boolean }
  | { readonly kind: 'uploadFailed'; readonly failure: UploadFailure; readonly message: string }
  | {
      readonly kind: 'lockedBy';
      readonly ownerName: string | null;
      readonly relation: OwnerRelation;
      readonly generation: string;
    }
  | { readonly kind: 'liveUpdatesDown'; readonly state: StreamState }
  | { readonly kind: 'platformUpdated' };

export type WorkspaceUpdateListener = (update: WorkspaceUpdate) => void;

/**
 * Coordinates one synced platform project folder: tree, live locks, edit leases, uploads, and three-way sync.
 * Implements [WorkspacePort] and keeps all internal collaborators private.
 */
export class WorkspaceSession implements WorkspacePort {
  private closing = false;
  private shutdownPromise: Promise<void> | null = null;
  private readonly listeners = new Set<WorkspaceUpdateListener>();
  private readonly trees = new LatestResult<WorkspaceTree>();
  private currentStreamState: StreamState = StreamState.IDLE;
  private readonly shown = new Set<string>();

  public readonly project: ProjectRef;
  public readonly paths: WorkspacePathMapper;

  private readonly bases: FileBases;
  private readonly locks: LockService;
  private readonly saver: FileSaver;
  private readonly sync: ProjectSync;
  private readonly stream: WorkspaceEventStream;

  constructor(
    public readonly projectId: string,
    private readonly folder: ProjectFolder,
    private readonly workspace: WorkspaceApi,
    locksApi: LocksApi,
    sessions: SessionService,
    clientBindingId: string,
    editor: LocalEditor,
    log: (message: string) => void = () => {},
    projectRef?: ProjectRef,
    private canEditProject: boolean = true,
    private projectRole: string | null = null,
  ) {
    const resolvedOrigin = projectRef?.origin ?? sessions.current()?.origin;
    if (!resolvedOrigin) {
      throw new Error('Cannot create WorkspaceSession without an authenticated origin.');
    }
    this.project = projectRef ?? createProjectRef(resolvedOrigin, projectId);

    this.paths = Object.freeze({
      root: folder.root,
      resolve: (projectPath: string) => folder.resolve(projectPath),
      pathOf: (localPath: string) => folder.pathOf(localPath),
      syncedFile: (localPath: string): SyncedFileRef | null => {
        const rel = folder.pathOf(localPath);
        if (!rel) {
          return null;
        }
        return {
          project: this.project,
          path: rel,
          localPath: path.resolve(localPath),
        };
      },
    });

    this.bases = new FileBases(folder);

    this.locks = new LockService(
      projectId,
      locksApi,
      (p) => this.shown.has(p) || this.saver.needsLease(p),
      (p) => this.emit({ kind: 'fileChanged', path: p }),
      () => !this.closing,
    );

    this.saver = new FileSaver(
      projectId,
      workspace,
      this.locks,
      this.bases,
      async (p) => (await this.loadTree()).entry(p)?.etag ?? undefined,
      (p) => this.emit({ kind: 'fileChanged', path: p }),
      (p) => this.releaseIfIdle(p),
      () => !this.closing,
    );

    this.sync = new ProjectSync(
      folder,
      projectId,
      workspace,
      this.bases,
      this.saver,
      this.locks,
      () => this.tree(),
      () => this.loadTree(),
      () => !this.closing,
      editor,
      (update) => this.emit(update),
    );

    this.stream = new WorkspaceEventStream(
      sessions,
      clientBindingId,
      projectId,
      (event) => this.onEvent(event),
      (state) => {
        this.currentStreamState = state;
        if (state !== StreamState.LIVE) {
          this.locks.onStreamDown();
        }
        if (state === StreamState.LIVE) {
          this.saver.retryTransientFailures();
        }
        this.emit({ kind: 'streamChanged', state });
      },
      log,
    );
  }

  get root(): string {
    return this.folder.root;
  }

  get streamState(): StreamState {
    return this.currentStreamState;
  }

  subscribe(listener: WorkspaceUpdateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(): void {
    if (this.closing) {
      return;
    }
    this.stream.start();
    this.sync.requestSync();
  }

  reconnect(): void {
    this.start();
  }

  /** Stops accepting work and tears down the event stream and edit leases. */
  beginShutdown(release: boolean): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    this.closing = true;
    this.stream.close();
    this.shutdownPromise = (async () => {
      if (release) {
        await this.locks.releaseAll();
      } else {
        this.locks.dropAll();
      }
    })();
    return this.shutdownPromise;
  }

  async syncNow(): Promise<void> {
    if (this.closing) {
      return;
    }
    await this.refreshAccess();
    await this.sync.syncNow();
  }

  private async refreshAccess(): Promise<void> {
    const access = await this.workspace.access(this.projectId);
    if (access.canEdit === this.canEditProject && access.role === this.projectRole) {
      return;
    }
    const editChanged = access.canEdit !== this.canEditProject;
    this.canEditProject = access.canEdit;
    this.projectRole = access.role;
    if (editChanged) {
      if (!access.canEdit) {
        this.locks.onStreamDown();
      } else {
        for (const projectPath of this.shown) {
          if (!this.isReadOnly(projectPath)) {
            this.locks.requestLease(projectPath);
          }
        }
      }
    }
    this.emit({ kind: 'treeChanged' });
  }

  async refreshAndSync(): Promise<void> {
    await this.loadTree();
    await this.sync.syncNow();
  }

  applyFileEvent(event: FileEvent): void {
    if (this.closing) {
      return;
    }
    switch (event.kind) {
      case 'visible':
        if (!this.isReadOnly(event.path)) {
          this.shown.add(event.path);
          this.locks.requestLease(event.path);
        }
        return;
      case 'hidden':
        this.shown.delete(event.path);
        if (!event.unsavedEdits) {
          this.releaseIfIdle(event.path);
        }
        return;
      case 'localChanged':
        this.sync.localChanged(event.path);
        return;
      case 'directoryCreated':
        this.sync.directoryCreated(event.path);
        return;
      case 'deleted':
        this.sync.deleted(event.path);
        return;
      case 'moved':
        this.sync.moved(event.from, event.to);
        return;
      case 'externalChange':
        this.sync.requestSync();
        return;
    }
  }

  getFileState(projectPath: string): FileState {
    const readOnly = this.isReadOnly(projectPath);
    return {
      path: projectPath,
      readOnly,
      readOnlyReason: !this.canEditProject ? 'role' : readOnly ? 'platform' : undefined,
      projectRole: this.projectRole,
      lockHeld: this.locks.generation(projectPath) !== undefined,
      access: this.locks.access(projectPath),
      upload: this.saver.state(projectPath),
      notice: this.notice(projectPath),
      hasPlatformUpdate: this.hasPlatformUpdate(projectPath),
    };
  }

  async resolveFileIssue(resolution: FileResolution): Promise<void> {
    if (this.closing) {
      throw new Error('Workspace session is closed.');
    }
    switch (resolution.kind) {
      case 'keepLocal':
        await this.sync.keepLocalVersion(resolution.path);
        return;
      case 'usePlatform':
        await this.sync.usePlatformVersion(resolution.path);
        return;
      case 'retryUpload':
        this.saver.retry(resolution.path);
        return;
      case 'takeOverLock':
        await this.locks.takeover(resolution.path, resolution.generation);
        this.sync.requestSync();
        return;
      case 'restoreMissing':
        await this.sync.restoreMissing(resolution.paths);
        return;
      case 'deleteMissing':
        await this.sync.deleteMissing(resolution.paths);
        return;
    }
  }

  requestLeaseIfNeeded(projectPath: string): void {
    if (!this.closing && !this.isReadOnly(projectPath)) {
      this.locks.requestLease(projectPath);
    }
  }

  async flush(options: FlushOptions = {}): Promise<FlushResult> {
    if (this.closing) {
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
          if (!this.closing) {
            this.sync.localChanged(savedPath);
          }
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        issues.push({ kind: 'saveFailed', path: '', reason });
      }
    }

    if (this.closing) {
      return {
        kind: 'blocked',
        issues: [{ kind: 'staleContext', reason: 'Workspace session closed while saving.' }],
      };
    }

    try {
      await this.sync.syncNow();
    } catch (error) {
      if (this.closing) {
        return {
          kind: 'blocked',
          issues: [{ kind: 'staleContext', reason: 'Workspace session closed during sync.' }],
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      issues.push({ kind: 'syncFailed', message });
    }

    await this.sync.awaitUploads(timeoutMs);

    if (this.closing) {
      return {
        kind: 'blocked',
        issues: [{ kind: 'staleContext', reason: 'Workspace session closed while awaiting uploads.' }],
      };
    }

    for (const conflictPath of this.sync.conflicts()) {
      issues.push({ kind: 'conflict', path: conflictPath });
    }

    const timedOutPaths: string[] = [];
    for (const unconfirmedPath of this.saver.unconfirmedPaths()) {
      const uploadState = this.saver.state(unconfirmedPath);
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
    const file = this.folder.resolve(projectPath);
    if (!file) {
      return false;
    }
    try {
      return (
        fs.statSync(file).isFile() &&
        this.bases.get(projectPath) !== undefined &&
        !this.sync.isConflict(projectPath)
      );
    } catch {
      return false;
    }
  }

  private async tree(): Promise<WorkspaceTree> {
    return this.trees.current ?? this.loadTree();
  }

  private async loadTree(): Promise<WorkspaceTree> {
    const ticket = this.trees.begin();
    const fetched = await this.workspace.tree(this.projectId);
    const newest = this.trees.offer(ticket, fetched);
    this.emit({ kind: 'treeChanged' });
    return newest;
  }

  private isReadOnly(projectPath: string): boolean {
    if (!this.canEditProject) {
      return true;
    }
    const entry = this.trees.current?.entry(projectPath);
    return entry ? isTreeEntryReadOnly(entry) : false;
  }

  private hasPlatformUpdate(projectPath: string): boolean {
    const latest = this.trees.current?.entry(projectPath)?.etag;
    if (!latest) {
      return false;
    }
    return latest !== this.bases.get(projectPath)?.etag && !this.saver.needsLease(projectPath);
  }

  private notice(projectPath: string): FileNotice | null {
    const upload = this.saver.state(projectPath);
    if (
      this.sync.isConflict(projectPath) ||
      (upload.kind === 'failed' && upload.failure === 'CONCURRENT_CHANGE')
    ) {
      return {
        kind: 'conflict',
        deletedOnPlatform: this.trees.current?.entry(projectPath) === undefined,
      };
    }
    if (upload.kind === 'failed') {
      return { kind: 'uploadFailed', failure: upload.failure, message: upload.message };
    }
    const access = this.locks.access(projectPath);
    if (access.kind === 'lockedBy') {
      return {
        kind: 'lockedBy',
        ownerName: access.ownerName,
        relation: access.relation,
        generation: access.generation,
      };
    }
    if (this.hasPlatformUpdate(projectPath)) {
      return { kind: 'platformUpdated' };
    }
    if (access.kind === 'waitingForLiveUpdates') {
      return { kind: 'liveUpdatesDown', state: this.currentStreamState };
    }
    return null;
  }

  private releaseIfIdle(projectPath: string): void {
    if (this.closing || this.shown.has(projectPath)) {
      return;
    }
    this.saver.stopWaitingForVersion(projectPath);
    if (this.saver.needsLease(projectPath)) {
      return;
    }
    void this.locks.release(projectPath);
  }

  private onEvent(event: WorkspaceEvent): void {
    if (this.closing) {
      return;
    }
    switch (event.type) {
      case 'ping':
        return;
      case 'snapshot':
        this.locks.onLocks(event.locks);
        for (const p of this.shown) {
          this.locks.requestLease(p);
        }
        if (event.tree_revision !== this.trees.current?.revision) {
          this.refreshTreeInBackground();
        }
        return;
      case 'collaboration_changed':
        this.locks.onLocks(event.locks);
        return;
      case 'workspace_changed':
        this.refreshTreeInBackground();
        return;
    }
  }

  private refreshTreeInBackground(): void {
    if (this.closing) {
      return;
    }
    void this.loadTree()
      .then(() => this.sync.requestSync())
      .catch(() => {
        // The next workspace event retries the refresh.
      });
  }

  private emit(update: WorkspaceUpdate): void {
    for (const listener of this.listeners) {
      try {
        listener(update);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
}
