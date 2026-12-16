// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import {
  type AuthSessionContext,
  type PlatformTransport,
  type ProjectRef,
  encodeQueryValue,
  projectRefsEqual,
} from '../platform/index.js';
import { CursorMcpConfig } from './cursorMcpConfig.js';
import {
  McpAccess,
  type McpCredentialStore,
  McpCredentialLock,
  McpRenewalSchedule,
  type McpServerConfig,
  ProjectTokensApi,
  isRetryableMcpError,
} from './mcpAccess.js';

/** The synced project that MCP agents can use. [root] is the local project folder. */
export interface McpTarget {
  readonly project: ProjectRef;
  readonly projectName: string;
  readonly root: string;
}

/** Host settings read at the time of each operation. */
export interface McpSettings {
  readonly enabled: boolean;
  /** True when the managed, Git-ignored `.cursor/mcp.json` entry must exist. */
  readonly writeCursorConfig: boolean;
}

/**
 * Project-scoped MCP server definition for a native host.
 * [headers] carries a credential. Only the MCP host adapter can use it; it must never be logged.
 */
export interface McpDefinition {
  readonly label: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface McpServiceOptions {
  readonly access: McpAccess;
  readonly currentAuthContext: () => AuthSessionContext | null;
  readonly settings: () => McpSettings;
  readonly log: (message: string) => void;
  /** Reports a setup failure to the user. */
  readonly warn: (message: string) => void;
}

export interface CreateMcpServiceOptions extends Omit<McpServiceOptions, 'access' | 'currentAuthContext'> {
  readonly transport: Pick<PlatformTransport, 'http' | 'currentContext'>;
  readonly productCode: string;
  readonly store: McpCredentialStore;
  readonly lockDir: string;
}

export function createMcpService(options: CreateMcpServiceOptions): McpService {
  const access = new McpAccess(
    new ProjectTokensApi(options.transport.http),
    options.productCode,
    options.store,
    new McpCredentialLock(options.lockDir),
    options.warn,
  );
  return new McpService({ ...options, access, currentAuthContext: () => options.transport.currentContext() });
}

/**
 * Single owner of the MCP connection lifecycle: project binding, credential publication, renewal timer,
 * managed Cursor config, and change notification. Every publication binds to the target and
 * authenticated session that started it. An obsolete result cannot publish or schedule work.
 */
export class McpService {
  private readonly schedule = new McpRenewalSchedule();
  private readonly listeners = new Set<() => void>();
  private target: McpTarget | null = null;
  private cached: { project: ProjectRef; auth: AuthSessionContext; config: McpServerConfig } | null = null;
  private cursor: { root: string; config: CursorMcpConfig } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;
  private disposed = false;

  constructor(private readonly options: McpServiceOptions) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Binds the service to [target] (or none). Clears credentials, timers, and the managed Cursor config of the
   * previous binding. Publishes immediately only when the managed Cursor config is wanted.
   */
  async connect(target: McpTarget | null): Promise<void> {
    this.reset();
    this.target = target;
    this.notify();
    const settings = this.options.settings();
    if (target && settings.enabled && settings.writeCursorConfig && this.options.currentAuthContext()) {
      await this.publish(false);
    }
  }

  /** Ends the binding and all pending work. Safe to call repeatedly. */
  disconnect(): void {
    this.reset();
    this.target = null;
    this.notify();
  }

  /** The definition for the bound project, or null when disabled, signed out, or not bound. */
  getDefinition(): McpDefinition | null {
    const target = this.target;
    if (!this.options.settings().enabled || !target || !this.options.currentAuthContext()) {
      return null;
    }
    const cached = this.cached;
    const fresh = cached && projectRefsEqual(cached.project, target.project) && cached.auth.isCurrent();
    return {
      label: `DATAMIMIC Platform (${target.projectName})`,
      url: mcpUrl(target.project),
      ...(fresh ? { headers: { ...cached.config.headers } } : {}),
    };
  }

