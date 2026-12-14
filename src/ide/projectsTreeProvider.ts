// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import * as vscode from 'vscode';
import type { PlatformOrigin, PlatformProject } from '../core/platform/index.js';
import type { ConnectedWorkspace } from '../core/workspace/index.js';
import type { AuthState } from './platformSessionAdapter.js';

export interface ProjectsTreeHost {
  readonly authState: AuthState;
  readonly onAuthChanged: vscode.Event<AuthState>;
  readonly onWorkspaceChanged: vscode.Event<ConnectedWorkspace | null>;
  listProjects(): Promise<PlatformProject[]>;
  detectedOrigin(): PlatformOrigin | null;
  activeProjectId(): string | null;
  log(message: string): void;
}

export type ProjectTreeNode =
  | { readonly kind: 'account'; readonly label: string; readonly description: string }
  | { readonly kind: 'notice'; readonly label: string; readonly tooltip: string }
  | { readonly kind: 'project'; readonly project: PlatformProject; readonly active: boolean };

/** Activity Bar tree listing all projects visible to the signed-in DATAMIMIC account. */
export class ProjectsTreeProvider implements vscode.TreeDataProvider<ProjectTreeNode>, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<ProjectTreeNode | undefined>();
  public readonly onDidChangeTreeData = this.changeEmitter.event;

  private cachedProjects: PlatformProject[] = [];
  private loadError: string | null = null;
  private loading = false;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly host: ProjectsTreeHost) {
    this.disposables.push(
      this.changeEmitter,
      host.onAuthChanged(() => {
        this.cachedProjects = [];
        this.loadError = null;
        void this.refresh();
      }),
      host.onWorkspaceChanged(() => {
        this.changeEmitter.fire(undefined);
      }),
    );
  }

  async refresh(): Promise<void> {
    if (this.host.authState.kind !== 'signedIn') {
      this.cachedProjects = [];
      this.loadError = null;
      this.changeEmitter.fire(undefined);
      return;
    }
    this.loading = true;
    this.loadError = null;
    this.changeEmitter.fire(undefined);
    try {
      this.cachedProjects = await this.host.listProjects();
    } catch (error) {
      this.loadError = error instanceof Error ? error.message : String(error);
      this.host.log(`Failed to list projects: ${this.loadError}`);
    } finally {
      this.loading = false;
      this.changeEmitter.fire(undefined);
    }
  }

  getTreeItem(node: ProjectTreeNode): vscode.TreeItem {
    switch (node.kind) {
      case 'account': {
        const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
        item.description = node.description;
        item.iconPath = new vscode.ThemeIcon('account');
        item.contextValue = 'datamimicAccount';
        return item;
      }
      case 'notice': {
        const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None);
        item.tooltip = node.tooltip;
        item.iconPath = new vscode.ThemeIcon('warning');
        item.contextValue = 'datamimicNotice';
        return item;
      }
      case 'project': {
        const item = new vscode.TreeItem(node.project.name, vscode.TreeItemCollapsibleState.None);
        item.description = node.active ? 'Connected' : node.project.id.slice(0, 8);
        item.tooltip = `${node.project.name}\nID: ${node.project.id}`;
        item.iconPath = new vscode.ThemeIcon(node.active ? 'folder-active' : 'folder');
        item.contextValue = 'datamimicProject';
        item.command = {
          command: 'datamimic.openProject',
          title: 'Open Project',
          arguments: [node],
        };
        return item;
      }
    }
  }

  async getChildren(element?: ProjectTreeNode): Promise<ProjectTreeNode[]> {
    if (element) {
      return [];
    }
    const auth = this.host.authState;
    if (auth.kind !== 'signedIn') {
      return [];
    }

    const items: ProjectTreeNode[] = [
      {
        kind: 'account',
        label: auth.user.email,
        description: auth.origin.value.replace(/^https?:\/\//, ''),
      },
    ];

    const detectedOrigin = this.host.detectedOrigin();
    if (detectedOrigin && !detectedOrigin.equals(auth.origin)) {
      items.push({
        kind: 'notice',
        label: `Window folder belongs to ${detectedOrigin.value}`,
        tooltip: 'Sign in to that platform to connect this folder.',
      });
    }

    if (this.loading) {
      items.push({
        kind: 'notice',
        label: 'Loading projects…',
        tooltip: 'Fetching projects from the DATAMIMIC Platform.',
      });
      return items;
    }

    if (this.loadError) {
      items.push({
        kind: 'notice',
        label: `Failed to load projects: ${this.loadError}`,
        tooltip: this.loadError,
      });
      return items;
    }

    const activeId = this.host.activeProjectId();
    for (const project of this.cachedProjects) {
      items.push({
        kind: 'project',
        project,
        active: project.id === activeId,
      });
    }

    if (this.cachedProjects.length === 0) {
      items.push({
        kind: 'notice',
        label: 'No projects found on this platform.',
        tooltip: 'Create a project on the DATAMIMIC Platform, then refresh.',
      });
    }

    return items;
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
