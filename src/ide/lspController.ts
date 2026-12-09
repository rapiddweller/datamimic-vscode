// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as vscode from 'vscode';
import {
  LanguageClient,
  type LanguageClientOptions,
  type ServerOptions,
  type StreamInfo,
} from 'vscode-languageclient/node.js';
import { sleep } from '../core/asyncUtils.js';
import { DocumentUris } from '../core/lsp/hostedLsp.js';
import { type LspStreamPair, openLspStreamBridge } from '../core/lsp/lspStreamBridge.js';
import { Reconnector } from '../core/lsp/reconnector.js';
import { PlatformErrorCode, PlatformException, isTransientError } from '../core/platformHttp.js';
import type { FolderIdentity, ProjectFolder } from '../core/workspace/projectFolder.js';
import type { DatamimicPlatformService } from './platformService.js';

export type LspStatus =
  | 'SIGNED_OUT'
  | 'STARTING'
  | 'TURNED_OFF'
  | 'READY'
  | 'CONNECTED'
  | 'RECONNECTING'
  | 'FAILED';

export interface LspState {
  readonly status: LspStatus;
  readonly detail?: string;
}

const ENABLE_CHECKS = 9;
const ENABLE_CHECK_INTERVAL_MS = 5_000;

/**
 * Connects VS Code's LanguageClient to the DATAMIMIC Platform's hosted language server
 * over WebSocket `/lsp/{projectId}`, translating synced XML files to canonical `datamimic://` URIs.
 */
