// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type { AuthSessionContext, ProjectRef } from '../platform/index.js';
import type { GenerationApi } from './generationApi.js';
import { GenerationRun, type GenerationSnapshot } from './generationRun.js';

/** Bound identity for one generation task in a specific project and authenticated session. */
export interface RunRef {
  readonly project: ProjectRef;
  readonly taskId: string;
  readonly auth: AuthSessionContext;
}

/** Stable key distinguishing the same task ID across different origins and projects. */
export function runRefKey(ref: Pick<RunRef, 'project' | 'taskId'>): string {
  return `${ref.project.origin.value}::${ref.project.projectId}::${ref.taskId}`;
}

export type GenerationSnapshotListener = (snapshot: GenerationSnapshot) => void;

/** Called once when local observation ends before the consumer unsubscribes (session end or shutdown). */
export type ObservationEndedListener = () => void;

/** Public observation handle shared by terminal tasks, panels, and other views. */
export interface ObservedGenerationRun {
  readonly ref: RunRef;
  readonly projectId: string;
  readonly taskId: string;
  readonly latest: GenerationSnapshot | null;
  /**
   * Adds an independent consumer. The returned function releases only this subscription.
   * [onEnded] runs when the observation closes for another reason. It never means that the task succeeded.
   */
  subscribe(listener: GenerationSnapshotListener, onEnded?: ObservationEndedListener): () => void;
  refreshNow(): Promise<GenerationSnapshot>;
}

export interface ObserveRunOptions {
  readonly startedAt?: number;
  readonly awaitVisibility?: boolean;
}

export interface GenerationRunRegistryOptions {
  readonly api: GenerationApi;
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
}

interface Subscription {
  readonly listener: GenerationSnapshotListener;
  readonly onEnded: ObservationEndedListener | undefined;
}

class RunEntry {
  readonly #subscribers = new Set<Subscription>();
  #timer: ReturnType<typeof setTimeout> | null = null;
  #inFlightRefresh: Promise<GenerationSnapshot> | null = null;
  #currentSnapshot: GenerationSnapshot | null = null;
  #disposed = false;
  readonly #run: GenerationRun;
  readonly #pollIntervalMs: number;
  readonly #onEmpty: (entry: RunEntry) => void;

  public readonly key: string;
  public readonly ref: RunRef;
  public readonly handle: ObservedGenerationRun;

  constructor(
    key: string,
    ref: RunRef,
    run: GenerationRun,
    pollIntervalMs: number,
    onEmpty: (entry: RunEntry) => void,
  ) {
    this.key = key;
    this.ref = Object.freeze({ ...ref });
    this.#run = run;
    this.#pollIntervalMs = pollIntervalMs;
    this.#onEmpty = onEmpty;

    const entry = this;
    this.handle = Object.freeze({
      ref: this.ref,
      projectId: this.ref.project.projectId,
      taskId: this.ref.taskId,
      get latest(): GenerationSnapshot | null {
        return entry.#currentSnapshot;
      },
      subscribe: (listener: GenerationSnapshotListener, onEnded?: ObservationEndedListener) => entry.subscribe(listener, onEnded),
      refreshNow: () => entry.refreshNow(),
    });
  }

