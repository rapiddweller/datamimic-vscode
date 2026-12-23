// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as vscode from 'vscode';
import type { McpService, McpSettings, McpTarget } from '../core/mcp/index.js';

export const MCP_PROVIDER_ID = 'datamimic.platformMcp';

export interface McpProviderHost {
  readonly onAuthChanged: vscode.Event<unknown>;
  readonly onWorkspaceChanged: vscode.Event<unknown>;
  createService(settings: () => McpSettings): McpService;
  mcpTarget(): McpTarget | null;
  log(message: string): void;
}

type CursorConfigMode = 'auto' | 'enabled' | 'disabled';

function readSettings(): McpSettings {
  const config = vscode.workspace.getConfiguration('datamimic');
  const enabled = config.get<boolean>('mcp.enabled', true);
  const mode = config.get<CursorConfigMode>('mcp.cursorConfig', 'auto');
  const writeCursorConfig =
    enabled && (mode === 'enabled' || (mode === 'auto' && vscode.env.appName.toLowerCase().includes('cursor')));
  return { enabled, writeCursorConfig };
}

/**
 * VS Code adapter for MCP. It registers the native server definition provider and shows messages.
 * The McpService owns credentials, renewal, the managed `.cursor/mcp.json` entry, and cleanup.
 * Unsupported host: when `vscode.lm.registerMcpServerDefinitionProvider` is missing, only the Cursor entry works.
 */
export class DatamimicMcpProvider
  implements vscode.McpServerDefinitionProvider<vscode.McpHttpServerDefinition>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeMcpServerDefinitions = this.changeEmitter.event;

  private readonly service: McpService;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly platform: McpProviderHost) {
    this.service = platform.createService(readSettings);
    const unsubscribe = this.service.subscribe(() => this.changeEmitter.fire());
    this.disposables.push(
      this.changeEmitter,
      { dispose: unsubscribe },
      platform.onAuthChanged(() => {
        void this.onContextChanged();
      }),
      platform.onWorkspaceChanged(() => {
        void this.onContextChanged();
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (
          event.affectsConfiguration('datamimic.mcp.enabled') ||
          event.affectsConfiguration('datamimic.mcp.cursorConfig')
        ) {
          void this.onContextChanged();
        }
      }),
    );

    if (typeof vscode.lm?.registerMcpServerDefinitionProvider === 'function') {
      this.disposables.push(vscode.lm.registerMcpServerDefinitionProvider(MCP_PROVIDER_ID, this));
      this.platform.log('Registered native VS Code MCP server definition provider.');
    } else {
      this.platform.log('VS Code native MCP API is unavailable in this host version.');
    }
  }

  async onContextChanged(): Promise<void> {
    await this.service.connect(this.platform.mcpTarget());
  }

  provideMcpServerDefinitions(): vscode.McpHttpServerDefinition[] {
    const definition = this.service.getDefinition();
    return definition
      ? [
          new vscode.McpHttpServerDefinition(
            definition.label,
            vscode.Uri.parse(definition.url),
            definition.headers ? { ...definition.headers } : undefined,
            definition.version,
          ),
        ]
      : [];
  }

  async resolveMcpServerDefinition(
    server: vscode.McpHttpServerDefinition,
    token?: vscode.CancellationToken,
  ): Promise<vscode.McpHttpServerDefinition | undefined> {
    if (token?.isCancellationRequested) {
      return undefined;
    }
    const definition = await this.service.resolve();
    if (!definition || token?.isCancellationRequested) {
      return undefined;
    }
    server.uri = vscode.Uri.parse(definition.url);
    server.headers = { ...definition.headers };
    server.version = definition.version;
    return server;
  }

  async reconnect(): Promise<void> {
    if (!readSettings().enabled) {
      void vscode.window.showInformationMessage(
        'DATAMIMIC MCP is disabled in settings (datamimic.mcp.enabled).',
      );
      return;
    }
    const target = this.platform.mcpTarget();
    if (!target) {
      void vscode.window.showWarningMessage('Open a synced DATAMIMIC project folder to connect MCP.');
      return;
    }
    try {
      const result = await this.service.reconnect();
      if (result) {
        const cursorNote = readSettings().writeCursorConfig ? ' and .cursor/mcp.json updated' : '';
        void vscode.window.showInformationMessage(
          `DATAMIMIC MCP ready for "${target.projectName}"${cursorNote} (token expires ${result.expiresAt.toISOString()}).`,
        );
      } else {
        void vscode.window.showWarningMessage('Sign in to the DATAMIMIC Platform to connect MCP.');
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`DATAMIMIC MCP reconnect failed: ${detail}`);
    }
  }

  shutdown(): void {
    this.service.shutdown();
  }

  dispose(): void {
    this.service.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
