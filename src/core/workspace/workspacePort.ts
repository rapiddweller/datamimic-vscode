// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type { ProjectRef } from '../platform/index.js';
import type { UploadFailure, UploadState } from './fileSaver.js';
import type { WriteAccess } from './lockService.js';
import { DocumentRef } from './workspaceApi.js';
import type { OwnerRelation, StreamState } from './workspaceEvents.js';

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

/** Validated project-relative POSIX path (rejects empty, dot, backslash, and NUL segments). */
export function parseProjectPath(raw: string): string {
  const segments = raw.split('/');
  if (segments.length === 0 || !segments.every(DocumentRef.isValidSegment)) {
    throw new Error(`Invalid project path: ${raw}`);
  }
  return raw;
}

/** Public reference to one synced file without exposing internal session or folder objects. */
export interface SyncedFileRef {
  readonly project: ProjectRef;
  readonly path: string;
  readonly localPath: string;
}

/** Narrow read-only path-mapping port for LSP, MCP, creation, and UI lookups. */
export interface WorkspacePathMapper {
  readonly root: string;
  resolve(projectPath: string): string | null;
  pathOf(localPath: string): string | null;
  syncedFile(localPath: string): SyncedFileRef | null;
}

/** Readonly snapshot of one synced file's lock, upload, conflict, and read-only state. */
export interface FileState {
  readonly path: string;
  readonly readOnly: boolean;
  readonly readOnlyReason?: 'role' | 'platform';
  readonly projectRole?: string | null;
  readonly lockHeld: boolean;
  readonly access: WriteAccess;
  readonly upload: UploadState;
  readonly notice: FileNotice | null;
  readonly hasPlatformUpdate: boolean;
}

/** Events produced by the IDE editor or filesystem watcher for the Workspace module. */
export type FileEvent =
  | { readonly kind: 'visible'; readonly path: string }
  | { readonly kind: 'hidden'; readonly path: string; readonly unsavedEdits: boolean }
  | { readonly kind: 'localChanged'; readonly path: string }
  | { readonly kind: 'directoryCreated'; readonly path: string }
  | { readonly kind: 'deleted'; readonly path: string }
  | { readonly kind: 'moved'; readonly from: string; readonly to: string }
  | { readonly kind: 'externalChange' };

/** Explicit user resolution actions for conflicts, failed uploads, foreign locks, or missing files. */
export type FileResolution =
  | { readonly kind: 'keepLocal'; readonly path: string }
  | { readonly kind: 'usePlatform'; readonly path: string }
  | { readonly kind: 'retryUpload'; readonly path: string }
  | { readonly kind: 'takeOverLock'; readonly path: string; readonly generation: string }
  | { readonly kind: 'restoreMissing'; readonly paths: readonly string[] }
  | { readonly kind: 'deleteMissing'; readonly paths: readonly string[] };

/** One dirty document that failed to save before a workspace flush. */
export interface EditorSaveFailure {
  readonly path: string;
  readonly reason: string;
}

/** Result of saving dirty IDE documents belonging to a workspace. */
export interface EditorSaveResult {
  readonly savedPaths: readonly string[];
  readonly failed: readonly EditorSaveFailure[];
}

/** Narrow IDE adapter port for saving dirty documents before a flush. */
export interface EditorSavePort {
  saveDirtyDocuments(paths: WorkspacePathMapper): Promise<EditorSaveResult>;
}

/** Explicit reason a workspace flush did not confirm all files on the platform. */
export type SyncIssue =
  | { readonly kind: 'saveFailed'; readonly path: string; readonly reason: string }
  | { readonly kind: 'conflict'; readonly path: string }
  | { readonly kind: 'uploadFailed'; readonly path: string; readonly message: string }
  | { readonly kind: 'uploadPending'; readonly path: string }
  | { readonly kind: 'syncFailed'; readonly message: string }
  | { readonly kind: 'timeout'; readonly paths: readonly string[] }
  | { readonly kind: 'staleContext'; readonly reason: string };

/** Explicit outcome of flushing dirty saves and pending uploads to the platform. */
export type FlushResult =
  | { readonly kind: 'synchronized' }
  | { readonly kind: 'blocked'; readonly issues: readonly SyncIssue[] };

export interface FlushOptions {
  readonly editorSaver?: EditorSavePort;
  readonly timeoutMs?: number;
}

/** Narrow capability for Generation: flushes dirty saves and pending uploads before dispatch. */
export interface WorkspaceFlushPort {
  readonly project: ProjectRef;
  /** Saves dirty documents (when an editor saver is provided), syncs, awaits uploads, and reports explicit blockers. */
  flush(options?: FlushOptions): Promise<FlushResult>;
}

/** Narrow capability for Creation: pulls newly created platform files and resolves local paths. */
export interface WorkspaceSyncPort {
  readonly project: ProjectRef;
  readonly projectId: string;
  readonly paths: WorkspacePathMapper;
  refreshAndSync(): Promise<void>;
  /** Reports whether [projectPath] is present locally, recorded as synced, and not in conflict. */
  isFileSynced(projectPath: string): boolean;
}

/**
 * Typed public API of an active synced Workspace.
 * Hides ProjectSync, LockService, FileSaver, FileBases, and ProjectFolder behind one owner.
 */
export interface WorkspacePort extends WorkspaceFlushPort, WorkspaceSyncPort {
  readonly root: string;
  readonly streamState: StreamState;

  reconnect(): void;
  syncNow(): Promise<void>;
  applyFileEvent(event: FileEvent): void;
  getFileState(projectPath: string): FileState;
  resolveFileIssue(resolution: FileResolution): Promise<void>;
  requestLeaseIfNeeded(projectPath: string): void;
  subscribe(listener: WorkspaceUpdateListener): () => void;
}
