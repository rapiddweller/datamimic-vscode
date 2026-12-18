// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { PlatformErrorCode, PlatformException } from '../platform/index.js';
import type { LockGrant, LocksApi } from './locksApi.js';
import { DocumentRef } from './workspaceApi.js';
import type { LockProjection, OwnerRelation } from './workspaceEvents.js';

/** Whether this IDE can change a file right now, and why not. */
export type WriteAccess =
  | { readonly kind: 'allowed' }
  | { readonly kind: 'waitingForLiveUpdates' }
  | { readonly kind: 'acquiring' }
  | {
      readonly kind: 'lockedBy';
      readonly ownerName: string | null;
      readonly relation: OwnerRelation;
      readonly generation: string;
    };

const LOCK_LOSS_CODES = new Set<PlatformErrorCode>([
  PlatformErrorCode.FILE_LOCK_REQUIRED,
  PlatformErrorCode.FILE_LOCK_OWNER_MISMATCH,
  PlatformErrorCode.FILE_LOCK_OWNED_BY_OTHER,
  PlatformErrorCode.FILE_LOCK_SUPERSEDED,
]);

export function isLockLoss(error: unknown): boolean {
  return error instanceof PlatformException && LOCK_LOSS_CODES.has(error.code);
}

interface Lease {
  grant: LockGrant;
  timer: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
}

/**
 * Edit leases of one platform project: acquire before editing, renew while held, release when idle.
 * The live stream's projection decides foreign ownership; a lease is dropped only on positive evidence of loss.
 */
export class LockService {
  private readonly leases = new Map<string, Lease>();
  private readonly acquiring = new Set<string>();
  private projection: Record<string, LockProjection> | null = null;

  constructor(
    private readonly projectId: string,
    private readonly api: LocksApi,
    private readonly stillWanted: (path: string) => boolean,
    private readonly onAccessChanged: (path: string) => void,
    private readonly accepting: () => boolean = () => true,
  ) {}

  access(projectPath: string): WriteAccess {
    if (this.leases.has(projectPath)) {
      return { kind: 'allowed' };
    }
    if (!this.projection) {
      return { kind: 'waitingForLiveUpdates' };
    }
    const lock = this.projection[projectPath];
    if (lock && lock.state === 'held') {
      if (lock.owner_relation === 'this_client') {
        // The platform still holds a lock of this client; acquiring is idempotent for its owner.
        return { kind: 'acquiring' };
      }
      return {
        kind: 'lockedBy',
        ownerName: lock.owner_name ?? null,
        relation: lock.owner_relation,
        generation: lock.lock_generation,
      };
    }
    return { kind: 'acquiring' };
  }

  generation(projectPath: string): string | undefined {
    return this.leases.get(projectPath)?.grant.generation;
  }

  /** Starts acquiring in the background when the file is free; returns immediately. */
  requestLease(projectPath: string): void {
    if (!this.accepting()) {
      return;
    }
    if (this.access(projectPath).kind !== 'acquiring') {
      return;
    }
    if (this.acquiring.has(projectPath)) {
      return;
    }
    this.acquiring.add(projectPath);
    void (async () => {
      try {
        await this.lease(projectPath);
        if (!this.stillWanted(projectPath)) {
          await this.release(projectPath);
        }
      } catch {
        // The stream projection explains why; the next edit attempt retries.
      } finally {
        this.acquiring.delete(projectPath);
        this.onAccessChanged(projectPath);
      }
    })();
  }

  /** Returns the current lease, acquiring it first if needed. */
  async lease(projectPath: string): Promise<LockGrant> {
    if (!this.accepting()) {
      throw new Error('Workspace session is closed.');
    }
    const existing = this.leases.get(projectPath);
    if (existing) {
      return existing.grant;
    }
    const grant = await this.api.acquire(new DocumentRef(this.projectId, projectPath));
    await this.adoptUnlessClosed(projectPath, grant);
    return grant;
  }

  /** Takes a foreign lock the user explicitly chose to override. */
  async takeover(projectPath: string, expectedGeneration: string): Promise<LockGrant> {
    if (!this.accepting()) {
      throw new Error('Workspace session is closed.');
    }
    const grant = await this.api.takeover(new DocumentRef(this.projectId, projectPath), expectedGeneration);
    await this.adoptUnlessClosed(projectPath, grant);
    return grant;
  }

