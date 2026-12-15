// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type { FileBase } from './projectFolder.js';

export enum SyncStep {
  DOWNLOAD = 'DOWNLOAD',
  UPLOAD = 'UPLOAD',
  /** Present on both sides with no common base: equal content is adopted, different content becomes a conflict. */
  COMPARE = 'COMPARE',
  DELETE_LOCAL = 'DELETE_LOCAL',
  /** Deleted outside the IDE: reported to the user and never deleted on the platform without confirmation. */
  MISSING_LOCALLY = 'MISSING_LOCALLY',
  CONFLICT = 'CONFLICT',
  FORGET = 'FORGET',
}

/**
 * Three-way comparison of every path using recorded [bases], local SHA-256 digests, and platform ETags.
 * Read-only platform files always follow the platform. Unchanged paths are omitted.
 */
export function reconcile(
  bases: Map<string, FileBase>,
  local: Map<string, string>,
  remote: Map<string, string>,
  readOnly: Set<string>,
): Map<string, SyncStep> {
  const allPaths = new Set<string>([...bases.keys(), ...local.keys(), ...remote.keys()]);
  const result = new Map<string, SyncStep>();
  for (const projectPath of allPaths) {
    const decision = computeStep(
      bases.get(projectPath),
      local.get(projectPath),
      remote.get(projectPath),
      readOnly.has(projectPath),
    );
    if (decision !== null) {
      result.set(projectPath, decision);
    }
  }
  return result;
}

function computeStep(
  base: FileBase | undefined,
  localSha: string | undefined,
  remoteEtag: string | undefined,
  readOnly: boolean,
): SyncStep | null {
  if (!base) {
    if (localSha === undefined) {
      return remoteEtag === undefined ? null : SyncStep.DOWNLOAD;
    }
    if (remoteEtag === undefined) {
      return SyncStep.UPLOAD;
    }
    return readOnly ? SyncStep.DOWNLOAD : SyncStep.COMPARE;
  }
  const localChanged = localSha !== undefined && localSha !== base.sha256;
  const remoteChanged = remoteEtag !== undefined && remoteEtag !== base.etag;
  if (localSha === undefined && remoteEtag === undefined) {
    return SyncStep.FORGET;
  }
  if (localSha === undefined) {
    return readOnly ? SyncStep.DOWNLOAD : SyncStep.MISSING_LOCALLY;
  }
  if (remoteEtag === undefined) {
    return localChanged ? SyncStep.CONFLICT : SyncStep.DELETE_LOCAL;
  }
  if (readOnly) {
    return localChanged || remoteChanged ? SyncStep.DOWNLOAD : null;
  }
  if (localChanged && remoteChanged) {
    return SyncStep.CONFLICT;
  }
  if (localChanged) {
    return SyncStep.UPLOAD;
  }
  if (remoteChanged) {
    return SyncStep.DOWNLOAD;
  }
  return null;
}
