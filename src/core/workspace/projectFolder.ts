// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isProcessAlive, writeAtomically } from '../fsUtils.js';
import { PlatformOrigin } from '../platformHttp.js';
import type { PlatformProject } from '../projectsApi.js';
import { DocumentRef } from './workspaceApi.js';

/** Which platform project a folder mirrors. The folder name is only for people; this is the identity. */
export interface FolderIdentity {
  readonly origin: PlatformOrigin;
  readonly projectId: string;
  readonly projectName: string;
}

interface SerializedFolderIdentity {
  origin: string;
  project_id: string;
  project_name: string;
}

export class FolderClaimError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FolderClaimError';
  }
}

export class FolderInUseError extends FolderClaimError {
  constructor(root: string) {
    super(`${root} is already being synced by another IDE.`);
    this.name = 'FolderInUseError';
  }
}

export class FolderClaimFailedError extends FolderClaimError {
  constructor(root: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Cannot lock ${root} for DATAMIMIC sync: ${detail}`);
    this.name = 'FolderClaimFailedError';
  }
}

/** The platform version a local file was downloaded or uploaded as. */
export interface FileBase {
  readonly etag: string;
  readonly sha256: string;
}

export interface SyncClaim {
  close(): void;
}

const META_DIR = '.datamimic';
const SYNC_LOCK = 'sync.lock';
const LOCAL_ONLY_NAMES = new Set([
  META_DIR,
  '.idea',
  '.git',
  '.junie',
  '.ai',
  '.claude',
  '.cursor',
  '.vscode',
  '.DS_Store',
  '.output.json',
]);
const LOCAL_ONLY_SUFFIXES = ['.iml', '.tmp', '~'];

const claimedLocks = new Set<string>();

/**
 * A local folder that mirrors one platform project. The platform stays the source of truth;
 * extension state lives under `.datamimic/`, which is never synced.
 */
export class ProjectFolder {
  static readonly META_DIR = META_DIR;

  public readonly root: string;
  private readonly metaDir: string;
  public readonly basesFile: string;
  public readonly tempDir: string;
  private readonly identityFile: string;

  constructor(root: string) {
    this.root = path.resolve(root);
    this.metaDir = path.join(this.root, META_DIR);
    this.basesFile = path.join(this.metaDir, 'state.json');
    this.tempDir = path.join(this.metaDir, 'tmp');
    this.identityFile = path.join(this.metaDir, 'workspace.json');
  }

  isProjectFolder(): boolean {
    return this.identity() !== null;
  }

  /** Claims this folder for sync until released; rejects concurrent claims from the same or another live process. */
  claimForSync(): SyncClaim {
    let lockPath: string;
    try {
      fs.mkdirSync(this.metaDir, { recursive: true });
      const metaStat = fs.lstatSync(this.metaDir);
      if (metaStat.isSymbolicLink() || !metaStat.isDirectory()) {
        throw new Error('DATAMIMIC metadata is not a directory.');
      }
      const candidate = path.join(this.metaDir, SYNC_LOCK);
      if (fs.existsSync(candidate)) {
        const lockStat = fs.lstatSync(candidate);
        if (!lockStat.isFile()) {
          throw new Error('DATAMIMIC sync lock is not a regular file.');
        }
      }
      lockPath = path.join(fs.realpathSync(this.metaDir), SYNC_LOCK);
    } catch (error) {
      throw new FolderClaimFailedError(this.root, error);
    }

    if (claimedLocks.has(lockPath)) {
      throw new FolderInUseError(this.root);
    }

    const token = randomUUID();
    const lockPayload = JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString() });

    const acquireFile = (): void => {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, lockPayload, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
    };

    try {
      acquireFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        let holderAlive = true;
        try {
          const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid?: number };
          holderAlive = existing.pid !== undefined && isProcessAlive(existing.pid);
        } catch {
          holderAlive = false;
        }
        if (holderAlive) {
          throw new FolderInUseError(this.root);
        }
        try {
          fs.unlinkSync(lockPath);
          acquireFile();
        } catch (retryError) {
          if ((retryError as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new FolderInUseError(this.root);
          }
          throw new FolderClaimFailedError(this.root, retryError);
        }
      } else {
        throw new FolderClaimFailedError(this.root, error);
      }
    }

    claimedLocks.add(lockPath);
    let released = false;
    return {
      close: () => {
        if (released) {
          return;
        }
        released = true;
        claimedLocks.delete(lockPath);
        try {
          const content = fs.readFileSync(lockPath, 'utf8');
          const parsed = JSON.parse(content) as { token?: string };
          if (parsed.token === token) {
            fs.unlinkSync(lockPath);
          }
        } catch {
          // Best-effort lock removal.
        }
      },
    };
  }

  /** Writes the first identity while the caller owns this folder's sync claim. */
  initializeIdentity(identity: FolderIdentity): void {
    const existing = this.identity();
    if (!existing) {
      if (this.hasIdentityEntry()) {
        throw new Error(`${this.root} has no usable DATAMIMIC identity.`);
      }
      this.writeIdentity(identity);
    } else if (!existing.origin.equals(identity.origin) || existing.projectId !== identity.projectId) {
      throw new Error(`${this.root} belongs to another DATAMIMIC project.`);
    }
  }

  identity(): FolderIdentity | null {
    if (!this.hasSafeIdentityFile()) {
      return null;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.identityFile, 'utf8')) as Partial<SerializedFolderIdentity>;
      if (!parsed.origin || !parsed.project_id || !parsed.project_name) {
        return null;
      }
      return {
        origin: PlatformOrigin.parse(parsed.origin),
        projectId: parsed.project_id,
        projectName: parsed.project_name,
      };
    } catch {
      return null;
    }
  }

  writeIdentity(identity: FolderIdentity): void {
    const serialized: SerializedFolderIdentity = {
      origin: identity.origin.value,
      project_id: identity.projectId,
      project_name: identity.projectName,
    };
    writeAtomically(this.identityFile, Buffer.from(JSON.stringify(serialized, null, 2), 'utf8'), this.metaDir);
  }

  /** Returns the local path for a platform POSIX path, or null when unsafe, through a symlink, or unsynced. */
  resolve(projectPath: string): string | null {
    const segments = projectPath.split('/');
    if (!ProjectFolder.isSynced(projectPath) || !segments.every(DocumentRef.isValidSegment)) {
      return null;
    }
    const target = path.resolve(this.root, ...segments);
    if (!isInsideRoot(this.root, target)) {
      return null;
    }
    // Reject any symlink along the path to prevent escaping outside the project folder.
    let current = this.root;
    for (const segment of segments) {
      current = path.join(current, segment);
      try {
        if (fs.lstatSync(current).isSymbolicLink()) {
          return null;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          return null;
        }
        break;
      }
    }
    return target;
  }

  /** Returns the platform POSIX path of a local file, or null when outside the folder or not synced. */
  pathOf(localFile: string): string | null {
    const normalized = path.resolve(localFile);
    if (!isInsideRoot(this.root, normalized)) {
      return null;
    }
    const rel = path.relative(this.root, normalized);
    if (!rel) {
      return null;
    }
    const segments = rel.split(path.sep);
    const posix = segments.join('/');
    return ProjectFolder.isSynced(posix) && segments.every(DocumentRef.isValidSegment) ? posix : null;
  }

  /** Collects all synced regular local files by platform path; symlinks are never followed. */
  localFiles(): Map<string, string> {
    const files = new Map<string, string>();
    if (!fs.existsSync(this.root)) {
      return files;
    }
    const rootStat = fs.lstatSync(this.root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      return files;
    }

    const walk = (dir: string, relPrefix: string): void => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isSymbolicLink()) {
          continue;
        }
        const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (!ProjectFolder.isSynced(relPath) || !DocumentRef.isValidSegment(entry.name)) {
          continue;
        }
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath, relPath);
        } else if (entry.isFile()) {
          if (this.resolve(relPath) === fullPath) {
            files.set(relPath, fullPath);
          }
        }
      }
    };

    walk(this.root, '');
    return files;
  }

  static isSynced(projectPath: string): boolean {
    const segments = projectPath.split('/');
    if (segments.some((segment) => LOCAL_ONLY_NAMES.has(segment))) {
      return false;
    }
    return !LOCAL_ONLY_SUFFIXES.some((suffix) => projectPath.endsWith(suffix));
  }

  /**
   * Determines the folder under [base] for [project] on [origin].
   * Reuses an existing folder whose persisted identity matches (surviving project renames).
   */
  static locationFor(base: string, origin: PlatformOrigin, project: PlatformProject): string {
    const hostPart = origin.value.includes('://') ? origin.value.slice(origin.value.indexOf('://') + 3) : origin.value;
    const platformDir = path.join(path.resolve(base), safeName(hostPart));
    if (fs.existsSync(platformDir)) {
      const stat = fs.lstatSync(platformDir);
      if (stat.isSymbolicLink()) {
        throw new Error(`DATAMIMIC platform folder must not be a symbolic link: ${platformDir}`);
      }
      if (stat.isDirectory()) {
        const matches: string[] = [];
        for (const entry of fs.readdirSync(platformDir, { withFileTypes: true })) {
          if (entry.isSymbolicLink() || !entry.isDirectory()) {
            continue;
          }
          const candidate = path.join(platformDir, entry.name);
          const id = new ProjectFolder(candidate).identity();
          if (id && id.origin.equals(origin) && id.projectId === project.id) {
            matches.push(candidate);
          }
        }
        if (matches.length > 1) {
          throw new Error(`More than one local folder represents ${project.id} on ${origin.value}.`);
        }
        if (matches.length === 1) {
          return matches[0];
        }
      }
    }

    const name = safeName(project.name);
    const idSafe = safeName(project.id);
    const candidates = [
      path.join(platformDir, `${name}-${idSafe.slice(0, 8)}`),
      path.join(platformDir, `${name}-${idSafe}`),
    ];
    for (const candidate of candidates) {
      if (new ProjectFolder(candidate).isFreeFor(origin, project.id)) {
        return candidate;
      }
    }
    throw new Error(`No unused local folder is available for ${project.id} on ${origin.value}.`);
  }

  private isFreeFor(origin: PlatformOrigin, projectId: string): boolean {
    if (!fs.existsSync(this.root)) {
      return true;
    }
    const stat = fs.lstatSync(this.root);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return false;
    }
    const identity = this.identity();
    if (!identity && this.hasIdentityEntry()) {
      return false;
    }
    if (!identity) {
      return fs.readdirSync(this.root).length === 0;
    }
    return identity.origin.equals(origin) && identity.projectId === projectId;
  }

  private hasSafeIdentityFile(): boolean {
    try {
      if (fs.lstatSync(this.metaDir).isSymbolicLink()) {
        return false;
      }
      const stat = fs.lstatSync(this.identityFile);
      return !stat.isSymbolicLink() && stat.isFile();
    } catch {
      return false;
    }
  }

  private hasIdentityEntry(): boolean {
    try {
      if (fs.lstatSync(this.metaDir).isSymbolicLink()) {
        return true;
      }
    } catch {
      return false;
    }
    try {
      fs.lstatSync(this.identityFile);
      return true;
    } catch {
      return false;
    }
  }
}

function safeName(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._ -]/g, '_').trim();
  return (cleaned || 'project').slice(0, 60);
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Persists the platform version (ETag + SHA-256) each local file is based on in `.datamimic/state.json`.
 */
export class FileBases {
  private readonly bases: Map<string, FileBase>;

  constructor(private readonly folder: ProjectFolder) {
    this.bases = this.load();
  }

  get(projectPath: string): FileBase | undefined {
    return this.bases.get(projectPath);
  }

  all(): Map<string, FileBase> {
    return new Map(this.bases);
  }

  set(projectPath: string, base: FileBase): void {
    this.bases.set(projectPath, base);
    this.save();
  }

  remove(projectPath: string): void {
    if (this.bases.delete(projectPath)) {
      this.save();
    }
  }

  removeUnder(projectPath: string): Map<string, FileBase> {
    const removed = new Map<string, FileBase>();
    for (const [key, value] of this.bases.entries()) {
      if (isAtOrUnder(key, projectPath)) {
        removed.set(key, value);
      }
    }
    if (removed.size > 0) {
      for (const key of removed.keys()) {
        this.bases.delete(key);
      }
      this.save();
    }
    return removed;
  }

  move(from: string, to: string): void {
    const moved: Array<[string, FileBase]> = [];
    for (const [key, value] of this.bases.entries()) {
      if (isAtOrUnder(key, from)) {
        moved.push([key, value]);
      }
    }
    for (const [key] of moved) {
      this.bases.delete(key);
    }
    for (const [key, value] of moved) {
      this.bases.set(to + key.slice(from.length), value);
    }
    this.save();
  }

  private load(): Map<string, FileBase> {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.folder.basesFile, 'utf8')) as {
        files?: Record<string, FileBase>;
      };
      return new Map(Object.entries(parsed.files ?? {}));
    } catch {
      return new Map();
    }
  }

  private save(): void {
    const files: Record<string, FileBase> = {};
    for (const [key, value] of this.bases.entries()) {
      files[key] = value;
    }
    writeAtomically(this.folder.basesFile, Buffer.from(JSON.stringify({ files }, null, 2), 'utf8'), this.folder.tempDir);
  }
}

export function isAtOrUnder(projectPath: string, ancestor: string): boolean {
  return projectPath === ancestor || projectPath.startsWith(`${ancestor}/`);
}

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export { writeAtomically };