  subscribe(listener: GenerationSnapshotListener, onEnded?: ObservationEndedListener): () => void {
    if (this.#disposed) {
      notifyEnded(onEnded);
      return () => {};
    }
    const wasEmpty = this.#subscribers.size === 0;
    const subscription: Subscription = { listener, onEnded };
    this.#subscribers.add(subscription);

    if (this.#currentSnapshot) {
      try {
        listener(this.#currentSnapshot);
      } catch {
        // Isolate subscriber errors.
      }
    }

    if (wasEmpty) {
      void this.refreshNow().catch(() => {
        // Snapshot errors are surfaced on the snapshot itself or entry was disposed.
      });
    } else if (this.#currentSnapshot?.needsRefresh && !this.#timer && !this.#inFlightRefresh) {
      this.#scheduleNextPoll();
    }

    let unsubscribed = false;
    return () => {
      if (unsubscribed) {
        return;
      }
      unsubscribed = true;
      this.#subscribers.delete(subscription);
      if (this.#subscribers.size === 0 && !this.#disposed) {
        this.dispose();
        this.#onEmpty(this);
      }
    };
  }

  refreshNow(): Promise<GenerationSnapshot> {
    if (this.#disposed) {
      return Promise.reject(new Error('The generation observation is closed.'));
    }
    if (this.#endIfSignInEnded()) {
      return Promise.reject(new Error('The generation observation is closed.'));
    }
    if (this.#inFlightRefresh) {
      return this.#inFlightRefresh;
    }
    this.#clearTimer();

    const task = this.#run
      .refresh()
      .then((rawSnapshot) => {
        const snapshot = Object.freeze(rawSnapshot);
        if (this.#disposed || this.#endIfSignInEnded()) {
          return snapshot;
        }
        this.#currentSnapshot = snapshot;
        for (const subscription of Array.from(this.#subscribers)) {
          if (!this.#subscribers.has(subscription)) {
            continue;
          }
          try {
            subscription.listener(snapshot);
          } catch {
            // Isolate subscriber errors.
          }
        }
        if (snapshot.needsRefresh && this.#subscribers.size > 0 && !this.#disposed) {
          this.#scheduleNextPoll();
        }
        return snapshot;
      })
      .finally(() => {
        if (this.#inFlightRefresh === task) {
          this.#inFlightRefresh = null;
        }
      });

    this.#inFlightRefresh = task;
    return task;
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#clearTimer();
    const remaining = Array.from(this.#subscribers);
    this.#subscribers.clear();
    this.#run.close();
    for (const subscription of remaining) {
      notifyEnded(subscription.onEnded);
    }
  }

  /** A run belongs to one sign-in. A token refresh keeps it; sign-out, expiry, and a new sign-in end it. */
  #endIfSignInEnded(): boolean {
    if (this.ref.auth.isCurrent()) {
      return false;
    }
    this.dispose();
    this.#onEmpty(this);
    return true;
  }

  #scheduleNextPoll(): void {
    if (this.#disposed || this.#timer || this.#subscribers.size === 0) {
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (this.#disposed || this.#subscribers.size === 0) {
        return;
      }
      void this.refreshNow().catch(() => {
        // Entry disposed during poll.
      });
    }, this.#pollIntervalMs);
    this.#timer.unref?.();
  }

  #clearTimer(): void {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }
}

function notifyEnded(onEnded: ObservationEndedListener | undefined): void {
  if (!onEnded) {
    return;
  }
  try {
    onEnded();
  } catch {
    // Isolate subscriber errors.
  }
}

/**
 * Internal owner for generation run observation lifecycles.
 * Private to `src/core/generation/`; accessed externally only through `GenerationService`.
 */
export class GenerationRunRegistry {
  readonly #entries = new Map<string, RunEntry>();
  readonly #api: GenerationApi;
  readonly #pollIntervalMs: number;
  readonly #now: () => number;

  constructor(options: GenerationRunRegistryOptions) {
    this.#api = options.api;
    this.#pollIntervalMs = options.pollIntervalMs ?? 2_000;
    this.#now = options.now ?? (() => Date.now());
  }

  /** Returns the shared observation handle for [ref], reusing an active entry when the auth epoch matches. */
  observe(ref: RunRef, options: ObserveRunOptions = {}): ObservedGenerationRun {
    const key = runRefKey(ref);
    const existing = this.#entries.get(key);
    if (existing && existing.ref.auth.epoch === ref.auth.epoch) {
      return existing.handle;
    }
    if (existing) {
      existing.dispose();
      this.#entries.delete(key);
    }

    const boundApi = this.#api.forContext(ref.auth);
    const run = new GenerationRun(
      boundApi,
      ref.project.projectId,
      ref.taskId,
      options.startedAt ?? this.#now(),
      this.#now,
    );
    if (options.awaitVisibility) {
      run.awaitVisibility();
    }

    const entry = new RunEntry(key, ref, run, this.#pollIntervalMs, (empty) => {
      if (this.#entries.get(key) === empty) {
        this.#entries.delete(key);
      }
    });
    this.#entries.set(key, entry);
    return entry.handle;
  }

  /** Number of currently active observed runs (primarily for diagnostics and tests). */
  get activeCount(): number {
    return this.#entries.size;
  }

  /** Stops all observations belonging to an invalidated auth epoch (or all observations when omitted). */
  invalidateSession(epoch?: number): void {
    for (const [key, entry] of Array.from(this.#entries.entries())) {
      if (epoch === undefined || entry.ref.auth.epoch === epoch) {
        entry.dispose();
        this.#entries.delete(key);
      }
    }
  }

  /** Stops all active run observations and clears all polling timers. */
  dispose(): void {
    this.invalidateSession();
  }
}
