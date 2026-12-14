// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Checks whether a local OS process with [pid] is currently alive. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Replaces [target] atomically via a temporary file inside [tempDir], applying [mode] when specified. */
export function writeAtomically(
  target: string,
  bytes: Uint8Array | string,
  tempDir: string,
  mode?: number,
): void {
  fs.mkdirSync(tempDir, { recursive: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = path.join(tempDir, `.write-${randomUUID()}.tmp`);
  try {
    if (typeof bytes === 'string') {
      fs.writeFileSync(temp, bytes, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8');
    } else {
      fs.writeFileSync(temp, bytes, mode !== undefined ? { mode } : undefined);
    }
    if (mode !== undefined) {
      try {
        fs.chmodSync(temp, mode);
      } catch {
        // Ignore on filesystems without POSIX permissions.
      }
    }
    fs.renameSync(temp, target);
  } finally {
    safeUnlink(temp);
  }
}

export function safeUnlink(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Ignore cleanup errors.
  }
}

export function safeRmdir(dirPath: string): void {
  try {
    fs.rmdirSync(dirPath);
  } catch {
    // Only remove empty directories.
  }
}