  /** Creates or renews the credential and returns the full definition. Throws when setup fails. */
  async resolve(): Promise<McpDefinition | null> {
    const target = this.target;
    if (!this.options.settings().enabled || !target || !this.options.currentAuthContext()) {
      return null;
    }
    const config = await this.publish(true);
    return config ? { label: `DATAMIMIC Platform (${target.projectName})`, url: config.url, headers: { ...config.headers } } : null;
  }

  /** Forces credential publication. Returns the expiry, or null when obsolete. Throws when setup fails. */
  async reconnect(): Promise<{ readonly expiresAt: Date } | null> {
    const config = await this.publish(true);
    if (config) {
      this.notify();
      return { expiresAt: config.expiresAt };
    }
    return null;
  }

  /** Stops the timer and removes the managed Cursor config. Safe to call repeatedly. */
  shutdown(): void {
    this.reset();
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
    this.target = null;
    this.listeners.clear();
  }

  private async publish(rethrow: boolean): Promise<McpServerConfig | null> {
    const target = this.target;
    const auth = this.options.currentAuthContext();
    if (!target || !auth || this.disposed) {
      return null;
    }
    const generation = this.generation;
    const isCurrent = (): boolean => !this.disposed && generation === this.generation && auth.isCurrent();
    const writeCursor = this.options.settings().writeCursorConfig;
    const cursor = writeCursor ? this.cursorConfigFor(target.root) : null;

    try {
      const config = await this.options.access.publish(
        target.project.origin,
        target.project.projectId,
        target.root,
        (server) => {
          if (isCurrent()) {
            cursor?.register(server);
          }
        },
      );
      if (!isCurrent()) {
        return null;
      }
      this.cached = { project: target.project, auth, config };
      this.scheduleNext({ server: config, retryable: false }, isCurrent);
      this.options.log(
        `Configured DATAMIMIC MCP for ${target.projectName}${writeCursor ? ' (.cursor/mcp.json)' : ''} (expires ${config.expiresAt.toISOString()}).`,
      );
      return config;
    } catch (error) {
      if (!isCurrent()) {
        return null;
      }
      const detail = error instanceof Error ? error.message : String(error);
      this.options.log(`MCP setup failed: ${detail}`);
      this.scheduleNext({ server: null, retryable: isRetryableMcpError(error) }, isCurrent);
      this.options.warn(`DATAMIMIC MCP setup failed: ${detail}`);
      if (rethrow) {
        throw error;
      }
      return null;
    }
  }

  private scheduleNext(outcome: { server: McpServerConfig | null; retryable: boolean }, isCurrent: () => boolean): void {
    this.clearTimer();
    const delayMs = this.schedule.next(outcome);
    if (delayMs === null) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!isCurrent() || !this.options.settings().enabled) {
        return;
      }
      void this.publish(false).then((config) => {
        if (config) {
          this.notify();
        }
      });
    }, delayMs);
    this.timer.unref?.();
  }

  private cursorConfigFor(root: string): CursorMcpConfig {
    if (this.cursor && this.cursor.root === root) {
      return this.cursor.config;
    }
    this.unregisterCursor();
    const config = new CursorMcpConfig(root);
    this.cursor = { root, config };
    return config;
  }

  private unregisterCursor(): void {
    const current = this.cursor;
    if (!current) {
      return;
    }
    this.cursor = null;
    try {
      current.config.unregister();
      this.options.log(`Removed managed DATAMIMIC entry from .cursor/mcp.json in ${current.root}.`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.options.log(`Failed to clean up .cursor/mcp.json: ${detail}`);
    }
  }

  /** Invalidates pending work and clears all state of the current binding. Idempotent. */
  private reset(): void {
    this.generation += 1;
    this.clearTimer();
    this.schedule.reset();
    this.cached = null;
    this.unregisterCursor();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}

function mcpUrl(project: ProjectRef): string {
  return `${project.origin.value}/api/v2/mcp/projects/${encodeQueryValue(project.projectId)}`;
}
