// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type { Writable } from 'node:stream';
import { AsyncMutex } from '../asyncUtils.js';
import type { PlatformSessionFence } from '../platform/index.js';
import {
  type GenerationApi,
  type PreviewContent,
  type TaskArtifact,
  type TaskStatus,
  isTerminalStatus,
} from './generationApi.js';

export interface GenerationSnapshot {
  readonly taskId: string;
  readonly status: TaskStatus | null;
  readonly unavailable: boolean;
  readonly elapsedMillis: number;
  readonly log: string;
  readonly logCompleted: boolean;
  readonly previews: readonly PreviewContent[];
  readonly previewsLoaded: boolean;
  readonly statusError: Error | null;
  readonly logError: Error | null;
  readonly previewError: Error | null;
  readonly active: boolean;
  readonly needsRefresh: boolean;
}

/** Read-only observer for one platform generation task. Closing it never cancels the platform task. */
export class GenerationRun {
  private readonly refreshLock = new AsyncMutex();
  private closed = false;
  private status: TaskStatus | null = null;
  private unavailable = false;
  private log = '';
  private logCompleted = false;
  private previews: PreviewContent[] = [];
  private previewsLoaded = false;
  private finishedAt: number | null = null;
  private awaitingVisibility = false;

  constructor(
    private readonly api: GenerationApi,
    public readonly projectId: string,
    public readonly taskId: string,
    private readonly startedAt: number = Date.now(),
    private readonly now: () => number = () => Date.now(),
  ) {}

  awaitVisibility(): void {
    this.awaitingVisibility = true;
  }

  async refresh(): Promise<GenerationSnapshot> {
    return this.refreshLock.runExclusive(async () => {
      if (this.closed) {
        throw new Error('The generation view is closed.');
      }
      let statusError: Error | null = null;
      let logError: Error | null = null;
      let previewError: Error | null = null;

      try {
        const observation = await this.api.observe(this.projectId, this.taskId);
        switch (observation.kind) {
          case 'known':
            this.status = observation.status;
            this.unavailable = false;
            this.awaitingVisibility = false;
            if (isTerminalStatus(observation.status) && this.finishedAt === null) {
              this.finishedAt = this.now();
            }
            break;
          case 'unknown':
            this.status = 'UNKNOWN';
            this.unavailable = false;
            this.awaitingVisibility = false;
            break;
          case 'unavailable':
            this.status = null;
            this.unavailable = !this.awaitingVisibility;
            break;
        }
      } catch (error) {
        statusError = error instanceof Error ? error : new Error(String(error));
      }

      if (!this.unavailable && this.status !== null && !this.logCompleted) {
        try {
          const result = await this.api.logs(this.projectId, this.taskId);
          this.log = result.content;
          this.logCompleted = result.completed;
        } catch (error) {
          logError = error instanceof Error ? error : new Error(String(error));
        }
      }

      if (!this.unavailable && isTerminalStatus(this.status) && !this.previewsLoaded) {
        try {
          this.previews = await this.api.previews(this.projectId, this.taskId);
          this.previewsLoaded = true;
        } catch (error) {
          previewError = error instanceof Error ? error : new Error(String(error));
        }
      }

      const active = !this.unavailable && !isTerminalStatus(this.status);
      const needsRefresh = !this.unavailable && (active || !this.logCompleted);
      return {
        taskId: this.taskId,
        status: this.status,
        unavailable: this.unavailable,
        elapsedMillis: (this.finishedAt ?? this.now()) - this.startedAt,
        log: this.log,
        logCompleted: this.logCompleted,
        previews: this.previews,
        previewsLoaded: this.previewsLoaded,
        statusError,
        logError,
        previewError,
        active,
        needsRefresh,
      };
    });
  }

  async stop(): Promise<void> {
    await this.api.stop(this.taskId);
  }

  async artifacts(): Promise<TaskArtifact[]> {
    return this.api.artifacts(this.projectId, this.taskId);
  }

  async downloadArtifact(
    artifactPath: string,
    output: Writable,
    keepGoing: () => boolean = () => true,
  ): Promise<PlatformSessionFence> {
    return this.api.downloadArtifact(this.projectId, this.taskId, artifactPath, output, keepGoing);
  }

  async downloadArtifacts(
    output: Writable,
    keepGoing: () => boolean = () => true,
  ): Promise<PlatformSessionFence> {
    return this.api.downloadArtifacts(this.projectId, this.taskId, output, keepGoing);
  }

  close(): void {
    this.closed = true;
  }
}