  async release(projectPath: string): Promise<void> {
    const lease = this.leases.get(projectPath);
    if (!lease) {
      return;
    }
    this.leases.delete(projectPath);
    this.cancelLeaseTimer(lease);
    this.onAccessChanged(projectPath);
    try {
      await this.api.release(new DocumentRef(this.projectId, projectPath), lease.grant.generation);
    } catch {
      // If release fails, the platform expires the lease on its own.
    }
  }

  async releaseAll(): Promise<void> {
    const paths = Array.from(this.leases.keys());
    for (const path of paths) {
      await this.release(path);
    }
  }

  onLocks(locks: Record<string, LockProjection>): void {
    this.projection = locks;
    const lost: string[] = [];
    for (const [path, lease] of this.leases.entries()) {
      const lock = locks[path];
      if (
        lock &&
        lock.state === 'held' &&
        (lock.owner_relation !== 'this_client' || lock.lock_generation !== lease.grant.generation)
      ) {
        lost.push(path);
      }
    }
    for (const path of lost) {
      this.drop(path);
    }
    const notified = new Set<string>([...Object.keys(locks), ...lost]);
    for (const path of notified) {
      this.onAccessChanged(path);
    }
  }

  /** Without a live stream, foreign locks are unknown, while held leases remain valid. */
  onStreamDown(): void {
    this.projection = null;
    for (const path of Array.from(this.leases.keys())) {
      this.onAccessChanged(path);
    }
  }

  /** Forgets every lease without calling the platform (for example after session expiry). */
  dropAll(): void {
    const entries = Array.from(this.leases.entries());
    this.leases.clear();
    for (const [path, lease] of entries) {
      this.cancelLeaseTimer(lease);
      this.onAccessChanged(path);
    }
  }

  drop(projectPath: string): void {
    const lease = this.leases.get(projectPath);
    if (lease) {
      this.leases.delete(projectPath);
      this.cancelLeaseTimer(lease);
    }
    this.onAccessChanged(projectPath);
  }

  /**
   * The workspace can close while the platform grants a lease. Shutdown cannot release a lease it does not
   * hold yet, so give the lease back here. Otherwise, the file stays locked until the lease expires.
   */
  private async adoptUnlessClosed(projectPath: string, grant: LockGrant): Promise<void> {
    if (this.accepting()) {
      this.adopt(projectPath, grant);
      return;
    }
    try {
      await this.api.release(new DocumentRef(this.projectId, projectPath), grant.generation);
    } catch {
      // If release fails, the platform expires the lease on its own.
    }
    throw new Error('Workspace session is closed.');
  }

  private adopt(projectPath: string, grant: LockGrant): void {
    const previous = this.leases.get(projectPath);
    if (previous) {
      this.cancelLeaseTimer(previous);
    }
    const lease: Lease = { grant, timer: null, cancelled: false };
    this.leases.set(projectPath, lease);
    this.scheduleHeartbeat(projectPath, lease);
    this.onAccessChanged(projectPath);
  }

  private scheduleHeartbeat(projectPath: string, lease: Lease): void {
    if (lease.cancelled || !this.accepting()) {
      return;
    }
    lease.timer = setTimeout(async () => {
      lease.timer = null;
      if (lease.cancelled || this.leases.get(projectPath) !== lease || !this.accepting()) {
        return;
      }
      try {
        const renewed = await this.api.heartbeat(new DocumentRef(this.projectId, projectPath), lease.grant.generation);
        if (!lease.cancelled && this.leases.get(projectPath) === lease) {
          lease.grant = renewed;
          this.scheduleHeartbeat(projectPath, lease);
        }
      } catch (error) {
        if (isLockLoss(error)) {
          if (this.leases.get(projectPath) === lease) {
            this.leases.delete(projectPath);
            lease.cancelled = true;
            this.onAccessChanged(projectPath);
          }
          return;
        }
        // Transient failure: keep the cadence; the lease outlives missed renewals.
        if (!lease.cancelled && this.leases.get(projectPath) === lease) {
          this.scheduleHeartbeat(projectPath, lease);
        }
      }
    }, lease.grant.renewAfterSeconds * 1_000);
    lease.timer.unref?.();
  }

  private cancelLeaseTimer(lease: Lease): void {
    lease.cancelled = true;
    if (lease.timer) {
      clearTimeout(lease.timer);
      lease.timer = null;
    }
  }
}
