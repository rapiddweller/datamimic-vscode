// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as vscode from 'vscode';
import { CursorMcpConfig } from '../core/mcp/cursorMcpConfig.js';
import {
  McpRenewalSchedule,
  type McpServerConfig,
  isRetryableMcpError,
} from '../core/mcp/mcpAccess.js';
import { encodeQueryValue } from '../core/platformHttp.js';
import type { ActiveWorkspace, DatamimicPlatformService } from './platformService.js';

export const MCP_PROVIDER_ID = 'datamimic.platformMcp';

type CursorConfigMode = 'auto' | 'enabled' | 'disabled';

/**
 * Exposes the active DATAMIMIC Platform project to IDE MCP agents:
 * - Native VS Code MCP (`vscode.lm.registerMcpServerDefinitionProvider`, no files on disk)
 * - Optional Git-ignored `.cursor/mcp.json` entry (auto-enabled inside Cursor, cleaned up on disconnect)
 */
export class DatamimicMcpProvider
  implements vscode.McpServerDefinitionProvider<vscode.McpHttpServerDefinition>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeMcpServerDefinitions = this.changeEmitter.event;

  private readonly schedule = new McpRenewalSchedule();
  private renewalTimer: ReturnType<typeof setTimeout> | null = null;
  private cachedConfig: { projectId: string; origin: string; config: McpServerConfig } | null = null;
  private activeCursorConfig: { folderRoot: string; config: CursorMcpConfig } | null = null;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly platform: DatamimicPlatformService) {
    this.disposables.push(
      this.changeEmitter,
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

  private isEnabled(): boolean {
    return vscode.workspace.getConfiguration('datamimic').get<boolean>('mcp.enabled', true);
  }

  private shouldWriteCursorConfig(): boolean {
    if (!this.isEnabled()) {
      return false;
    }
    const mode = vscode.workspace
      .getConfiguration('datamimic')
      .get<CursorConfigMode>('mcp.cursorConfig', 'auto');
    if (mode === 'disabled') {
      return false;
    }
    if (mode === 'enabled') {
      return true;
    }
    return vscode.env.appName.toLowerCase().includes('cursor');
  }

  async onContextChanged(): Promise<void> {
    this.clearTimer();
    this.schedule.reset();
    this.cachedConfig = null;
    this.unregisterCursorConfig();
    this.changeEmitter.fire();

    const workspace = this.platform.activeWorkspace;
    if (workspace && this.platform.authState.kind === 'signedIn' && this.shouldWriteCursorConfig()) {
      await this.publishForWorkspace(workspace, false);
    }
  }

  provideMcpServerDefinitions(): vscode.McpHttpServerDefinition[] {
    if (!this.isEnabled()) {
      return [];
    }
    const workspace = this.platform.activeWorkspace;
    if (!workspace || this.platform.authState.kind !== 'signedIn') {
      return [];
    }
    const url = `${workspace.identity.origin.value}/api/v2/mcp/projects/${encodeQueryValue(workspace.identity.projectId)}`;
    const label = `DATAMIMIC Platform (${workspace.identity.projectName})`;
    const headers =
      this.cachedConfig &&
      this.cachedConfig.projectId === workspace.identity.projectId &&
      this.cachedConfig.origin === workspace.identity.origin.value
        ? { ...this.cachedConfig.config.headers }
        : undefined;
    return [new vscode.McpHttpServerDefinition(label, vscode.Uri.parse(url), headers)];
  }

  async resolveMcpServerDefinition(
    server: vscode.McpHttpServerDefinition,
  ): Promise<vscode.McpHttpServerDefinition | undefined> {
    if (!this.isEnabled()) {
      return undefined;
    }
    const workspace = this.platform.activeWorkspace;
    if (!workspace || this.platform.authState.kind !== 'signedIn') {
      return undefined;
    }
    const config = await this.publishForWorkspace(workspace, true);
    if (!config) {
      return undefined;
    }
    server.uri = vscode.Uri.parse(config.url);
    server.headers = { ...config.headers };
    return server;
  }

  async reconnect(): Promise<void> {
    if (!this.isEnabled()) {
      void vscode.window.showInformationMessage(
        'DATAMIMIC MCP is disabled in settings (datamimic.mcp.enabled).',
      );
      return;
    }
    const workspace = this.platform.activeWorkspace;
    if (!workspace) {
      void vscode.window.showWarningMessage('Open a synced DATAMIMIC project folder to connect MCP.');
      return;
    }
    try {
      const config = await this.publishForWorkspace(workspace, true);
      if (config) {
        this.changeEmitter.fire();
        const cursorNote = this.shouldWriteCursorConfig() ? ' and .cursor/mcp.json updated' : '';
        void vscode.window.showInformationMessage(
          `DATAMIMIC MCP ready for "${workspace.identity.projectName}"${cursorNote} (token expires ${config.expiresAt.toISOString()}).`,
        );
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(`DATAMIMIC MCP reconnect failed: ${detail}`);
    }
  }

  private async publishForWorkspace(
    workspace: ActiveWorkspace,
    rethrow: boolean,
  ): Promise<McpServerConfig | null> {
    const writeCursor = this.shouldWriteCursorConfig();
    const cursorConfig = writeCursor ? this.cursorConfigFor(workspace.folder.root) : null;

    try {
      const config = await this.platform.mcpAccess.publish(
        workspace.identity.origin,
        workspace.identity.projectId,
        workspace.folder.root,
        (server) => {
          cursorConfig?.register(server);
        },
      );
      this.cachedConfig = {
        projectId: workspace.identity.projectId,
        origin: workspace.identity.origin.value,
        config,
      };
      this.scheduleNextRenewal({ server: config, retryable: false });
      this.platform.log(
        `Configured DATAMIMIC MCP for ${workspace.identity.projectName}${writeCursor ? ' (.cursor/mcp.json)' : ''} (expires ${config.expiresAt.toISOString()}).`,
      );
      return config;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.platform.log(`MCP setup failed: ${detail}`);
      this.scheduleNextRenewal({ server: null, retryable: isRetryableMcpError(error) });
      void vscode.window.showWarningMessage(`DATAMIMIC MCP setup failed: ${detail}`);
      if (rethrow) {
        throw error;
      }
      return null;
    }
  }

  private cursorConfigFor(folderRoot: string): CursorMcpConfig {
    if (this.activeCursorConfig && this.activeCursorConfig.folderRoot === folderRoot) {
      return this.activeCursorConfig.config;
    }
    this.unregisterCursorConfig();
    const config = new CursorMcpConfig(folderRoot);
    this.activeCursorConfig = { folderRoot, config };
    return config;
  }

  private unregisterCursorConfig(): void {
    const current = this.activeCursorConfig;
    if (!current) {
      return;
    }
    this.activeCursorConfig = null;
    try {
      current.config.unregister();
      this.platform.log(`Removed managed DATAMIMIC entry from .cursor/mcp.json in ${current.folderRoot}.`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.platform.log(`Failed to clean up .cursor/mcp.json: ${detail}`);
    }
  }

  private scheduleNextRenewal(outcome: { server: McpServerConfig | null; retryable: boolean }): void {
    this.clearTimer();
    const delayMs = this.schedule.next(outcome);
    if (delayMs === null) {
      return;
    }
    this.renewalTimer = setTimeout(() => {
      this.renewalTimer = null;
      void this.renewInBackground();
    }, delayMs);
    this.renewalTimer.unref?.();
  }

  private async renewInBackground(): Promise<void> {
    if (!this.isEnabled()) {
      return;
    }
    const workspace = this.platform.activeWorkspace;
    if (!workspace || this.platform.authState.kind !== 'signedIn') {
      return;
    }
    const config = await this.publishForWorkspace(workspace, false);
    if (config) {
      this.changeEmitter.fire();
    }
  }

  private clearTimer(): void {
    if (this.renewalTimer) {
      clearTimeout(this.renewalTimer);
      this.renewalTimer = null;
    }
  }

  shutdown(): void {
    this.clearTimer();
    this.unregisterCursorConfig();
  }

  dispose(): void {
    this.shutdown();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
