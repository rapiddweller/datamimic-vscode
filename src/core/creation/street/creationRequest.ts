// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type { UploadFileType } from '../../workspace/uploadTaskApi.js';

export type CreationRequest =
  | {
      readonly kind: 'fromTemplate';
      readonly dir: string;
      readonly name: string;
      readonly extension: string;
    }
  | {
      readonly kind: 'fromUpload';
      readonly dir: string;
      readonly name: string;
      readonly source: string;
      readonly type: UploadFileType;
      readonly customFields: Record<string, unknown>;
      readonly targets: readonly string[];
      readonly folders: readonly string[];
    };

/** The project paths that a creation request creates on the platform. */
export function targetPaths(request: CreationRequest): readonly string[] {
  return request.kind === 'fromTemplate'
    ? [projectPath(request.dir, `${request.name}${request.extension}`)]
    : request.targets;
}

/** Joins [dir] and [fileName] into a project-relative POSIX path without a leading slash. */
export function projectPath(dir: string, fileName: string): string {
  return dir ? `${dir}/${fileName}` : fileName;
}

/** Basic file name validation; the platform owns all other name rules and reports them directly. */
export function nameProblem(name: string): string | null {
  if (!name.trim()) {
    return 'Enter a file name.';
  }
  if (name.includes('/') || name.includes('\\')) {
    return 'Enter a name without a slash. The folder is set separately.';
  }
  return null;
}
