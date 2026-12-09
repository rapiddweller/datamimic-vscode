// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as path from 'node:path';
import { AsyncMutex, sleep } from '../asyncUtils.js';
import { CancellationError, PlatformErrorCode, PlatformException } from '../platformHttp.js';
import type { FileSaver } from './fileSaver.js';
import type { LockService } from './lockService.js';
import {
  type FileBase,
  type FileBases,
  ProjectFolder,
  isAtOrUnder,
  sha256,
  writeAtomically,
} from './projectFolder.js';
import {
  DocumentRef,
  type FileContent,
  type TreeEntry,
  type WorkspaceApi,
  type WorkspaceTree,
  isTreeEntryReadOnly,
} from './workspaceApi.js';
import type { WorkspaceUpdate } from './workspaceSession.js';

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

/** What syncing needs from and reports to the editor so it never overwrites unsaved typing. */
export interface LocalEditor {
  hasUnsavedEdits(localFile: string): boolean;
  filesChanged(localFiles: readonly string[]): void;
}

const BULK_DELETE_LIMIT = 5;
const UPLOAD_WAIT_MS = 15_000;

/**
 * Keeps a [ProjectFolder] and its platform project in sync.
 * The platform stays the source of truth. Only deletes and moves made in the IDE reach the platform automatically.
 */
export class ProjectSync {
  private readonly mutex = new AsyncMutex();
  private passRequested = false;
  private passRunning = 0;
  private pendingLocalChanges = 0;
  private readonly intents = new Set<string>();
  private readonly conflictSet = new Set<string>();
  private missingSet = new Set<string>();
  private unsyncableSet = new Set<string>();

  constructor(
    private readonly folder: ProjectFolder,
    private readonly projectId: string,
    private readonly api: WorkspaceApi,
    private readonly bases: FileBases,
    private readonly saver: FileSaver,
    private readonly locks: LockService,
    private readonly getTree: () => Promise<WorkspaceTree>,
    private readonly reloadTree: () => Promise<WorkspaceTree>,
    private readonly accepting: () => boolean,
    private readonly editor: LocalEditor,
    private readonly onUpdate: (update: WorkspaceUpdate) => void,
  ) {}

  isConflict(projectPath: string): boolean {
    return this.conflictSet.has(projectPath);
  }

  conflicts(): Set<string> {
    return new Set(this.conflictSet);
  }

  missing(): Set<string> {
    return new Set(this.missingSet);
  }

  /** Schedules a sync pass; concurrent requests while one is queued coalesce. */
  requestSync(): void {
    if (!this.accepting() || this.passRequested) {
      return;
    }
    this.passRequested = true;
    void this.mutex.runExclusive(async () => {
      this.passRequested = false;
      this.passRunning += 1;
      try {
        if (!this.accepting()) {
          return;
        }
        await this.pass();
      } catch (error) {
        if (error instanceof CancellationError) {
          throw error;
        }
        // Offline or signed out: the next change or reconnect runs another pass.
      } finally {
        this.passRunning -= 1;
      }
    });
  }

  /** Runs one full sync pass immediately and surfaces failures to the caller. */
  async syncNow(): Promise<void> {
    if (!this.accepting()) {
      throw new Error('Workspace session is closed.');
    }
    await this.mutex.runExclusive(async () => {
      this.assertAccepting();
      await this.pass();
    });
  }

  /** Handles a local save or external file write: uploads unless the bytes match the recorded base. */
  localChanged(projectPath: string): void {
    if (!this.accepting()) {
      return;
    }
    this.pendingLocalChanges += 1;
    void (async () => {
      try {
        await this.mutex.runExclusive(async () => {
          if (
            !this.accepting() ||
            this.conflictSet.has(projectPath) ||
            this.isIntended(projectPath) ||
            (await this.isReadOnly(projectPath))
          ) {
            return;
          }
          const file = this.folder.resolve(projectPath);
          if (!file) {
            return;
          }
          let bytes: Buffer;
          try {
            bytes = fs.readFileSync(file);
          } catch {
            return;
          }
          if (this.bases.get(projectPath)?.sha256 === sha256(bytes)) {
            return;
          }
          this.saver.save(projectPath, bytes);
        });
      } finally {
        this.pendingLocalChanges -= 1;
      }
    })();
  }

  /** Waits until all queued sync passes and reported local changes have finished uploading or failed. */
  async awaitUploads(timeoutMs = UPLOAD_WAIT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (
      this.passRequested ||
      this.passRunning > 0 ||
      this.pendingLocalChanges > 0 ||
      this.saver.isUploading()
    ) {
      if (Date.now() >= deadline) {
        return;
      }
      await sleep(50);
    }
  }

