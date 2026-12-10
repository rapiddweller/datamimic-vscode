// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type { ProjectRef } from '../platform/index.js';
import type { UploadState } from './fileSaver.js';
import type { WriteAccess } from './lockService.js';
import { DocumentRef } from './workspaceApi.js';
import type { StreamState } from './workspaceEvents.js';
import type { FileNotice, WorkspaceUpdateListener } from './workspaceSession.js';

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

/**
 * Typed public API of an active synced Workspace.
 * Hides ProjectSync, LockService, FileSaver, FileBases, and ProjectFolder behind one owner.
 */
export interface WorkspacePort {
  readonly project: ProjectRef;
  readonly projectId: string;
  readonly root: string;
  readonly streamState: StreamState;
  readonly paths: WorkspacePathMapper;

  start(): void;
  reconnect(): void;
  beginShutdown(release: boolean): Promise<void>;
  syncNow(): Promise<void>;
  refreshAndSync(): Promise<void>;
  applyFileEvent(event: FileEvent): void;
  getFileState(projectPath: string): FileState;
  resolveFileIssue(resolution: FileResolution): Promise<void>;
  requestLeaseIfNeeded(projectPath: string): void;
  /** Temporary flush-facing operation preserving generation precondition behavior for ARCH-05. */
  flushPending(timeoutMs?: number): Promise<ReadonlySet<string>>;
  /** Reports whether [projectPath] is present locally, recorded as synced, and not in conflict. */
  isFileSynced(projectPath: string): boolean;
  subscribe(listener: WorkspaceUpdateListener): () => void;
}
