// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  type ConnectedWorkspace,
  type FileNotice,
  type OwnerRelation,
  StreamState,
  type SyncedFileRef,
  UploadFailure,
  type WorkspaceUpdate,
} from '../core/workspace/index.js';

export interface EditingHost {
  readonly activeWorkspace: ConnectedWorkspace | null;
  readonly onWorkspaceChanged: vscode.Event<ConnectedWorkspace | null>;
  readonly onWorkspaceUpdate: vscode.Event<{ workspace: ConnectedWorkspace; update: WorkspaceUpdate }>;
  syncedFile(uriOrPath: vscode.Uri | string): SyncedFileRef | null;
  log(message: string): void;
}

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
  /** Tracks the last session read-only state applied per TextEditor instance. */
  private editorReadOnlyState = new WeakMap<vscode.TextEditor, boolean>();
  /** Paths recently mutated via VS Code IDE actions so the FS watcher does not misclassify them as external changes. */
  private readonly recentIdeMutations = new Map<string, number>();
  private watcher: vscode.FileSystemWatcher | null = null;
  private missingPromptKey = '';
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly platform: EditingHost) {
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
      vscode.window.onDidChangeActiveTextEditor(() => {
        this.updateStatusBar();
        void this.syncActiveEditorReadOnly();
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => this.onDocumentClosed(doc)),
      vscode.workspace.onWillSaveTextDocument((event) => this.onWillSave(event)),
      vscode.workspace.onDidSaveTextDocument((doc) => this.onDocumentSaved(doc)),
      vscode.workspace.onDidCreateFiles((event) => this.onIdeFilesCreated(event.files)),
      vscode.workspace.onDidDeleteFiles((event) => this.onIdeFilesDeleted(event.files)),
      vscode.workspace.onDidRenameFiles((event) => this.onIdeFilesRenamed(event.files)),
    );
  }

  private onWorkspaceChanged(workspace: ConnectedWorkspace | null): void {
    this.watcher?.dispose();
    this.watcher = null;
    this.shownPaths.clear();
    this.editorReadOnlyState = new WeakMap<vscode.TextEditor, boolean>();
    this.missingPromptKey = '';

    if (workspace) {
      const pattern = new vscode.RelativePattern(workspace.paths.root, '**/*');
      const watcher = vscode.workspace.createFileSystemWatcher(pattern);
      watcher.onDidCreate((uri) => this.onFsChanged(uri, 'create'));
      watcher.onDidChange((uri) => this.onFsChanged(uri, 'change'));
      watcher.onDidDelete((uri) => this.onFsChanged(uri, 'delete'));
      this.watcher = watcher;
      this.syncVisibleEditors();
    }

    this.refreshUi();
  }

  private onWorkspaceUpdate(workspace: ConnectedWorkspace, update: WorkspaceUpdate): void {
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
      if (ref && ref.project.projectId === workspace.project.projectId) {
        nowShown.add(ref.path);
        if (!this.shownPaths.has(ref.path)) {
          workspace.workspace.applyFileEvent({ kind: 'visible', path: ref.path });
        }
      }
    }

    for (const prev of this.shownPaths) {
      if (!nowShown.has(prev)) {
        const local = workspace.paths.resolve(prev);
        const dirty =
          local !== null &&
          vscode.workspace.textDocuments.some(
            (doc) => doc.uri.scheme === 'file' && path.resolve(doc.uri.fsPath) === local && doc.isDirty,
          );
        workspace.workspace.applyFileEvent({ kind: 'hidden', path: prev, unsavedEdits: dirty });
      }
    }

    this.shownPaths.clear();
    for (const p of nowShown) {
      this.shownPaths.add(p);
    }
    this.updateStatusBar();
    void this.syncActiveEditorReadOnly();
  }

  private onDocumentClosed(doc: vscode.TextDocument): void {
    const active = this.platform.activeWorkspace;
    const ref = this.platform.syncedFile(doc.uri);
    if (!active || !ref) {
      return;
    }
    this.shownPaths.delete(ref.path);
    active.workspace.applyFileEvent({ kind: 'hidden', path: ref.path, unsavedEdits: false });
    this.updateStatusBar();
  }

  private onWillSave(event: vscode.TextDocumentWillSaveEvent): void {
    const active = this.platform.activeWorkspace;
    const ref = this.platform.syncedFile(event.document.uri);
    if (!active || !ref) {
      return;
    }
    const state = active.workspace.getFileState(ref.path);
    if (state.readOnly) {
      const msg = readOnlyDetail(ref.path, state.readOnlyReason, state.projectRole);
      void vscode.window.showWarningMessage(msg);
      event.waitUntil(Promise.reject(new Error(msg)));
      return;
    }
    if (state.access.kind === 'lockedBy') {
      const { ownerName, relation, generation } = state.access;
      void vscode.window
        .showWarningMessage(
          `${ref.path} is locked by ${ownerText(ownerName, relation)}. Take over the lock before saving.`,
          'Take Over…',
        )
        .then((choice) => {
          if (choice === 'Take Over…') {
            void this.takeOverLock(ref, ownerName, relation, generation);
          }
        });
      event.waitUntil(Promise.reject(new Error(`${ref.path} is locked by ${ownerText(ownerName, relation)}.`)));
      return;
    } else if (state.access.kind === 'acquiring') {
      active.workspace.requestLeaseIfNeeded(ref.path);
    }
  }

  private onDocumentSaved(doc: vscode.TextDocument): void {
    const active = this.platform.activeWorkspace;
    const ref = this.platform.syncedFile(doc.uri);
    if (!active || !ref) {
      return;
    }
    this.markIdeMutation(ref.localPath);
    active.workspace.applyFileEvent({ kind: 'localChanged', path: ref.path });
    this.refreshUi();
  }

  private onIdeFilesCreated(files: readonly vscode.Uri[]): void {
    const active = this.platform.activeWorkspace;
    if (!active) {
      return;
    }
    for (const uri of files) {
      const ref = this.platform.syncedFile(uri);
      if (!ref) {
        continue;
      }
      this.markIdeMutation(ref.localPath);
      try {
        if (fs.statSync(ref.localPath).isDirectory()) {
          active.workspace.applyFileEvent({ kind: 'directoryCreated', path: ref.path });
        } else {
          active.workspace.applyFileEvent({ kind: 'localChanged', path: ref.path });
        }
      } catch {
        // Ignore vanished path.
      }
    }
  }

  private onIdeFilesDeleted(files: readonly vscode.Uri[]): void {
    const active = this.platform.activeWorkspace;
    if (!active) {
      return;
    }
    for (const uri of files) {
      const ref = this.platform.syncedFile(uri);
      if (!ref) {
        continue;
      }
      this.markIdeMutation(ref.localPath);
      active.workspace.applyFileEvent({ kind: 'deleted', path: ref.path });
    }
  }

  private onIdeFilesRenamed(files: readonly { oldUri: vscode.Uri; newUri: vscode.Uri }[]): void {
    const active = this.platform.activeWorkspace;
    if (!active) {
      return;
    }
    for (const { oldUri, newUri } of files) {
      const from = this.platform.syncedFile(oldUri);
      const to = this.platform.syncedFile(newUri);
      if (from) {
        this.markIdeMutation(from.localPath);
      }
      if (to) {
        this.markIdeMutation(to.localPath);
      }
      if (from && to && from.project.projectId === to.project.projectId) {
        active.workspace.applyFileEvent({ kind: 'moved', from: from.path, to: to.path });
      } else {
        if (from) {
          active.workspace.applyFileEvent({ kind: 'deleted', path: from.path });
        }
        if (to) {
          try {
            if (fs.statSync(to.localPath).isDirectory()) {
              active.workspace.applyFileEvent({ kind: 'directoryCreated', path: to.path });
            } else {
              active.workspace.applyFileEvent({ kind: 'localChanged', path: to.path });
            }
          } catch {
            // Ignore vanished target.
          }
        }
      }
    }
  }

  private onFsChanged(uri: vscode.Uri, kind: 'create' | 'change' | 'delete'): void {
    const active = this.platform.activeWorkspace;
    const ref = this.platform.syncedFile(uri);
    if (!active || !ref) {
      return;
    }
    if (this.wasRecentIdeMutation(ref.localPath)) {
      return;
    }
    if (kind === 'delete') {
      // External deletion: reconcile reports missing files and asks before deleting on the platform.
      active.workspace.applyFileEvent({ kind: 'externalChange' });
    } else {
      try {
        if (fs.statSync(ref.localPath).isDirectory()) {
          active.workspace.applyFileEvent({ kind: 'externalChange' });
        } else {
          active.workspace.applyFileEvent({ kind: 'localChanged', path: ref.path });
        }
      } catch {
        active.workspace.applyFileEvent({ kind: 'externalChange' });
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

  private async promptMissingFiles(workspace: ConnectedWorkspace, paths: Set<string>): Promise<void> {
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
        await workspace.workspace.resolveFileIssue({ kind: 'restoreMissing', paths: sorted });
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
          await workspace.workspace.resolveFileIssue({ kind: 'deleteMissing', paths: sorted });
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
    const active = this.platform.activeWorkspace;
    const ref = this.platform.syncedFile(document.uri);
    if (!active || !ref) {
      return [];
    }
    const top = new vscode.Range(0, 0, 0, 0);
    const state = active.workspace.getFileState(ref.path);
    if (state.readOnly) {
      const roleLabel = formatRoleLabel(state.projectRole);
      const title =
        state.readOnlyReason === 'role'
          ? `DATAMIMIC: Read-only (${roleLabel ? `Role: ${roleLabel} — ` : ''}Editor or Owner required to edit)`
          : 'DATAMIMIC: Shared from a global project (read-only)';
      return [
        new vscode.CodeLens(top, {
          title,
          command: '',
        }),
      ];
    }
    if (!state.notice) {
      return [];
    }
    return this.lensesForNotice(top, ref, state.notice);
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
    const active = this.platform.activeWorkspace;
    const ref = this.platform.syncedFile(uri);
    if (!active || !ref) {
      return undefined;
    }
    const state = active.workspace.getFileState(ref.path);
    if (state.readOnly) {
      return new vscode.FileDecoration('RO', 'Shared from a global DATAMIMIC project (read-only)');
    }
    const notice = state.notice;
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
    const active = this.platform.activeWorkspace;
    const ref = this.resolveTargetRef(localPath);
    if (!active || !ref) {
      return;
    }
    try {
      await active.workspace.resolveFileIssue({ kind: 'keepLocal', path: ref.path });
      this.refreshUi();
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not keep your version: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async usePlatformVersion(localPath?: string): Promise<void> {
    const active = this.platform.activeWorkspace;
    const ref = this.resolveTargetRef(localPath);
    if (!active || !ref) {
      return;
    }
    try {
      await active.workspace.resolveFileIssue({ kind: 'usePlatform', path: ref.path });
      await vscode.commands.executeCommand('workbench.action.files.revert');
      this.refreshUi();
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not load the platform version: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async retryUpload(localPath?: string): Promise<void> {
    const active = this.platform.activeWorkspace;
    const ref = this.resolveTargetRef(localPath);
    if (!active || !ref) {
      return;
    }
    await active.workspace.resolveFileIssue({ kind: 'retryUpload', path: ref.path });
    this.refreshUi();
  }

  async takeOverLockFromCommand(localPath?: string): Promise<void> {
    const active = this.platform.activeWorkspace;
    const ref = this.resolveTargetRef(localPath);
    if (!active || !ref) {
      return;
    }
    const notice = active.workspace.getFileState(ref.path).notice;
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
    const active = this.platform.activeWorkspace;
    if (!active || active.project.projectId !== ref.project.projectId) {
      return;
    }
    const answer = await vscode.window.showWarningMessage(
      `${ownerText(ownerName, relation)} holds the edit lock for ${path.basename(ref.path)}. Taking it over discards their changes that are not saved to the platform yet.`,
      { modal: true },
      'Take Over',
    );
    if (answer !== 'Take Over') {
      return;
    }
    try {
      await active.workspace.resolveFileIssue({ kind: 'takeOverLock', path: ref.path, generation });
      this.refreshUi();
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Take over failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async showActiveFileActions(): Promise<void> {
    const active = this.platform.activeWorkspace;
    const ref = this.resolveTargetRef();
    if (!active || !ref) {
      return;
    }
    const items: Array<vscode.QuickPickItem & { action: () => Promise<void> | void }> = [];
    const notice = active.workspace.getFileState(ref.path).notice;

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
        action: () => active.workspace.reconnect(),
      });
    }

    items.push({
      label: '$(sync) Sync project now',
      action: async () => {
        await active.workspace.refreshAndSync();
      },
    });

    const picked = await vscode.window.showQuickPick(items, {
      title: `DATAMIMIC: ${ref.path}`,
    });
    if (picked) {
      await picked.action();
    }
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
    void this.syncActiveEditorReadOnly();
  }

  private async syncActiveEditorReadOnly(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const active = this.platform.activeWorkspace;
    if (!editor || !active) {
      return;
    }
    const ref = this.platform.syncedFile(editor.document.uri);
    if (!ref) {
      return;
    }
    const state = active.workspace.getFileState(ref.path);
    const shouldBeReadOnly = state.readOnly || state.access.kind === 'lockedBy';
    this.syncFileMode(ref.localPath, shouldBeReadOnly);
    if (this.editorReadOnlyState.get(editor) === shouldBeReadOnly) {
      return;
    }
    this.editorReadOnlyState.set(editor, shouldBeReadOnly);
    await vscode.commands.executeCommand(
      shouldBeReadOnly
        ? 'workbench.action.files.setActiveEditorReadonlyInSession'
        : 'workbench.action.files.setActiveEditorWriteableInSession',
    );
  }

  private syncFileMode(localPath: string, readOnly: boolean): void {
    try {
      const currentMode = fs.statSync(localPath).mode & 0o777;
      const targetMode = readOnly ? 0o444 : 0o644;
      if (currentMode !== targetMode) {
        this.markIdeMutation(localPath);
        fs.chmodSync(localPath, targetMode);
      }
    } catch {
      // File may not exist locally yet.
    }
  }

  private updateStatusBar(): void {
    const workspace = this.platform.activeWorkspace;
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    const ref = activeUri ? this.platform.syncedFile(activeUri) : null;
    if (!workspace || !ref) {
      if (!workspace) {
        this.statusBar.hide();
        return;
      }
      this.statusBar.text = `$(cloud) DATAMIMIC: ${workspace.identity.projectName}`;
      this.statusBar.tooltip = `Connected to ${workspace.identity.origin.value} (stream: ${workspace.workspace.streamState})`;
      this.statusBar.backgroundColor = undefined;
      this.statusBar.show();
      return;
    }

    const state = workspace.workspace.getFileState(ref.path);
    if (state.readOnly) {
      const roleLabel = formatRoleLabel(state.projectRole);
      this.statusBar.text =
        state.readOnlyReason === 'role' && roleLabel
          ? `$(lock) DATAMIMIC: Read-only (${roleLabel})`
          : '$(lock) DATAMIMIC: Read-only';
      this.statusBar.tooltip =
        state.readOnlyReason === 'role'
          ? `${roleLabel ? `Your project role is ${roleLabel}. ` : ''}Editor or Owner role is required to edit files.`
          : 'Shared from a global project; read-only here.';
      this.statusBar.backgroundColor = undefined;
      this.statusBar.show();
      return;
    }

    const notice = state.notice;
    if (!notice) {
      if (state.upload.kind === 'uploading') {
        this.statusBar.text = '$(sync~spin) DATAMIMIC: Saving…';
        this.statusBar.tooltip = `Uploading ${ref.path} to the platform.`;
      } else if (state.lockHeld) {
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

function formatRoleLabel(role: string | null | undefined): string | null {
  if (!role) {
    return null;
  }
  return role.charAt(0).toUpperCase() + role.slice(1).toLowerCase();
}

function readOnlyDetail(projectPath: string, reason?: 'role' | 'platform', role?: string | null): string {
  if (reason === 'role') {
    const roleLabel = formatRoleLabel(role);
    return roleLabel
      ? `${projectPath} is read-only (role: ${roleLabel}; Editor or Owner required to edit).`
      : `${projectPath} is read-only because your project role does not allow editing.`;
  }
  return `${projectPath} is shared from a global project and is read-only on the platform.`;
}
