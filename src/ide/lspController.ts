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
import type { LspClientHost, LspClientSession, LspService, LspState, LspStatus, LspTarget } from '../core/lsp/index.js';
import type { FolderIdentity } from '../core/workspace/index.js';

export type { LspState, LspStatus };

export interface LspControllerHost {
  readonly onAuthChanged: vscode.Event<unknown>;
  readonly onWorkspaceChanged: vscode.Event<unknown>;
  isSignedIn(): boolean;
  createService(host: LspClientHost, onTurnedOff: (identity: FolderIdentity) => void): LspService;
  lspTarget(): LspTarget | null;
  log(message: string): void;
}

/**
 * VS Code adapter for the hosted language server. It owns the status bar, menu, prompts, and the
 * native LanguageClient. The LspService owns connection state, reconnect, and cleanup.
 */
export class HostedLanguageServerController implements vscode.Disposable, LspClientHost {
  private readonly statusBar: vscode.StatusBarItem;
  private readonly lspOutput: vscode.OutputChannel;
  private readonly service: LspService;
  private client: LanguageClient | null = null;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly platform: LspControllerHost) {
    this.lspOutput = vscode.window.createOutputChannel('DATAMIMIC Language Server');
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
    this.statusBar.command = 'datamimic.lspMenu';
    this.service = platform.createService(this, (identity) => {
      void this.notifyTurnedOff(identity);
    });
    const unsubscribe = this.service.subscribe(() => this.renderStatusBar());
    this.disposables.push(
      this.lspOutput,
      this.statusBar,
      { dispose: unsubscribe },
      platform.onAuthChanged(() => {
        void this.onContextChanged();
      }),
      platform.onWorkspaceChanged(() => {
        void this.onContextChanged();
      }),
    );
    this.renderStatusBar();
  }

  getState(): LspState {
    return this.service.getState();
  }

  async onContextChanged(): Promise<void> {
    const target = this.platform.lspTarget();
    if (!target) {
      await this.service.disconnect();
      this.statusBar.hide();
      return;
    }
    await this.service.connect(target);
  }

  async checkAgain(): Promise<void> {
    const target = this.platform.lspTarget();
    if (target) {
      await this.service.checkAgain(target);
    }
  }

  async turnOn(): Promise<void> {
    const target = this.platform.lspTarget();
    if (!target) {
      return;
    }
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Starting the DATAMIMIC language server…',
        cancellable: false,
      },
      () => this.service.turnOn(target),
    );
  }

  async turnOff(): Promise<void> {
    const target = this.platform.lspTarget();
    if (target) {
      await this.service.turnOff(target);
    }
  }

  async showMenu(): Promise<void> {
    const target = this.platform.lspTarget();
    const state = this.service.getState();
    if (!target) {
      void vscode.window.showInformationMessage('Open a synced DATAMIMIC project folder to use the language server.');
      return;
    }
    if (!this.platform.isSignedIn()) {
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
    if (state.status === 'TURNED_OFF') {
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
      title: `DATAMIMIC LSP (${state.status.toLowerCase().replace('_', ' ')})`,
      placeHolder: state.detail,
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

  /** Starts the native LanguageClient for one connection. Called only by the LspService. */
  async start(session: LspClientSession): Promise<void> {
    const serverOptions: ServerOptions = async (): Promise<StreamInfo> => {
      const stream = await session.openStream();
      return { reader: stream.reader, writer: stream.writer };
    };

    const inProject = (document: vscode.TextDocument): boolean =>
      document.uri.scheme === 'file' && session.isProjectFile(document.uri.fsPath);

    const clientOptions: LanguageClientOptions = {
      documentSelector: [{ scheme: 'file', pattern: `${session.root.replace(/\\/g, '/')}/**/*.xml` }],
      initializationOptions: session.initializationOptions,
      outputChannel: this.lspOutput,
      workspaceFolder: {
        uri: vscode.Uri.parse(session.rootUri),
        name: session.projectName,
        index: 0,
      },
      uriConverters: {
        code2Protocol: (uri: vscode.Uri): string =>
          (uri.scheme === 'file' ? session.toProtocolUri(uri.fsPath) : null) ?? uri.toString(true),
        protocol2Code: (uriString: string): vscode.Uri => {
          const local = session.toLocalPath(uriString);
          return local !== null ? vscode.Uri.file(local) : vscode.Uri.parse(uriString);
        },
      },
      middleware: {
        didOpen: (document, next) => (inProject(document) ? next(document) : Promise.resolve()),
        didChange: (event, next) => (inProject(event.document) ? next(event) : Promise.resolve()),
        didSave: (document, next) => (inProject(document) ? next(document) : Promise.resolve()),
        didClose: (document, next) => (inProject(document) ? next(document) : Promise.resolve()),
      },
    };

    const client = new LanguageClient('datamimic-lsp', 'DATAMIMIC Language Server', serverOptions, clientOptions);
    this.client = client;
    await client.start();
  }

  /** Stops the native LanguageClient. Safe to call repeatedly. */
  async stop(): Promise<void> {
    const prev = this.client;
    this.client = null;
    await prev?.stop();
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

  private renderStatusBar(): void {
    if (!this.platform.lspTarget()) {
      this.statusBar.hide();
      return;
    }
    const state = this.service.getState();
    const labels: Record<LspStatus, string> = {
      SIGNED_OUT: '$(circle-slash) DATAMIMIC LSP: signed out',
      STARTING: '$(sync~spin) DATAMIMIC LSP: starting',
      TURNED_OFF: '$(circle-slash) DATAMIMIC LSP: off',
      READY: '$(pass-filled) DATAMIMIC LSP: ready',
      CONNECTED: '$(pass-filled) DATAMIMIC LSP: connected',
      RECONNECTING: '$(sync~spin) DATAMIMIC LSP: reconnecting',
      FAILED: '$(error) DATAMIMIC LSP: error',
    };
    this.statusBar.text = labels[state.status];
    this.statusBar.tooltip = state.detail ?? 'Click to configure the DATAMIMIC hosted language server.';
    this.statusBar.backgroundColor =
      state.status === 'FAILED' ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
    this.statusBar.show();
  }

  dispose(): void {
    void this.service.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
