// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { UploadFailure } from '../core/workspace/fileSaver.js';
import { type OwnerRelation, StreamState } from '../core/workspace/workspaceEvents.js';
import type { FileNotice, WorkspaceSession, WorkspaceUpdate } from '../core/workspace/workspaceSession.js';
import type { ActiveWorkspace, DatamimicPlatformService, SyncedFileRef } from './platformService.js';

function ownerText(ownerName: string | null, relation: OwnerRelation): string {
  switch (relation) {
    case 'this_client':
      return 'this IDE';
    case 'same_user_other_client':
      return 'you in another window or browser';
    case 'other_user':
      return ownerName ?? 'another user';
    case 'project_token':
      return 'an automation using a project token';
  }
}

function uploadFailureText(failure: UploadFailure, message: string): string {
  switch (failure) {
    case UploadFailure.LOCK_LOST:
      return 'Not saved to the platform: another client took the edit lock.';
    case UploadFailure.SESSION_ENDED:
      return 'Not saved to the platform: your session ended. Sign in again, then retry.';
    case UploadFailure.CONCURRENT_CHANGE:
    case UploadFailure.OTHER:
      return `Not saved to the platform: ${message}`;
  }
}

function liveUpdatesText(state: StreamState): string {
  switch (state) {
    case StreamState.SUPERSEDED:
      return 'Live lock updates moved to another connection of this IDE. Reopen the folder to resume.';
    case StreamState.UNAVAILABLE:
      return 'Live lock updates are unavailable. Local changes stay here and upload when possible.';
    case StreamState.REFUSED:
      return 'The platform refused live lock updates for this project.';
    default:
      return 'Connecting to live lock updates…';
  }
}

/**
 * Integrates synced DATAMIMIC project files with VS Code editors, watchers,
 * Explorer file decorations, top-of-file CodeLens banners, and the status bar.
 */
