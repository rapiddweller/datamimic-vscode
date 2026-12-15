// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { sleep } from '../asyncUtils.js';
import {
  CancellationError,
  PlatformErrorCode,
  PlatformException,
  SessionExpiredException,
  isTransientError,
} from '../platform/index.js';
import { isLockLoss, type LockService } from './lockService.js';
import { type FileBases, sha256 } from './projectFolder.js';
import { DocumentRef, type WorkspaceApi } from './workspaceApi.js';

export enum UploadFailure {
  CONCURRENT_CHANGE = 'CONCURRENT_CHANGE',
  LOCK_LOST = 'LOCK_LOST',
  SESSION_ENDED = 'SESSION_ENDED',
  OTHER = 'OTHER',
}

export type UploadState =
  | { readonly kind: 'synced' }
  | { readonly kind: 'uploading' }
  | { readonly kind: 'failed'; readonly failure: UploadFailure; readonly message: string };

const VERSION_READ_RETRY_DELAYS_MS = [250, 1_000];

/**
 * Uploads saved content of one platform project: updates against the file's base version under its edit lease,
 * or creates a new file on the platform. Failed uploads keep the newest bytes for retry.
 */
export class FileSaver {
  private readonly unconfirmed = new Map<string, Uint8Array>();
  /** Uploaded bytes whose resulting ETag has not been read yet (path -> SHA-256). */
  private readonly versionUnknown = new Map<string, string>();
  private readonly states = new Map<string, UploadState>();
  private readonly running = new Set<string>();
  private readonly retryableFailures = new Set<string>();
  private readonly recoveryRequested = new Set<string>();

  constructor(
    private readonly projectId: string,
    private readonly api: WorkspaceApi,
    private readonly locks: LockService,
    private readonly bases: FileBases,
    private readonly refreshedEtag: (path: string) => Promise<string | undefined>,
    private readonly onStateChanged: (path: string) => void,
    private readonly onIdle: (path: string) => void,
    private readonly accepting: () => boolean = () => true,
  ) {}

  state(projectPath: string): UploadState {
    return this.states.get(projectPath) ?? { kind: 'synced' };
  }

  unconfirmedPaths(): Set<string> {
    return new Set(this.unconfirmed.keys());
  }

  /** Releasing the lease now would let another client write before this IDE knows the version it produced. */
  needsLease(projectPath: string): boolean {
    return this.unconfirmed.has(projectPath) || this.versionUnknown.has(projectPath);
  }

  isUploading(projectPath?: string): boolean {
    return projectPath === undefined ? this.running.size > 0 : this.running.has(projectPath);
  }

  save(projectPath: string, bytes: Uint8Array): void {
    if (!this.accepting()) {
      return;
    }
    this.unconfirmed.set(projectPath, bytes);
    this.upload(projectPath);
  }

  retry(projectPath: string): void {
    this.upload(projectPath);
  }

  /** Re-uploads files whose prior failure was transient or caused by session expiry. */
  retryTransientFailures(): void {
    if (!this.accepting()) {
      return;
    }
    for (const path of this.running) {
      this.recoveryRequested.add(path);
    }
    for (const path of Array.from(this.retryableFailures)) {
      this.upload(path);
    }
  }

  /**
   * Stops waiting for the version of an upload when the editor no longer holds the file,
   * allowing the lease to be released safely.
   */
  stopWaitingForVersion(projectPath: string): void {
    if (!this.running.has(projectPath) && !this.unconfirmed.has(projectPath)) {
      this.versionUnknown.delete(projectPath);
    }
  }

  /** Discards pending upload state for [projectPath]; the local file remains for reconciliation. */
  discard(projectPath: string): void {
    if (this.running.has(projectPath)) {
      throw new Error('The file is still being saved to the platform. Try again in a moment.');
    }
    this.unconfirmed.delete(projectPath);
    this.states.delete(projectPath);
    this.versionUnknown.delete(projectPath);
    this.retryableFailures.delete(projectPath);
    this.onStateChanged(projectPath);
    this.onIdle(projectPath);
  }

