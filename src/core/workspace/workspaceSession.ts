// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type { SessionService } from '../sessionService.js';
import { FileSaver, type UploadFailure } from './fileSaver.js';
import { LatestResult } from './latestResult.js';
import { LockService } from './lockService.js';
import type { LockGrant, LocksApi } from './locksApi.js';
import { FileBases, type ProjectFolder } from './projectFolder.js';
import { type LocalEditor, ProjectSync } from './projectSync.js';
import { type WorkspaceApi, type WorkspaceTree, isTreeEntryReadOnly } from './workspaceApi.js';
import {
  type OwnerRelation,
  StreamState,
  type WorkspaceEvent,
  WorkspaceEventStream,
} from './workspaceEvents.js';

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

/** Coordinates one synced platform project folder: tree, live locks, edit leases, uploads, and three-way sync. */
export class WorkspaceSession {
  private closing = false;
  private shutdownPromise: Promise<void> | null = null;
  private readonly listeners = new Set<WorkspaceUpdateListener>();
  private readonly trees = new LatestResult<WorkspaceTree>();
  private currentStreamState: StreamState = StreamState.IDLE;
  private readonly shown = new Set<string>();

  public readonly bases: FileBases;
  public readonly locks: LockService;
  public readonly saver: FileSaver;
  public readonly sync: ProjectSync;
  private readonly stream: WorkspaceEventStream;

  constructor(
    public readonly projectId: string,
    public readonly folder: ProjectFolder,
    private readonly workspace: WorkspaceApi,
    locksApi: LocksApi,
    sessions: SessionService,
    clientBindingId: string,
    editor: LocalEditor,
    log: (message: string) => void = () => {},
  ) {
    this.bases = new FileBases(folder);

    this.locks = new LockService(
      projectId,
      locksApi,
      (path) => this.shown.has(path) || this.saver.needsLease(path),
      (path) => this.emit({ kind: 'fileChanged', path }),
      () => !this.closing,
    );

    this.saver = new FileSaver(
      projectId,
      workspace,
      this.locks,
      this.bases,
      async (path) => (await this.loadTree()).entry(path)?.etag ?? undefined,
      (path) => this.emit({ kind: 'fileChanged', path }),
      (path) => this.releaseIfIdle(path),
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

  get streamState(): StreamState {
    return this.currentStreamState;
  }

  get cachedTree(): WorkspaceTree | undefined {
    return this.trees.current;
  }

  onUpdate(listener: WorkspaceUpdateListener): () => void {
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

  async tree(): Promise<WorkspaceTree> {
    return this.trees.current ?? this.loadTree();
  }

  async refreshTree(): Promise<WorkspaceTree> {
    const tree = await this.loadTree();
    this.sync.requestSync();
    return tree;
  }

  async takeOver(projectPath: string, generation: string): Promise<LockGrant> {
    if (this.closing) {
      throw new Error('Workspace session is closed.');
    }
    return this.locks.takeover(projectPath, generation);
  }

  private async loadTree(): Promise<WorkspaceTree> {
    const ticket = this.trees.begin();
    const fetched = await this.workspace.tree(this.projectId);
    const newest = this.trees.offer(ticket, fetched);
    this.emit({ kind: 'treeChanged' });
    return newest;
  }

  isReadOnly(projectPath: string): boolean {
    const entry = this.trees.current?.entry(projectPath);
    return entry ? isTreeEntryReadOnly(entry) : false;
  }

  editorShown(projectPath: string): void {
    if (this.closing) {
      return;
    }
    this.shown.add(projectPath);
    this.locks.requestLease(projectPath);
  }

  editorHidden(projectPath: string, unsavedEdits: boolean): void {
    if (this.closing) {
      return;
    }
    this.shown.delete(projectPath);
    if (!unsavedEdits) {
      this.releaseIfIdle(projectPath);
    }
  }

  hasPlatformUpdate(projectPath: string): boolean {
    const latest = this.trees.current?.entry(projectPath)?.etag;
    if (!latest) {
      return false;
    }
    return latest !== this.bases.get(projectPath)?.etag && !this.saver.needsLease(projectPath);
  }

  notice(projectPath: string): FileNotice | null {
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
        for (const path of this.shown) {
          this.locks.requestLease(path);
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
    void this.refreshTree().catch(() => {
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
