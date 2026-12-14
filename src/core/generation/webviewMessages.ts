// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { isValidArtifactPath } from './generationApi.js';
import type { NotMatchedAction, OperateRow } from './operateRequest.js';

export type GenerationPanelMessage =
  | { readonly type: 'refresh' }
  | { readonly type: 'stop' }
  | { readonly type: 'draftChanged'; readonly text: string }
  | { readonly type: 'saveComment'; readonly text: string }
  | { readonly type: 'saveArtifact'; readonly artifactPath: string; readonly openAfter: boolean }
  | { readonly type: 'downloadAll' }
  | { readonly type: 'operate'; readonly artifactPath: string };

export type OperatePanelMessage =
  | {
      readonly type: 'buildCommand';
      readonly rowIndex: number;
      readonly opName: string;
      readonly opPath: string;
      readonly opValue: string;
    }
  | {
      readonly type: 'preview' | 'copyCurl' | 'saveBody' | 'runNow';
      readonly taskRef: string;
      readonly action: NotMatchedAction;
      readonly rows: readonly OperateRow[];
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validates an untrusted message from the Generation detail webview; returns null when malformed. */
export function decodeGenerationPanelMessage(raw: unknown): GenerationPanelMessage | null {
  if (!isRecord(raw) || typeof raw.type !== 'string') {
    return null;
  }
  switch (raw.type) {
    case 'refresh':
    case 'stop':
    case 'downloadAll':
      return { type: raw.type };
    case 'draftChanged':
    case 'saveComment':
      if (typeof raw.text !== 'string') {
        return null;
      }
      return { type: raw.type, text: raw.text };
    case 'saveArtifact':
      if (
        typeof raw.artifactPath !== 'string' ||
        !isValidArtifactPath(raw.artifactPath) ||
        typeof raw.openAfter !== 'boolean'
      ) {
        return null;
      }
      return { type: 'saveArtifact', artifactPath: raw.artifactPath, openAfter: raw.openAfter };
    case 'operate':
      if (typeof raw.artifactPath !== 'string' || !isValidArtifactPath(raw.artifactPath)) {
        return null;
      }
      return { type: 'operate', artifactPath: raw.artifactPath };
    default:
      return null;
  }
}

/** Validates an untrusted message from the Artifact Operate webview; returns null when malformed. */
export function decodeOperatePanelMessage(raw: unknown): OperatePanelMessage | null {
  if (!isRecord(raw) || typeof raw.type !== 'string') {
    return null;
  }
  if (raw.type === 'buildCommand') {
    if (
      typeof raw.opName !== 'string' ||
      typeof raw.opPath !== 'string' ||
      typeof raw.opValue !== 'string' ||
      typeof raw.rowIndex !== 'number' ||
      !Number.isInteger(raw.rowIndex) ||
      raw.rowIndex < 0
    ) {
      return null;
    }
    return {
      type: 'buildCommand',
      rowIndex: raw.rowIndex,
      opName: raw.opName,
      opPath: raw.opPath,
      opValue: raw.opValue,
    };
  }
  if (raw.type !== 'preview' && raw.type !== 'copyCurl' && raw.type !== 'saveBody' && raw.type !== 'runNow') {
    return null;
  }
  if (typeof raw.taskRef !== 'string') {
    return null;
  }
  if (raw.action !== 'warn' && raw.action !== 'error') {
    return null;
  }
  if (!Array.isArray(raw.rows)) {
    return null;
  }
  const rows: OperateRow[] = [];
  for (const item of raw.rows) {
    if (!isRecord(item) || typeof item.id !== 'string' || !Array.isArray(item.operations)) {
      return null;
    }
    const operations: string[] = [];
    for (const op of item.operations) {
      if (typeof op !== 'string') {
        return null;
      }
      operations.push(op);
    }
    rows.push({ id: item.id, operations });
  }
  return {
    type: raw.type,
    taskRef: raw.taskRef,
    action: raw.action,
    rows,
  };
}