  private upload(projectPath: string): void {
    if (!this.accepting() || this.running.has(projectPath)) {
      return;
    }
    this.running.add(projectPath);
    this.retryableFailures.delete(projectPath);
    this.states.set(projectPath, { kind: 'uploading' });
    this.onStateChanged(projectPath);

    void (async () => {
      let failed = false;
      let recover = false;
      let retryable = false;
      try {
        while (this.accepting()) {
          if (this.versionUnknown.has(projectPath)) {
            await this.adoptUploadedVersion(projectPath);
          }
          const bytes = this.unconfirmed.get(projectPath);
          if (!bytes) {
            break;
          }
          await this.put(projectPath, bytes);
        }
      } catch (error) {
        if (error instanceof CancellationError) {
          return;
        }
        failed = true;
        const failure = classifyFailure(error);
        retryable = isRetryableUploadError(error);
        this.states.set(projectPath, {
          kind: 'failed',
          failure,
          message: this.failureMessage(projectPath, error),
        });
        if (retryable) {
          this.retryableFailures.add(projectPath);
        } else {
          this.retryableFailures.delete(projectPath);
        }
        if (failure === UploadFailure.LOCK_LOST) {
          this.locks.drop(projectPath);
        }
        this.onStateChanged(projectPath);
      } finally {
        this.running.delete(projectPath);
        let again = false;
        if (this.accepting()) {
          if (!failed) {
            this.states.delete(projectPath);
            this.retryableFailures.delete(projectPath);
            this.recoveryRequested.delete(projectPath);
            again = this.unconfirmed.has(projectPath);
          } else {
            const requested = this.recoveryRequested.delete(projectPath);
            recover = retryable && requested;
          }
        }
        this.onStateChanged(projectPath);
        if ((recover || again) && this.accepting()) {
          this.upload(projectPath);
        } else if (!this.needsLease(projectPath)) {
          this.onIdle(projectPath);
        }
      }
    })();
  }

  private async put(projectPath: string, bytes: Uint8Array): Promise<void> {
    const ref = new DocumentRef(this.projectId, projectPath);
    const base = this.bases.get(projectPath);
    if (!base) {
      await this.api.create(ref, bytes);
    } else {
      const grant = await this.locks.lease(projectPath);
      await this.api.update(ref, bytes, base.etag, grant.generation);
    }
    // Check identity, not content equality: a newer save during upload must still be uploaded.
    if (this.unconfirmed.get(projectPath) === bytes) {
      this.unconfirmed.delete(projectPath);
    }
    this.versionUnknown.set(projectPath, sha256(bytes));
    this.bases.remove(projectPath);
    await this.adoptUploadedVersion(projectPath);
  }

  private async adoptUploadedVersion(projectPath: string): Promise<void> {
    const next = await this.readVersion(projectPath);
    if (!next) {
      throw new Error(`The platform listed no version for ${projectPath} after saving.`);
    }
    const digest = this.versionUnknown.get(projectPath);
    if (digest !== undefined) {
      this.versionUnknown.delete(projectPath);
      this.bases.set(projectPath, { etag: next, sha256: digest });
    }
  }

  private async readVersion(projectPath: string): Promise<string | undefined> {
    for (const pauseMs of VERSION_READ_RETRY_DELAYS_MS) {
      try {
        return await this.refreshedEtag(projectPath);
      } catch (error) {
        if (error instanceof CancellationError) {
          throw error;
        }
        await sleep(pauseMs);
      }
    }
    return this.refreshedEtag(projectPath);
  }

  private failureMessage(projectPath: string, error: unknown): string {
    const detail = error instanceof Error ? error.message : String(error);
    const saved = this.versionUnknown.has(projectPath) && !this.unconfirmed.has(projectPath);
    return saved
      ? `Saved, but the platform's new version could not be read (${detail}). Retry to continue editing.`
      : detail;
  }
}

function isRetryableUploadError(error: unknown): boolean {
  return error instanceof SessionExpiredException || isTransientError(error);
}

function classifyFailure(error: unknown): UploadFailure {
  if (error instanceof SessionExpiredException) {
    return UploadFailure.SESSION_ENDED;
  }
  if (
    error instanceof PlatformException &&
    (error.code === PlatformErrorCode.FILE_ETAG_MISMATCH || error.code === PlatformErrorCode.CONFLICT)
  ) {
    return UploadFailure.CONCURRENT_CHANGE;
  }
  if (isLockLoss(error)) {
    return UploadFailure.LOCK_LOST;
  }
  return UploadFailure.OTHER;
}
