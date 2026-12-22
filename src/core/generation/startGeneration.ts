// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { type AuthSessionContext, isAuthContextValid } from '../platform/index.js';
import type { EditorSavePort, SyncIssue, WorkspaceFlushPort } from '../workspace/index.js';
import type { GenerationApi, TaskType } from './generationApi.js';
import {
  type GenerationRunRegistry,
  type ObservedGenerationRun,
  type RunRef,
} from './runRegistry.js';

export type StartGenerationDecision = 'proceed' | 'cancel';

export interface StartGenerationInput {
  readonly workspace: WorkspaceFlushPort;
  readonly auth: AuthSessionContext;
  readonly taskType: TaskType;
  readonly api: GenerationApi;
  readonly runs: GenerationRunRegistry;
  readonly currentAuthContext: () => AuthSessionContext | null;
  readonly editorSaver?: EditorSavePort;
  readonly flushTimeoutMs?: number;
  readonly confirmOverride?: (issues: readonly SyncIssue[]) => Promise<StartGenerationDecision>;
  readonly onStage?: (stage: 'flushing' | 'dispatching') => void;
}

export type StartGenerationResult =
  | {
      readonly kind: 'started';
      readonly run: ObservedGenerationRun;
      readonly ref: RunRef;
      readonly taskId: string;
    }
  /** The platform accepted the run, but the sign-in ended before it could be observed. Do not dispatch again. */
  | { readonly kind: 'startedUnobserved'; readonly taskId: string; readonly reason: string }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'blocked'; readonly issues: readonly SyncIssue[]; readonly overridable: boolean };

/** Reports whether the user may explicitly override these flush issues with "Generate Anyway". */
export function areIssuesOverridable(issues: readonly SyncIssue[]): boolean {
  return issues.length > 0 && !issues.some((issue) => issue.kind === 'staleContext');
}

/** Formats sync blockers into concise human-readable lines for UI prompts and terminal logs. */
export function describeSyncIssues(issues: readonly SyncIssue[]): string[] {
  const lines: string[] = [];
  for (const issue of issues) {
    switch (issue.kind) {
      case 'saveFailed':
        lines.push(issue.path ? `${issue.path}: could not save (${issue.reason})` : `Could not save: ${issue.reason}`);
        break;
      case 'conflict':
        lines.push(`${issue.path}: sync conflict`);
        break;
      case 'uploadFailed':
        lines.push(`${issue.path}: upload failed (${issue.message})`);
        break;
      case 'uploadPending':
        lines.push(`${issue.path}: upload did not finish in time`);
        break;
      case 'syncFailed':
        lines.push(`Sync failed: ${issue.message}`);
        break;
      case 'timeout':
        // Individual pending paths are already listed above; add summary only if none were listed.
        if (issue.paths.length > 0 && !issues.some((i) => i.kind === 'uploadPending')) {
          lines.push(`Upload timed out: ${issue.paths.join(', ')}`);
        }
        break;
      case 'staleContext':
        lines.push(issue.reason);
        break;
    }
  }
  return lines;
}

/**
 * Shared generation start workflow for both commands and native VS Code Tasks.
 * Flushes dirty saves and pending uploads first, refuses stale context, allows explicit user override
 * only for overridable sync issues, and dispatches once against the bound origin and project.
 */
export async function startGeneration(input: StartGenerationInput): Promise<StartGenerationResult> {
  if (!isAuthContextValid(input.auth, input.currentAuthContext(), input.workspace.project)) {
    return {
      kind: 'blocked',
      issues: [{ kind: 'staleContext', reason: 'Session changed before starting generation.' }],
      overridable: false,
    };
  }

  input.onStage?.('flushing');
  const flushResult = await input.workspace.flush({
    editorSaver: input.editorSaver,
    timeoutMs: input.flushTimeoutMs,
  });

  if (flushResult.kind === 'blocked') {
    const overridable = areIssuesOverridable(flushResult.issues);
    if (!overridable || !input.confirmOverride) {
      return { kind: 'blocked', issues: flushResult.issues, overridable };
    }
    const decision = await input.confirmOverride(flushResult.issues);
    if (decision !== 'proceed') {
      return { kind: 'cancelled' };
    }
  }

  // Re-check auth context after async flush/prompt so a logout or switch never dispatches against stale state.
  if (!isAuthContextValid(input.auth, input.currentAuthContext(), input.workspace.project)) {
    return {
      kind: 'blocked',
      issues: [{ kind: 'staleContext', reason: 'Session changed between flush and dispatch.' }],
      overridable: false,
    };
  }

  input.onStage?.('dispatching');
  const boundApi = input.api.forContext(input.auth);
  const startedAt = Date.now();
  const dispatch = await boundApi.dispatch(input.workspace.project.projectId, input.taskType);
  if (!isAuthContextValid(input.auth, input.currentAuthContext(), input.workspace.project)) {
    return {
      kind: 'startedUnobserved',
      taskId: dispatch.taskId,
      reason:
        `Generation run ${dispatch.taskId} started, but your DATAMIMIC session changed. ` +
        'It continues on the platform and is not shown here. Do not start it again.',
    };
  }
  const ref: RunRef = {
    project: input.workspace.project,
    taskId: dispatch.taskId,
    auth: input.auth,
  };
  const run = input.runs.observe(ref, { startedAt, awaitVisibility: true });
  return { kind: 'started', run, ref, taskId: dispatch.taskId };
}