  /** User created a folder in the IDE. */
  directoryCreated(projectPath: string): void {
    this.change(`Could not create the folder ${projectPath} on the platform`, async () => {
      const remoteTree = await this.getTree();
      if (!remoteTree.entries.some((entry) => isAtOrUnder(entry.path, projectPath))) {
        await this.api.createDirectory(new DocumentRef(this.projectId, projectPath));
      }
    });
  }

  /**
   * User deleted [projectPath] (file or folder) in the IDE.
   * Refuses bulk deletes above BULK_DELETE_LIMIT and refuses folder deletes containing unseen or modified platform files.
   */
  deleted(projectPath: string): void {
    if (!this.accepting()) {
      return;
    }
    this.intents.add(projectPath);
    this.change(
      `Could not delete ${projectPath} on the platform`,
      async () => {
        const remote = (await this.reloadTree()).entries.filter((entry) => isAtOrUnder(entry.path, projectPath));
        const files = remote.filter((entry) => entry.kind === 'file');
        if (files.length > BULK_DELETE_LIMIT) {
          return;
        }
        const unknown = files
          .filter((entry) => this.bases.get(entry.path)?.etag !== entry.etag)
          .map((entry) => entry.path);
        if (unknown.length > 0) {
          throw new Error(`these files changed there or were never downloaded:\n${unknown.join('\n')}`);
        }
        await this.releaseUploads(files.map((entry) => entry.path));
        for (const file of files) {
          const base = this.bases.get(file.path);
          if (!base) {
            throw new Error(`Missing base version for ${file.path}.`);
          }
          await this.deleteFile(file.path, base.etag);
          this.bases.remove(file.path);
        }
        const isFolder = remote.some((entry) => entry.path !== projectPath || entry.kind === 'directory');
        if (
          isFolder &&
          !(await this.reloadTree()).entries.some((entry) => isAtOrUnder(entry.path, projectPath) && entry.kind === 'file')
        ) {
          await ignoreMissing(() => this.api.deleteDirectory(new DocumentRef(this.projectId, projectPath)));
        }
        this.bases.removeUnder(projectPath);
      },
      () => {
        this.intents.delete(projectPath);
      },
      async () => {
        const toRestore = Array.from(this.bases.all().keys()).filter((key) => isAtOrUnder(key, projectPath));
        await this.restore(toRestore);
      },
    );
  }