export class EditingController
  implements vscode.CodeLensProvider, vscode.FileDecorationProvider, vscode.Disposable
{
  private readonly codeLensEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses = this.codeLensEmitter.event;

  private readonly decorationEmitter = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  public readonly onDidChangeFileDecorations = this.decorationEmitter.event;

  private readonly statusBar: vscode.StatusBarItem;
  private readonly shownPaths = new Set<string>();
  /** Paths recently mutated via VS Code IDE actions so the FS watcher does not misclassify them as external changes. */
  private readonly recentIdeMutations = new Map<string, number>();
  private watcher: vscode.FileSystemWatcher | null = null;
  private missingPromptKey = '';
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly platform: DatamimicPlatformService) {
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
    this.statusBar.command = 'datamimic.fileActions';
    this.disposables.push(
      this.codeLensEmitter,
      this.decorationEmitter,
      this.statusBar,
      vscode.languages.registerCodeLensProvider({ scheme: 'file' }, this),
      vscode.window.registerFileDecorationProvider(this),
    );

    this.disposables.push(
      platform.onWorkspaceChanged((workspace) => this.onWorkspaceChanged(workspace)),
      platform.onWorkspaceUpdate(({ workspace, update }) => this.onWorkspaceUpdate(workspace, update)),
      vscode.window.onDidChangeVisibleTextEditors(() => this.syncVisibleEditors()),
      vscode.window.onDidChangeActiveTextEditor(() => this.updateStatusBar()),
      vscode.workspace.onDidCloseTextDocument((doc) => this.onDocumentClosed(doc)),
      vscode.workspace.onWillSaveTextDocument((event) => this.onWillSave(event)),
      vscode.workspace.onDidSaveTextDocument((doc) => this.onDocumentSaved(doc)),
      vscode.workspace.onDidCreateFiles((event) => this.onIdeFilesCreated(event.files)),
      vscode.workspace.onDidDeleteFiles((event) => this.onIdeFilesDeleted(event.files)),
      vscode.workspace.onDidRenameFiles((event) => this.onIdeFilesRenamed(event.files)),
    );
  }

  private onWorkspaceChanged(workspace: ActiveWorkspace | null): void {
    this.watcher?.dispose();
    this.watcher = null;
    this.shownPaths.clear();
    this.missingPromptKey = '';

    if (workspace) {
      const pattern = new vscode.RelativePattern(workspace.folder.root, '**/*');
      const watcher = vscode.workspace.createFileSystemWatcher(pattern);
      watcher.onDidCreate((uri) => this.onFsChanged(uri, 'create'));
      watcher.onDidChange((uri) => this.onFsChanged(uri, 'change'));
      watcher.onDidDelete((uri) => this.onFsChanged(uri, 'delete'));
      this.watcher = watcher;
      this.syncVisibleEditors();
    }

    this.refreshUi();
  }

  private onWorkspaceUpdate(workspace: ActiveWorkspace, update: WorkspaceUpdate): void {
    if (this.platform.activeWorkspace !== workspace) {
      return;
    }
    switch (update.kind) {
      case 'fileChanged':
      case 'treeChanged':
      case 'streamChanged':
        this.refreshUi();
        break;
      case 'missingLocally':
        void this.promptMissingFiles(workspace, update.paths);
        this.refreshUi();
        break;
      case 'syncProblem':
        this.platform.log(`Sync problem: ${update.message}`);
        void vscode.window.showWarningMessage(update.message);
        this.refreshUi();
        break;
    }
  }

  private syncVisibleEditors(): void {
    const workspace = this.platform.activeWorkspace;
    if (!workspace) {
      this.shownPaths.clear();
      this.updateStatusBar();
      return;
    }

    const nowShown = new Set<string>();
    for (const editor of vscode.window.visibleTextEditors) {
      const ref = this.platform.syncedFile(editor.document.uri);
      if (ref && ref.session === workspace.session) {
        nowShown.add(ref.path);
        if (!this.shownPaths.has(ref.path) && !workspace.session.isReadOnly(ref.path)) {
          workspace.session.editorShown(ref.path);
        }
      }
    }

    for (const prev of this.shownPaths) {
      if (!nowShown.has(prev)) {
        const local = workspace.folder.resolve(prev);
        const dirty =
          local !== null &&
          vscode.workspace.textDocuments.some(
            (doc) => doc.uri.scheme === 'file' && path.resolve(doc.uri.fsPath) === local && doc.isDirty,
          );
        workspace.session.editorHidden(prev, dirty);
      }
    }

    this.shownPaths.clear();
    for (const p of nowShown) {
      this.shownPaths.add(p);
    }
    this.updateStatusBar();
  }

  private onDocumentClosed(doc: vscode.TextDocument): void {
    const ref = this.platform.syncedFile(doc.uri);
    if (!ref) {
      return;
    }
    this.shownPaths.delete(ref.path);
    ref.session.editorHidden(ref.path, false);
    this.updateStatusBar();
  }

  private onWillSave(event: vscode.TextDocumentWillSaveEvent): void {
    const ref = this.platform.syncedFile(event.document.uri);
    if (!ref) {
      return;
    }
    if (ref.session.isReadOnly(ref.path)) {
      void vscode.window.showWarningMessage(
        `${ref.path} is shared from a global project and is read-only on the platform.`,
      );
      return;
    }
    const access = ref.session.locks.access(ref.path);
    if (access.kind === 'lockedBy') {
      void vscode.window
        .showWarningMessage(
          `${ref.path} is locked by ${ownerText(access.ownerName, access.relation)}. Saved locally only until the lock is taken over.`,
          'Take Over…',
        )
        .then((choice) => {
          if (choice === 'Take Over…') {
            void this.takeOverLock(ref, access.ownerName, access.relation, access.generation);
          }
        });
    } else if (access.kind === 'acquiring') {
      ref.session.locks.requestLease(ref.path);
    }
  }

  private onDocumentSaved(doc: vscode.TextDocument): void {
    const ref = this.platform.syncedFile(doc.uri);
    if (!ref) {
      return;
    }
    this.markIdeMutation(ref.localPath);
    ref.session.sync.localChanged(ref.path);
    this.refreshUi();
  }

  private onIdeFilesCreated(files: readonly vscode.Uri[]): void {
    for (const uri of files) {
      const ref = this.platform.syncedFile(uri);
      if (!ref) {
        continue;
      }
      this.markIdeMutation(ref.localPath);
      try {
        if (fs.statSync(ref.localPath).isDirectory()) {
          ref.session.sync.directoryCreated(ref.path);
        } else {
          ref.session.sync.localChanged(ref.path);
        }
      } catch {
        // Ignore vanished path.
      }
    }
  }

  private onIdeFilesDeleted(files: readonly vscode.Uri[]): void {
    for (const uri of files) {
      const ref = this.platform.syncedFile(uri);
      if (!ref) {
        continue;
      }
      this.markIdeMutation(ref.localPath);
      ref.session.sync.deleted(ref.path);
    }
  }

  private onIdeFilesRenamed(files: readonly { oldUri: vscode.Uri; newUri: vscode.Uri }[]): void {
    for (const { oldUri, newUri } of files) {
      const from = this.platform.syncedFile(oldUri);
      const to = this.platform.syncedFile(newUri);
      if (from) {
        this.markIdeMutation(from.localPath);
      }
      if (to) {
        this.markIdeMutation(to.localPath);
      }
      if (from && to && from.session === to.session) {
        from.session.sync.moved(from.path, to.path);
      } else {
        if (from) {
          from.session.sync.deleted(from.path);
        }
        if (to) {
          try {
            if (fs.statSync(to.localPath).isDirectory()) {
              to.session.sync.directoryCreated(to.path);
            } else {
              to.session.sync.localChanged(to.path);
            }
          } catch {
            // Ignore vanished target.
          }
        }
      }
    }
  }

  private onFsChanged(uri: vscode.Uri, kind: 'create' | 'change' | 'delete'): void {
    const ref = this.platform.syncedFile(uri);
    if (!ref) {
      return;
    }
    if (this.wasRecentIdeMutation(ref.localPath)) {
      return;
    }
    if (kind === 'delete') {
      // External deletion: reconcile reports missing files and asks before deleting on the platform.
      ref.session.sync.requestSync();
    } else {
      try {
        if (fs.statSync(ref.localPath).isDirectory()) {
          ref.session.sync.requestSync();
        } else {
          ref.session.sync.localChanged(ref.path);
        }
      } catch {
        ref.session.sync.requestSync();
      }
    }
  }

  private markIdeMutation(localPath: string): void {
    const now = Date.now();
    this.recentIdeMutations.set(path.resolve(localPath), now);
    for (const [key, ts] of this.recentIdeMutations.entries()) {
      if (now - ts > 3_000) {
        this.recentIdeMutations.delete(key);
      }
    }
  }

  private wasRecentIdeMutation(localPath: string): boolean {
    const ts = this.recentIdeMutations.get(path.resolve(localPath));
    return ts !== undefined && Date.now() - ts < 2_000;
  }

  private async promptMissingFiles(workspace: ActiveWorkspace, paths: Set<string>): Promise<void> {
    if (paths.size === 0) {
      this.missingPromptKey = '';
      return;
    }
    const sorted = Array.from(paths).sort();
    const key = sorted.join('\n');
    if (key === this.missingPromptKey) {
      return;
    }
    this.missingPromptKey = key;

    const summary = sorted.length === 1 ? sorted[0] : `${sorted.length} files (${sorted.slice(0, 3).join(', ')}${sorted.length > 3 ? ', …' : ''})`;
    const choice = await vscode.window.showWarningMessage(
      `Deleted outside VS Code: ${summary}. These files still exist on the DATAMIMIC Platform.`,
      'Restore',
      'Delete on Platform…',
    );
    if (choice === 'Restore') {
      try {
        await workspace.session.sync.restoreMissing(sorted);
      } catch (error) {
        void vscode.window.showErrorMessage(`Restore failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (choice === 'Delete on Platform…') {
      const confirm = await vscode.window.showWarningMessage(
        `Permanently delete ${sorted.length} file(s) on the DATAMIMIC Platform?\n${sorted.join('\n')}`,
        { modal: true },
        'Delete on Platform',
      );
      if (confirm === 'Delete on Platform') {
        try {
          await workspace.session.sync.deleteMissing(sorted);
        } catch (error) {
          void vscode.window.showErrorMessage(
            `Delete failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
  }

  // --- CodeLens top-of-file banner ---

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const ref = this.platform.syncedFile(document.uri);
    if (!ref) {
      return [];
    }
    const top = new vscode.Range(0, 0, 0, 0);
    if (ref.session.isReadOnly(ref.path)) {
      return [
        new vscode.CodeLens(top, {
          title: 'DATAMIMIC: Shared from a global project (read-only)',
          command: '',
        }),
      ];
    }
    const notice = ref.session.notice(ref.path);
    if (!notice) {
      return [];
    }
    return this.lensesForNotice(top, ref, notice);
  }

  private lensesForNotice(range: vscode.Range, ref: SyncedFileRef, notice: FileNotice): vscode.CodeLens[] {
    switch (notice.kind) {
      case 'conflict':
        return [
          new vscode.CodeLens(range, {
            title: notice.deletedOnPlatform
              ? '⚠ DATAMIMIC Conflict: Deleted on platform, changed locally — Keep mine'
              : '⚠ DATAMIMIC Conflict: Changed locally and on platform — Keep mine',
            command: 'datamimic.keepLocalVersion',
            arguments: [ref.localPath],
          }),
          new vscode.CodeLens(range, {
            title: notice.deletedOnPlatform ? 'Delete it here too' : 'Use platform version',
            command: 'datamimic.usePlatformVersion',
            arguments: [ref.localPath],
          }),
        ];
      case 'uploadFailed':
        return [
          new vscode.CodeLens(range, {
            title: `⚠ DATAMIMIC: ${uploadFailureText(notice.failure, notice.message)} — Retry`,
            command: 'datamimic.retryUpload',
            arguments: [ref.localPath],
          }),
          new vscode.CodeLens(range, {
            title: 'Use platform version (discard local changes)',
            command: 'datamimic.usePlatformVersion',
            arguments: [ref.localPath],
          }),
        ];
      case 'lockedBy':
        return [
          new vscode.CodeLens(range, {
            title: `🔒 DATAMIMIC: Locked by ${ownerText(notice.ownerName, notice.relation)} — Take over…`,
            command: 'datamimic.takeOverLock',
            arguments: [ref.localPath],
          }),
        ];
      case 'platformUpdated':
        return [
          new vscode.CodeLens(range, {
            title: 'ℹ DATAMIMIC: A newer version is on the platform — Load platform version',
            command: 'datamimic.usePlatformVersion',
            arguments: [ref.localPath],
          }),
        ];
      case 'liveUpdatesDown':
        return [
          new vscode.CodeLens(range, {
            title: `⚠ DATAMIMIC: ${liveUpdatesText(notice.state)}${
              notice.state === StreamState.UNAVAILABLE || notice.state === StreamState.REFUSED ? ' — Reconnect' : ''
            }`,
            command:
              notice.state === StreamState.UNAVAILABLE || notice.state === StreamState.REFUSED
                ? 'datamimic.reconnectLiveUpdates'
                : '',
          }),
        ];
    }
  }

  // --- Explorer FileDecorationProvider ---

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    const ref = this.platform.syncedFile(uri);
    if (!ref) {
      return undefined;
    }
    if (ref.session.isReadOnly(ref.path)) {
      return new vscode.FileDecoration('RO', 'Shared from a global DATAMIMIC project (read-only)');
    }
    const notice = ref.session.notice(ref.path);
    if (!notice) {
      return undefined;
    }
    switch (notice.kind) {
      case 'conflict':
        return new vscode.FileDecoration(
          '!',
          'DATAMIMIC sync conflict',
          new vscode.ThemeColor('list.errorForeground'),
        );
      case 'uploadFailed':
        return new vscode.FileDecoration(
          '✕',
          uploadFailureText(notice.failure, notice.message),
          new vscode.ThemeColor('list.errorForeground'),
        );
      case 'lockedBy':
        return new vscode.FileDecoration(
          'L',
          `Locked by ${ownerText(notice.ownerName, notice.relation)}`,
          new vscode.ThemeColor('list.warningForeground'),
        );
      case 'platformUpdated':
        return new vscode.FileDecoration(
          '↓',
          'A newer version is available on the DATAMIMIC Platform',
          new vscode.ThemeColor('charts.blue'),
        );
      case 'liveUpdatesDown':
        return undefined;
    }
  }

  // --- Commands ---

  async keepLocalVersion(localPath?: string): Promise<void> {
    const ref = this.resolveTargetRef(localPath);
    if (!ref) {
      return;
    }
    try {
      await ref.session.sync.keepLocalVersion(ref.path);
      this.refreshUi();
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not keep your version: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async usePlatformVersion(localPath?: string): Promise<void> {
    const ref = this.resolveTargetRef(localPath);
    if (!ref) {
      return;
    }
    try {
      await ref.session.sync.usePlatformVersion(ref.path);
      await vscode.commands.executeCommand('workbench.action.files.revert');
      this.refreshUi();
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not load the platform version: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async retryUpload(localPath?: string): Promise<void> {
    const ref = this.resolveTargetRef(localPath);
    if (!ref) {
      return;
    }
    ref.session.saver.retry(ref.path);
    this.refreshUi();
  }

  async takeOverLockFromCommand(localPath?: string): Promise<void> {
    const ref = this.resolveTargetRef(localPath);
    if (!ref) {
      return;
    }
    const notice = ref.session.notice(ref.path);
    if (!notice || notice.kind !== 'lockedBy') {
      void vscode.window.showInformationMessage(`${ref.path} is not locked by another client.`);
      return;
    }
    await this.takeOverLock(ref, notice.ownerName, notice.relation, notice.generation);
  }

  async takeOverLock(
    ref: SyncedFileRef,
    ownerName: string | null,
    relation: OwnerRelation,
    generation: string,
  ): Promise<void> {
    const answer = await vscode.window.showWarningMessage(
      `${ownerText(ownerName, relation)} holds the edit lock for ${path.basename(ref.path)}. Taking it over discards their changes that are not saved to the platform yet.`,
      { modal: true },
      'Take Over',
    );
    if (answer !== 'Take Over') {
      return;
    }
    try {
      await ref.session.takeOver(ref.path, generation);
      ref.session.sync.requestSync();
      this.refreshUi();
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Take over failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async showActiveFileActions(): Promise<void> {
    const ref = this.resolveTargetRef();
    if (!ref) {
      return;
    }
    const items: Array<vscode.QuickPickItem & { action: () => Promise<void> | void }> = [];
    const notice = ref.session.notice(ref.path);

    if (notice?.kind === 'conflict') {
      items.push(
        { label: '$(check) Keep mine', description: 'Upload local file over the platform version', action: () => this.keepLocalVersion(ref.localPath) },
        { label: '$(cloud-download) Use platform version', description: 'Replace local file with the platform version', action: () => this.usePlatformVersion(ref.localPath) },
      );
    } else if (notice?.kind === 'uploadFailed') {
      items.push(
        { label: '$(refresh) Retry upload', action: () => this.retryUpload(ref.localPath) },
        { label: '$(cloud-download) Use platform version (discard local changes)', action: () => this.usePlatformVersion(ref.localPath) },
      );
    } else if (notice?.kind === 'lockedBy') {
      items.push({
        label: '$(unlock) Take over edit lock…',
        description: `Held by ${ownerText(notice.ownerName, notice.relation)}`,
        action: () => this.takeOverLock(ref, notice.ownerName, notice.relation, notice.generation),
      });
    } else if (notice?.kind === 'platformUpdated') {
      items.push({
        label: '$(cloud-download) Load platform version',
        description: 'Discard unsaved local edits',
        action: () => this.usePlatformVersion(ref.localPath),
      });
    } else if (notice?.kind === 'liveUpdatesDown') {
      items.push({
        label: '$(plug) Reconnect live updates',
        action: () => ref.session.start(),
      });
    }

    items.push({
      label: '$(sync) Sync project now',
      action: async () => {
        await ref.session.refreshTree();
        await ref.session.sync.syncNow();
      },
    });

    const picked = await vscode.window.showQuickPick(items, {
      title: `DATAMIMIC: ${ref.path}`,
    });
    if (picked) {
      await picked.action();
    }
  }

  /** Saves all dirty documents in the project folder, syncs, and returns any unconfirmed or conflicted paths. */
  async flushPlatformEdits(session: WorkspaceSession): Promise<Set<string>> {
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.isDirty && doc.uri.scheme === 'file' && session.folder.pathOf(doc.uri.fsPath) !== null) {
        await doc.save();
      }
    }

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Saving DATAMIMIC files to the platform…',
        cancellable: false,
      },
      async () => {
        try {
          await session.sync.syncNow();
        } catch {
          // Unconfirmed paths below report what did not reach the platform.
        }
        await session.sync.awaitUploads(15_000);
      },
    );

    const notOnPlatform = new Set<string>([
      ...session.saver.unconfirmedPaths(),
      ...session.sync.conflicts(),
    ]);
    return notOnPlatform;
  }

  private resolveTargetRef(localPath?: string): SyncedFileRef | null {
    if (localPath) {
      return this.platform.syncedFile(localPath);
    }
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    return activeUri ? this.platform.syncedFile(activeUri) : null;
  }

  private refreshUi(): void {
    this.codeLensEmitter.fire();
    this.decorationEmitter.fire(undefined);
    this.updateStatusBar();
  }

  private updateStatusBar(): void {
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    const ref = activeUri ? this.platform.syncedFile(activeUri) : null;
    if (!ref) {
      const workspace = this.platform.activeWorkspace;
      if (!workspace) {
        this.statusBar.hide();
        return;
      }
      this.statusBar.text = `$(cloud) DATAMIMIC: ${workspace.identity.projectName}`;
      this.statusBar.tooltip = `Connected to ${workspace.identity.origin.value} (stream: ${workspace.session.streamState})`;
      this.statusBar.backgroundColor = undefined;
      this.statusBar.show();
      return;
    }

    if (ref.session.isReadOnly(ref.path)) {
      this.statusBar.text = '$(lock) DATAMIMIC: Read-only';
      this.statusBar.tooltip = 'Shared from a global project; read-only here.';
      this.statusBar.backgroundColor = undefined;
      this.statusBar.show();
      return;
    }

    const notice = ref.session.notice(ref.path);
    if (!notice) {
      const upload = ref.session.saver.state(ref.path);
      if (upload.kind === 'uploading') {
        this.statusBar.text = '$(sync~spin) DATAMIMIC: Saving…';
        this.statusBar.tooltip = `Uploading ${ref.path} to the platform.`;
      } else if (ref.session.locks.generation(ref.path)) {
        this.statusBar.text = '$(edit) DATAMIMIC: Edit lock held';
        this.statusBar.tooltip = `You hold the edit lock for ${ref.path}.`;
      } else {
        this.statusBar.text = '$(check) DATAMIMIC: Synced';
        this.statusBar.tooltip = `${ref.path} is synced with the platform.`;
      }
      this.statusBar.backgroundColor = undefined;
      this.statusBar.show();
      return;
    }

    switch (notice.kind) {
      case 'conflict':
        this.statusBar.text = '$(warning) DATAMIMIC: Conflict';
        this.statusBar.tooltip = 'Click to resolve sync conflict.';
        this.statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
        break;
      case 'uploadFailed':
        this.statusBar.text = '$(error) DATAMIMIC: Save failed';
        this.statusBar.tooltip = uploadFailureText(notice.failure, notice.message);
        this.statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
        break;
      case 'lockedBy':
        this.statusBar.text = `$(lock) DATAMIMIC: Locked (${ownerText(notice.ownerName, notice.relation)})`;
        this.statusBar.tooltip = 'Click to take over edit lock.';
        this.statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
        break;
      case 'platformUpdated':
        this.statusBar.text = '$(cloud-download) DATAMIMIC: Platform updated';
        this.statusBar.tooltip = 'A newer version exists on the platform.';
        this.statusBar.backgroundColor = undefined;
        break;
      case 'liveUpdatesDown':
        this.statusBar.text = '$(plug) DATAMIMIC: Live updates down';
        this.statusBar.tooltip = liveUpdatesText(notice.state);
        this.statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
        break;
    }
    this.statusBar.show();
  }

  dispose(): void {
    this.watcher?.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