export class HostedLanguageServerController implements vscode.Disposable {
  private readonly statusBar: vscode.StatusBarItem;
  private readonly lspOutput: vscode.OutputChannel;
  private readonly reconnector: Reconnector;
  private state: LspState = { status: 'SIGNED_OUT' };
  private client: LanguageClient | null = null;
  private activeStream: LspStreamPair | null = null;
  private generation = 0;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly platform: DatamimicPlatformService) {
    this.lspOutput = vscode.window.createOutputChannel('DATAMIMIC Language Server');
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
    this.statusBar.command = 'datamimic.lspMenu';
    this.reconnector = new Reconnector(() => this.connect());
    this.disposables.push(
      this.lspOutput,
      this.statusBar,
      platform.onAuthChanged(() => {
        void this.onContextChanged();
      }),
      platform.onWorkspaceChanged(() => {
        void this.onContextChanged();
      }),
    );
    this.renderStatusBar();
  }

  async onContextChanged(): Promise<void> {
    const auth = this.platform.authState;
    const detected = this.platform.detectedProject;
    if (!detected) {
      this.reconnector.stop();
      await this.disconnect();
      this.setState({ status: 'SIGNED_OUT' });
      this.statusBar.hide();
      return;
    }

    if (auth.kind !== 'signedIn') {
      this.reconnector.stop();
      await this.disconnect();
      this.setState({ status: 'SIGNED_OUT', detail: 'Sign in to connect the DATAMIMIC language server.' });
      return;
    }

    await this.connect();
  }

  async checkAgain(): Promise<void> {
    this.reconnector.stop();
    await this.connect();
  }

  async turnOn(): Promise<void> {
    const target = this.target();
    if (!target) {
      return;
    }
    this.reconnector.stop();
    if (!(await this.setEnabled(target.identity, true))) {
      return;
    }
    this.setState({ status: 'STARTING', detail: 'Waiting for the platform to report the language server on.' });
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Starting the DATAMIMIC language server…',
        cancellable: false,
      },
      async () => {
        // Each platform process can cache "turned off" for up to 30 seconds.
        for (let attempt = 0; attempt < ENABLE_CHECKS; attempt++) {
          if (attempt > 0) {
            await sleep(ENABLE_CHECK_INTERVAL_MS);
          }
          const result = await this.start(target.identity, target.folder);
          if (result !== 'TURNED_OFF') {
            return;
          }
        }
        this.setState({
          status: 'TURNED_OFF',
          detail: 'Turned on, but the platform still reports it off. Check again in a minute.',
        });
      },
    );
  }

  async turnOff(): Promise<void> {
    const target = this.target();
    if (!target) {
      return;
    }
    this.reconnector.stop();
    if (!(await this.setEnabled(target.identity, false))) {
      return;
    }
    await this.disconnect();
    this.setState({ status: 'TURNED_OFF', detail: `Turned off for ${target.identity.projectName}.` });
  }

  async showMenu(): Promise<void> {
    const target = this.target();
    if (!target) {
      void vscode.window.showInformationMessage('Open a synced DATAMIMIC project folder to use the language server.');
      return;
    }
    if (this.platform.authState.kind !== 'signedIn') {
      const choice = await vscode.window.showQuickPick(
        [{ label: '$(sign-in) Sign In to DATAMIMIC Platform', id: 'signIn' }],
        { title: 'DATAMIMIC Language Server' },
      );
      if (choice?.id === 'signIn') {
        await vscode.commands.executeCommand('datamimic.signIn');
      }
      return;
    }

    const items: Array<vscode.QuickPickItem & { id: string }> = [];
    if (this.state.status === 'TURNED_OFF') {
      items.push({
        label: '$(play) Turn On for This Project',
        description: 'Enables the hosted language server on the platform',
        id: 'turnOn',
      });
    } else {
      items.push({
        label: '$(debug-stop) Turn Off for This Project',
        description: 'Disables the hosted language server on the platform',
        id: 'turnOff',
      });
    }
    items.push(
      { label: '$(refresh) Check Again / Reconnect', id: 'checkAgain' },
      { label: '$(output) Show Language Server Output', id: 'output' },
    );

    const picked = await vscode.window.showQuickPick(items, {
      title: `DATAMIMIC LSP (${this.state.status.toLowerCase().replace('_', ' ')})`,
      placeHolder: this.state.detail,
    });
    switch (picked?.id) {
      case 'turnOn':
        await this.turnOn();
        break;
      case 'turnOff':
        await this.turnOff();
        break;
      case 'checkAgain':
        await this.checkAgain();
        break;
      case 'output':
        this.lspOutput.show(true);
        break;
    }
  }

  private target(): { identity: FolderIdentity; folder: ProjectFolder } | null {
    return this.platform.detectedProject;
  }

  private async connect(): Promise<void> {
    const target = this.target();
    if (!target) {
      return;
    }
    const auth = this.platform.authState;
    if (auth.kind !== 'signedIn') {
      return;
    }
    await this.disconnect();
    if (!target.identity.origin.equals(auth.origin)) {
      this.setState({
        status: 'FAILED',
        detail: `This folder belongs to ${target.identity.origin.value}.`,
      });
      return;
    }
    const status = await this.start(target.identity, target.folder);
    if (status === 'TURNED_OFF') {
      void this.notifyTurnedOff(target.identity);
    }
  }

  private async start(identity: FolderIdentity, folder: ProjectFolder): Promise<LspStatus> {
    const projectId = identity.projectId;
    const myGen = ++this.generation;
    this.setState({ status: 'STARTING' });

    let init;
    try {
      init = await this.platform.lsp.init(projectId);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.platform.log(`Language server init failed for ${projectId}: ${reason}`);
      if (error instanceof PlatformException && error.code === PlatformErrorCode.LSP_DISABLED) {
        this.reconnector.reset();
        this.setState({
          status: 'TURNED_OFF',
          detail: `Turned off for ${identity.projectName} on the platform.`,
        });
      } else if (this.reconnector.retrying && isTransientError(error)) {
        this.setState({ status: 'RECONNECTING', detail: `${reason} Trying again.` });
        this.reconnector.retry();
      } else {
        this.reconnector.reset();
        this.setState({ status: 'FAILED', detail: reason });
      }
      return this.state.status;
    }

    if (myGen !== this.generation) {
      return this.state.status;
    }

    const serverOptions: ServerOptions = async (): Promise<StreamInfo> => {
      const stream = await openLspStreamBridge({
        sessions: this.platform.sessions,
        clientBindingId: this.platform.clientBindingId,
        projectId,
        onRejected: () => {
          if (myGen === this.generation) {
            void this.rejected();
          }
        },
        onLink: (link) => {
          if (myGen !== this.generation) {
            return;
          }
          if (link === 'open') {
            this.reconnector.reset();
            this.setState({ status: 'CONNECTED', detail: `Connected to ${identity.origin.value}` });
          } else {
            this.setState({ status: 'RECONNECTING', detail: 'The connection was lost. Trying again.' });
            this.reconnector.retry();
          }
        },
        log: (msg) => this.platform.log(`[LSP] ${msg}`),
      });
      this.activeStream = stream;
      return { reader: stream.reader, writer: stream.writer };
    };

    const clientOptions: LanguageClientOptions = {
      documentSelector: [{ scheme: 'file', pattern: `${folder.root.replace(/\\/g, '/')}/**/*.xml` }],
      initializationOptions: init.rawBody,
      outputChannel: this.lspOutput,
      workspaceFolder: {
        uri: vscode.Uri.parse(init.rootUri),
        name: identity.projectName,
        index: 0,
      },
      uriConverters: {
        code2Protocol: (uri: vscode.Uri): string => {
          if (uri.scheme === 'file') {
            const rel = folder.pathOf(uri.fsPath);
            if (rel !== null) {
              return DocumentUris.of(projectId, rel);
            }
          }
          return uri.toString(true);
        },
        protocol2Code: (uriString: string): vscode.Uri => {
          const rel = DocumentUris.pathOf(uriString, projectId);
          if (rel !== null) {
            const local = folder.resolve(rel);
            if (local !== null) {
              return vscode.Uri.file(local);
            }
          }
          return vscode.Uri.parse(uriString);
        },
      },
      middleware: {
        didOpen: (document, next) => {
          if (document.uri.scheme !== 'file' || folder.pathOf(document.uri.fsPath) === null) {
            return Promise.resolve();
          }
          return next(document);
        },
        didChange: (event, next) => {
          if (event.document.uri.scheme !== 'file' || folder.pathOf(event.document.uri.fsPath) === null) {
            return Promise.resolve();
          }
          return next(event);
        },
        didSave: (document, next) => {
          if (document.uri.scheme !== 'file' || folder.pathOf(document.uri.fsPath) === null) {
            return Promise.resolve();
          }
          return next(document);
        },
        didClose: (document, next) => {
          if (document.uri.scheme !== 'file' || folder.pathOf(document.uri.fsPath) === null) {
            return Promise.resolve();
          }
          return next(document);
        },
      },
    };

    const client = new LanguageClient('datamimic-lsp', 'DATAMIMIC Language Server', serverOptions, clientOptions);
    this.client = client;
    this.setState({ status: 'READY', detail: 'Starting hosted language server…' });

    try {
      await client.start();
      if (myGen === this.generation && this.state.status !== 'CONNECTED') {
        this.setState({ status: 'CONNECTED', detail: `Connected to ${identity.origin.value}` });
      }
      return this.state.status;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.platform.log(`Language client start failed: ${reason}`);
      if (myGen === this.generation && this.state.status !== 'FAILED' && this.state.status !== 'TURNED_OFF') {
        this.setState({ status: 'RECONNECTING', detail: `${reason} Trying again.` });
        this.reconnector.retry();
      }
      return this.state.status;
    }
  }

  private async rejected(): Promise<void> {
    this.reconnector.stop();
    await this.disconnect();
    this.setState({
      status: 'FAILED',
      detail: 'The platform refused the connection: turned off for this project, or access denied.',
    });
  }

  private async setEnabled(identity: FolderIdentity, enabled: boolean): Promise<boolean> {
    try {
      await this.platform.lsp.setEnabled(identity.projectId, enabled);
      this.platform.log(`Language server of ${identity.projectId} turned ${enabled ? 'on' : 'off'}.`);
      return true;
    } catch (error) {
      this.setState({
        status: 'FAILED',
        detail: `Could not change the setting on the platform: ${error instanceof Error ? error.message : String(error)}`,
      });
      return false;
    }
  }

  private async disconnect(): Promise<void> {
    this.generation += 1;
    const prevStream = this.activeStream;
    this.activeStream = null;
    prevStream?.close();
    const prevClient = this.client;
    this.client = null;
    if (prevClient) {
      try {
        await prevClient.stop();
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  private async notifyTurnedOff(identity: FolderIdentity): Promise<void> {
    const choice = await vscode.window.showInformationMessage(
      `The language server is turned off for ${identity.projectName} on the platform, so XML completion and checks are disabled.`,
      'Turn On for This Project',
      'Check Again',
    );
    if (choice === 'Turn On for This Project') {
      await this.turnOn();
    } else if (choice === 'Check Again') {
      await this.checkAgain();
    }
  }

  private setState(next: LspState): void {
    this.state = next;
    this.renderStatusBar();
  }

  private renderStatusBar(): void {
    if (!this.platform.detectedProject) {
      this.statusBar.hide();
      return;
    }
    const labels: Record<LspStatus, string> = {
      SIGNED_OUT: '$(circle-slash) DATAMIMIC LSP: signed out',
      STARTING: '$(sync~spin) DATAMIMIC LSP: starting',
      TURNED_OFF: '$(circle-slash) DATAMIMIC LSP: off',
      READY: '$(pass-filled) DATAMIMIC LSP: ready',
      CONNECTED: '$(pass-filled) DATAMIMIC LSP: connected',
      RECONNECTING: '$(sync~spin) DATAMIMIC LSP: reconnecting',
      FAILED: '$(error) DATAMIMIC LSP: error',
    };
    this.statusBar.text = labels[this.state.status];
    this.statusBar.tooltip = this.state.detail ?? 'Click to configure the DATAMIMIC hosted language server.';
    this.statusBar.backgroundColor =
      this.state.status === 'FAILED' ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
    this.statusBar.show();
  }

  dispose(): void {
    this.reconnector.stop();
    void this.disconnect();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
