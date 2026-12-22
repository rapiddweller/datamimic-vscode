// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type { Writable } from 'node:stream';
import {
  type AuthSessionContext,
  type PlatformSessionFence,
  type PlatformTransport,
  type ProjectRef,
  isAuthContextValid,
} from '../platform/index.js';
import type { EditorSavePort, SyncIssue, WorkspaceFlushPort } from '../workspace/index.js';
import {
  GenerationApi,
  type GenerationTaskPage,
  MAX_COMMENT_LENGTH,
  type TaskArtifact,
  type TaskComment,
  type TaskType,
} from './generationApi.js';
import type { OperateResponse } from './operateRequest.js';
import {
  GenerationRunRegistry,
  type ObserveRunOptions,
  type ObservedGenerationRun,
  type RunRef,
} from './runRegistry.js';
import {
  type StartGenerationDecision,
  type StartGenerationResult,
  startGeneration,
} from './startGeneration.js';

export interface CreateGenerationServiceOptions {
  readonly transport: Pick<PlatformTransport, 'http' | 'currentContext'>;
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
}

export interface GenerationStartOptions {
  readonly workspace: WorkspaceFlushPort;
  readonly auth: AuthSessionContext;
  readonly taskType: TaskType;
  readonly editorSaver?: EditorSavePort;
  readonly flushTimeoutMs?: number;
  readonly confirmOverride?: (issues: readonly SyncIssue[]) => Promise<StartGenerationDecision>;
  readonly onStage?: (stage: 'flushing' | 'dispatching') => void;
}

export function createGenerationService(options: CreateGenerationServiceOptions): GenerationService {
  return new GenerationService(options);
}

/**
 * Typed Generation module facade owning run observation, start workflow, history, comments,
 * artifact metadata/downloads, and Operate calls. Every operation binds strictly to the caller's
 * original [ProjectRef] / [RunRef] and [AuthSessionContext] rather than an active workspace global.
 */
export class GenerationService {
  readonly #api: GenerationApi;
  readonly #runs: GenerationRunRegistry;
  readonly #currentAuthContext: () => AuthSessionContext | null;

  constructor(options: CreateGenerationServiceOptions) {
    this.#api = new GenerationApi(options.transport.http);
    this.#runs = new GenerationRunRegistry({
      api: this.#api,
      pollIntervalMs: options.pollIntervalMs,
      now: options.now,
    });
    this.#currentAuthContext = () => options.transport.currentContext();
  }

  /** Number of active observed runs managed by this service instance. */
  get activeObservedRunCount(): number {
    return this.#runs.activeCount;
  }

  /** Starts a generation run using the shared flush -> confirm -> dispatch workflow. */
  async start(options: GenerationStartOptions): Promise<StartGenerationResult> {
    return startGeneration({
      workspace: options.workspace,
      auth: options.auth,
      taskType: options.taskType,
      api: this.#api,
      runs: this.#runs,
      currentAuthContext: this.#currentAuthContext,
      editorSaver: options.editorSaver,
      flushTimeoutMs: options.flushTimeoutMs,
      confirmOverride: options.confirmOverride,
      onStage: options.onStage,
    });
  }

  /** Returns the shared observation handle for [ref], verifying its auth context is still active. */
  observe(ref: RunRef, options?: ObserveRunOptions): ObservedGenerationRun {
    this.#assertAuthCurrent(ref.auth);
    return this.#runs.observe(ref, options);
  }

  /** Loads one page of generation task history for the bound project and session. */
  async history(project: ProjectRef, auth: AuthSessionContext, page: number): Promise<GenerationTaskPage> {
    this.#assertAuthCurrent(auth);
    if (!project.origin.equals(auth.origin)) {
      throw new Error('Project origin does not match the active authenticated session.');
    }
    return this.#api.boundTo(auth.origin).history(project.projectId, page);
  }

  /** Requests a platform stop for the task bound to [ref]. */
  async stop(ref: RunRef): Promise<void> {
    this.#assertAuthCurrent(ref.auth);
    await this.#api.boundTo(ref.auth.origin).stop(ref.taskId);
  }

  /** Updates or clears the task comment bound to [ref], validating length and original session context. */
  async updateComment(ref: RunRef, comment: string): Promise<TaskComment> {
    this.#assertAuthCurrent(ref.auth);
    const trimmed = comment.trim();
    if (Array.from(trimmed).length > MAX_COMMENT_LENGTH) {
      throw new Error(`Comment must be at most ${MAX_COMMENT_LENGTH} characters.`);
    }
    return this.#api.boundTo(ref.auth.origin).updateComment(ref.project.projectId, ref.taskId, trimmed);
  }

  /** Lists validated artifact metadata for the run bound to [ref]. */
  async artifacts(ref: RunRef): Promise<TaskArtifact[]> {
    this.#assertAuthCurrent(ref.auth);
    return this.#api.boundTo(ref.auth.origin).artifacts(ref.project.projectId, ref.taskId);
  }

  /** Streams one artifact for [ref] into [output], preserving the platform session publication fence. */
  async downloadArtifact(
    ref: RunRef,
    artifactPath: string,
    output: Writable,
    keepGoing: () => boolean = () => true,
  ): Promise<PlatformSessionFence> {
    this.#assertAuthCurrent(ref.auth);
    return this.#api.boundTo(ref.auth.origin).downloadArtifact(
      ref.project.projectId,
      ref.taskId,
      artifactPath,
      output,
      keepGoing,
    );
  }

  /** Streams all artifacts as a ZIP archive for [ref] into [output]. */
  async downloadArtifacts(
    ref: RunRef,
    output: Writable,
    keepGoing: () => boolean = () => true,
  ): Promise<PlatformSessionFence> {
    this.#assertAuthCurrent(ref.auth);
    return this.#api.boundTo(ref.auth.origin).downloadArtifacts(
      ref.project.projectId,
      ref.taskId,
      output,
      keepGoing,
    );
  }

  /** Executes an Artifact Operate API request bound strictly to [ref]'s original project and session. */
  async operate(ref: RunRef, targetTask: 'task' | 'latest', body: string): Promise<OperateResponse> {
    this.#assertAuthCurrent(ref.auth);
    const taskSegment = targetTask === 'latest' ? 'latest' : ref.taskId;
    return this.#api.boundTo(ref.auth.origin).operate(ref.project.projectId, taskSegment, body);
  }

  /** Stops all run observations belonging to an invalidated auth epoch (or all when omitted). */
  invalidateSession(epoch?: number): void {
    this.#runs.invalidateSession(epoch);
  }

  dispose(): void {
    this.#runs.dispose();
  }

  #assertAuthCurrent(expected: AuthSessionContext): void {
    if (!isAuthContextValid(expected, this.#currentAuthContext())) {
      throw new Error('This generation run belongs to a previous session. Reopen it after signing in.');
    }
  }
}
