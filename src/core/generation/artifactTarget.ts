// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as path from 'node:path';
import { isValidArtifactPath } from './generationApi.js';

/**
 * Resolves the target file path for [artifactPath] inside [folder] without touching disk.
 * Rejects invalid paths, directory collisions, and symbolic links escaping [folder].
 */
export function artifactTarget(folder: string, artifactPath: string): string {
  if (!isValidArtifactPath(artifactPath)) {
    throw new Error('The artifact path is not valid.');
  }
  const root = path.resolve(folder);
  const target = path.resolve(root, ...artifactPath.split('/'));
  requireInside(root, path.dirname(target));
  try {
    const stat = fs.lstatSync(target);
    if (stat.isDirectory()) {
      throw new Error(`${target} is a folder.`);
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`${target} is a symbolic link.`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  return target;
}

/** Resolves the save target, returning null if it already exists and [confirmReplace] declines. */
export async function artifactSaveTarget(
  folder: string,
  artifactPath: string,
  confirmReplace: (targetPath: string) => Promise<boolean> | boolean,
): Promise<string | null> {
  const target = artifactTarget(folder, artifactPath);
  if (fs.existsSync(target)) {
    const ok = await confirmReplace(target);
    if (!ok) {
      return null;
    }
  }
  return target;
}

/** Verifies that [directory] (or its nearest existing ancestor) resolves inside [root] after following symlinks. */
export function requireInside(root: string, directory: string): void {
  const realRoot = fs.realpathSync(root);
  let existing = path.resolve(directory);
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) {
      break;
    }
    existing = parent;
  }
  const realExisting = fs.realpathSync(existing);
  const rel = path.relative(realRoot, realExisting);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`${directory} is outside the chosen folder.`);
  }
}