  /** User moved or renamed [from] to [to] in the IDE. */
  moved(from: string, to: string): void {
    if (!this.accepting()) {
      return;
    }
    this.intents.add(from);
    this.intents.add(to);
    this.change(
      `Could not move ${from} on the platform, so it keeps its old name`,
      async () => {
        const underFrom = Array.from(this.bases.all().keys()).filter((key) => isAtOrUnder(key, from));
        await this.releaseUploads(underFrom);
        const base = this.bases.get(from);
        if (base) {
          await this.withLease(from, async (generation) => {
            await this.api.moveFile(
              new DocumentRef(this.projectId, from),
              new DocumentRef(this.projectId, to),
              base.etag,
              generation,
            );
          });
        } else {
          await this.api.moveDirectory(new DocumentRef(this.projectId, from), new DocumentRef(this.projectId, to));
        }
        this.bases.move(from, to);
      },
      () => {
        this.intents.delete(from);
        this.intents.delete(to);
      },
      async () => {
        const source = this.folder.resolve(to);
        const target = this.folder.resolve(from);
        if (source && target && fs.existsSync(source) && !fs.existsSync(target)) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.renameSync(source, target);
          this.editor.filesChanged([source, target]);
        }
      },
    );
  }

  /** Resolves a conflict or platform update by adopting the platform version locally. */
  async usePlatformVersion(projectPath: string): Promise<void> {
    this.assertAccepting();
    await this.mutex.runExclusive(async () => {
      this.assertAccepting();
      this.saver.discard(projectPath);
      this.conflictSet.delete(projectPath);
      const file = this.folder.resolve(projectPath);
      if (!file) {
        return;
      }
      const remoteTree = await this.getTree();
      this.assertAccepting();
      const remote = remoteTree.entry(projectPath);
      if (!remote) {
        this.bases.remove(projectPath);
        if (fs.existsSync(file)) {
          fs.unlinkSync(file);
        }
      } else {
        const content = await this.api.read(new DocumentRef(this.projectId, projectPath));
        this.assertAccepting();
        await this.write(projectPath, file, content);
      }
      this.editor.filesChanged([file]);
      this.onUpdate({ kind: 'fileChanged', path: projectPath });
    });
  }

  /** Resolves a conflict in favor of the local file so the next upload replaces the platform version. */
  async keepLocalVersion(projectPath: string): Promise<void> {
    this.assertAccepting();
    await this.mutex.runExclusive(async () => {
      this.assertAccepting();
      this.saver.discard(projectPath);
      const remoteTree = await this.getTree();
      this.assertAccepting();
      const remote = remoteTree.entry(projectPath);
      if (!remote) {
        this.bases.remove(projectPath);
      } else {
        const content = await this.api.read(new DocumentRef(this.projectId, projectPath));
        this.assertAccepting();
        const etag = content.etag ?? (await this.versionOf(projectPath));
        this.bases.set(projectPath, { etag, sha256: sha256(content.bytes) });
      }
      this.conflictSet.delete(projectPath);
      this.onUpdate({ kind: 'fileChanged', path: projectPath });
    });
    this.requestSync();
  }

  /** Restores files deleted locally outside the IDE from the platform. */
  async restoreMissing(paths: Iterable<string>): Promise<void> {
    this.assertAccepting();
    await this.mutex.runExclusive(async () => {
      this.assertAccepting();
      await this.restore(Array.from(paths));
    });
    this.requestSync();
  }

  /** Deletes files on the platform after the user confirms deletion of externally removed local files. */
  async deleteMissing(paths: Iterable<string>): Promise<void> {
    this.assertAccepting();
    await this.mutex.runExclusive(async () => {
      this.assertAccepting();
      for (const projectPath of paths) {
        const file = this.folder.resolve(projectPath);
        const base = this.bases.get(projectPath);
        if (!file || !base || fs.existsSync(file)) {
          continue;
        }
        await this.deleteFile(projectPath, base.etag);
        this.assertAccepting();
        this.bases.remove(projectPath);
      }
      await this.reloadTree();
    });
    this.requestSync();
  }

  private async pass(): Promise<void> {
    const remoteTree = await this.getTree();
    this.assertAccepting();
    const remote = this.remoteFiles(remoteTree);
    const localFiles = this.folder.localFiles();
    const localDigests = new Map<string, string>();
    for (const [projectPath, filePath] of localFiles.entries()) {
      try {
        localDigests.set(projectPath, sha256(fs.readFileSync(filePath)));
      } catch {
        // File vanished during scan; next pass handles it.
      }
    }

    const remoteEtags = new Map<string, string>();
    const readOnlySet = new Set<string>();
    for (const [projectPath, entry] of remote.entries()) {
      if (entry.etag) {
        remoteEtags.set(projectPath, entry.etag);
      }
      if (isTreeEntryReadOnly(entry)) {
        readOnlySet.add(projectPath);
      }
    }

    const steps = reconcile(this.bases.all(), localDigests, remoteEtags, readOnlySet);
    const touched: string[] = [];
    const failures: string[] = [];
    const nowMissing = new Set<string>();

    for (const [projectPath, step] of steps.entries()) {
      this.assertAccepting();
      if (this.isBusy(projectPath)) {
        continue;
      }
      const file = this.folder.resolve(projectPath);
      if (!file) {
        continue;
      }
      try {
        switch (step) {
          case SyncStep.DOWNLOAD:
            if (await this.download(projectPath, file, localDigests.get(projectPath))) {
              touched.push(file);
            }
            break;
          case SyncStep.UPLOAD:
            this.assertAccepting();
            this.saver.save(projectPath, fs.readFileSync(file));
            break;
          case SyncStep.COMPARE:
            await this.compare(projectPath, localDigests.get(projectPath)!);
            break;
          case SyncStep.DELETE_LOCAL:
            if (this.deleteLocal(projectPath, file, localDigests.get(projectPath)!)) {
              touched.push(file);
            }
            break;
          case SyncStep.MISSING_LOCALLY:
            nowMissing.add(projectPath);
            break;
          case SyncStep.CONFLICT:
            this.markConflict(projectPath);
            break;
          case SyncStep.FORGET:
            this.bases.remove(projectPath);
            break;
        }
      } catch (error) {
        if (error instanceof CancellationError) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        failures.push(`${projectPath}: ${detail}`);
      }
    }

    if (touched.length > 0) {
      this.editor.filesChanged(touched);
      for (const localFile of touched) {
        const rel = this.folder.pathOf(localFile);
        if (rel) {
          this.onUpdate({ kind: 'fileChanged', path: rel });
        }
      }
    }
    if (!setsEqual(nowMissing, this.missingSet)) {
      this.missingSet = nowMissing;
      this.onUpdate({ kind: 'missingLocally', paths: new Set(nowMissing) });
    }
    if (failures.length > 0) {
      this.onUpdate({ kind: 'syncProblem', message: `Could not sync:\n${failures.join('\n')}` });
    }
  }

  private remoteFiles(remoteTree: WorkspaceTree): Map<string, TreeEntry> {
    const files = remoteTree.entries.filter(
      (entry) => entry.kind === 'file' && !entry.hidden && Boolean(entry.etag) && ProjectFolder.isSynced(entry.path),
    );
    const byLower = new Map<string, TreeEntry[]>();
    for (const file of files) {
      const lower = file.path.toLowerCase();
      const group = byLower.get(lower);
      if (group) {
        group.push(file);
      } else {
        byLower.set(lower, [file]);
      }
    }
    const skipped = new Set<string>();
    for (const group of byLower.values()) {
      if (group.length > 1) {
        for (const entry of group) {
          skipped.add(entry.path);
        }
      }
    }
    for (const file of files) {
      if (this.folder.resolve(file.path) === null) {
        skipped.add(file.path);
      }
    }
    if (!setsEqual(skipped, this.unsyncableSet)) {
      this.unsyncableSet = skipped;
      if (skipped.size > 0) {
        this.onUpdate({
          kind: 'syncProblem',
          message: `Not synced, because the names clash on this computer or are not valid file names:\n${Array.from(skipped).sort().join('\n')}`,
        });
      }
    }
    const map = new Map<string, TreeEntry>();
    for (const file of files) {
      if (!skipped.has(file.path)) {
        map.set(file.path, file);
      }
    }
    return map;
  }

  private async download(projectPath: string, file: string, expectedSha: string | undefined): Promise<boolean> {
    const content = await this.api.read(new DocumentRef(this.projectId, projectPath));
    this.assertAccepting();
    if (!this.isUntouched(projectPath, file, expectedSha)) {
      return false;
    }
    this.assertAccepting();
    await this.write(projectPath, file, content);
    return true;
  }

  private async write(projectPath: string, file: string, content: FileContent): Promise<void> {
    if (fs.existsSync(file)) {
      try {
        fs.chmodSync(file, 0o644);
      } catch {
        // Ignore chmod failure on platforms that do not support POSIX bits.
      }
    }
    writeAtomically(file, content.bytes, this.folder.tempDir);
    const etag = content.etag ?? (await this.versionOf(projectPath));
    this.bases.set(projectPath, { etag, sha256: sha256(content.bytes) });
    if (await this.isReadOnly(projectPath)) {
      try {
        fs.chmodSync(file, 0o444);
      } catch {
        // Ignore chmod failure.
      }
    }
  }

  private async compare(projectPath: string, localSha: string): Promise<void> {
    const content = await this.api.read(new DocumentRef(this.projectId, projectPath));
    this.assertAccepting();
    if (sha256(content.bytes) === localSha) {
      const etag = content.etag ?? (await this.versionOf(projectPath));
      this.bases.set(projectPath, { etag, sha256: localSha });
    } else {
      this.markConflict(projectPath);
    }
  }

  private deleteLocal(projectPath: string, file: string, expectedSha: string): boolean {
    if (!this.isUntouched(projectPath, file, expectedSha)) {
      return false;
    }
    this.bases.remove(projectPath);
    if (fs.existsSync(file)) {
      try {
        fs.chmodSync(file, 0o644);
      } catch {
        // Ignore chmod failure.
      }
      fs.unlinkSync(file);
    }
    this.pruneEmptyParents(file);
    return true;
  }

  private async restore(paths: readonly string[]): Promise<void> {
    const restored: string[] = [];
    const remoteTree = await this.getTree();
    for (const projectPath of paths) {
      this.assertAccepting();
      const file = this.folder.resolve(projectPath);
      if (!file) {
        continue;
      }
      try {
        if (remoteTree.entry(projectPath)) {
          if (await this.download(projectPath, file, undefined)) {
            restored.push(file);
          }
        }
      } catch (error) {
        if (error instanceof CancellationError) {
          throw error;
        }
      }
    }
    if (restored.length > 0) {
      this.editor.filesChanged(restored);
    }
  }

  private markConflict(projectPath: string): void {
    if (!this.conflictSet.has(projectPath)) {
      this.conflictSet.add(projectPath);
      this.onUpdate({ kind: 'fileChanged', path: projectPath });
    }
  }

  private async releaseUploads(paths: readonly string[]): Promise<void> {
    const deadline = Date.now() + UPLOAD_WAIT_MS;
    while (paths.some((p) => this.saver.isUploading(p)) && Date.now() < deadline) {
      await sleep(100);
    }
    this.assertAccepting();
    for (const p of paths) {
      this.saver.discard(p);
      this.conflictSet.delete(p);
    }
  }

  private async deleteFile(projectPath: string, etag: string): Promise<void> {
    await ignoreMissing(async () => {
      await this.withLease(projectPath, async (generation) => {
        await this.api.deleteFile(new DocumentRef(this.projectId, projectPath), etag, generation);
      });
    });
  }

  private async withLease(projectPath: string, change: (generation: string) => Promise<void>): Promise<void> {
    this.assertAccepting();
    const heldBefore = this.locks.generation(projectPath) !== undefined;
    const grant = await this.locks.lease(projectPath);
    let changed = false;
    try {
      this.assertAccepting();
      await change(grant.generation);
      changed = true;
    } finally {
      if (changed || !heldBefore) {
        await this.locks.release(projectPath);
      }
    }
  }

  private change(
    failurePrefix: string,
    block: () => Promise<void>,
    after: () => void = () => {},
    undo: () => Promise<void> = async () => {},
  ): void {
    if (!this.accepting()) {
      return;
    }
    void this.mutex.runExclusive(async () => {
      let caught: unknown = null;
      try {
        await block();
      } catch (error) {
        if (error instanceof CancellationError) {
          throw error;
        }
        caught = error;
      } finally {
        after();
      }

      try {
        await this.reloadTree();
      } catch {
        // The next sync reloads the tree.
      }

      if (caught !== null) {
        try {
          await undo();
        } catch {
          // Report the platform error even if local undo fails.
        }
        const detail = caught instanceof Error ? caught.message : String(caught);
        this.onUpdate({ kind: 'syncProblem', message: `${failurePrefix}: ${detail}` });
      }
    }).then(() => {
      this.requestSync();
    });
  }

  private isUntouched(projectPath: string, file: string, expectedSha: string | undefined): boolean {
    let currentSha: string | undefined;
    if (fs.existsSync(file)) {
      try {
        currentSha = sha256(fs.readFileSync(file));
      } catch {
        return false;
      }
    }
    return currentSha === expectedSha && !this.editor.hasUnsavedEdits(file) && !this.isBusy(projectPath);
  }

  private isBusy(projectPath: string): boolean {
    return (
      this.saver.needsLease(projectPath) ||
      this.saver.state(projectPath).kind !== 'synced' ||
      this.conflictSet.has(projectPath) ||
      this.isIntended(projectPath)
    );
  }

  private isIntended(projectPath: string): boolean {
    for (const intent of this.intents) {
      if (isAtOrUnder(projectPath, intent)) {
        return true;
      }
    }
    return false;
  }

  private async isReadOnly(projectPath: string): Promise<boolean> {
    const entry = (await this.getTree()).entry(projectPath);
    return entry ? isTreeEntryReadOnly(entry) : false;
  }

  private async versionOf(projectPath: string): Promise<string> {
    const etag = (await this.getTree()).entry(projectPath)?.etag;
    if (!etag) {
      throw new Error(`The platform returned no version for ${projectPath}.`);
    }
    return etag;
  }

  private pruneEmptyParents(file: string): void {
    let dir = path.dirname(file);
    while (dir && dir !== this.folder.root && dir.startsWith(this.folder.root + path.sep)) {
      try {
        if (fs.readdirSync(dir).length > 0) {
          break;
        }
        fs.rmdirSync(dir);
      } catch {
        break;
      }
      dir = path.dirname(dir);
    }
  }

  private assertAccepting(): void {
    if (!this.accepting()) {
      throw new CancellationError('Workspace session is closed.');
    }
  }
}

async function ignoreMissing(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof PlatformException && error.code === PlatformErrorCode.NOT_FOUND) {
      return;
    }
    throw error;
  }
}

function setsEqual<T>(a: Set<T>, b: Set<T>): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const item of a) {
    if (!b.has(item)) {
      return false;
    }
  }
  return true;
}
