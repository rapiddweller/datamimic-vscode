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
  readonly version: string;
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

function targetsEqual(a: McpTarget | null, b: McpTarget | null): boolean {
  if (!a || !b) {
    return a === b;
  }
  return projectRefsEqual(a.project, b.project) && a.projectName === b.projectName && a.root === b.root;
}

function settingsEqual(a: McpSettings | null, b: McpSettings): boolean {
  return a !== null && a.enabled === b.enabled && a.writeCursorConfig === b.writeCursorConfig;
}

/**
 * Single owner of the MCP connection lifecycle: project binding, credential publication, renewal timer,
 * managed Cursor config, and change notification. Every publication binds to the target and
 * authenticated session that started it. An obsolete result cannot publish or schedule work.
 */
export class McpService {
  readonly #options: McpServiceOptions;
  readonly #schedule = new McpRenewalSchedule();
  readonly #listeners = new Set<() => void>();
  #target: McpTarget | null = null;
  #boundAuthEpoch: number | null = null;
  #boundSettings: McpSettings | null = null;
  #cached: { project: ProjectRef; auth: AuthSessionContext; config: McpServerConfig; version: string } | null = null;
  #inFlightPublish: { generation: number; promise: Promise<McpServerConfig | null> } | null = null;
  #cursor: { root: string; config: CursorMcpConfig } | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #generation = 0;
  #credentialSeq = 0;
  #disposed = false;

  constructor(options: McpServiceOptions) {
    this.#options = options;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Binds the service to [target] (or none). Idempotent when target, auth epoch, and settings are unchanged.
   * Clears credentials, timers, and the managed Cursor config when the binding changes.
   * Publishes immediately only when the managed Cursor config is wanted.
   */
  async connect(target: McpTarget | null): Promise<void> {
    if (this.#disposed) {
      return;
    }
    const auth = this.#options.currentAuthContext();
    const authEpoch = auth ? auth.epoch : null;
    const settings = this.#options.settings();
    if (
      this.#boundSettings !== null &&
      targetsEqual(this.#target, target) &&
      this.#boundAuthEpoch === authEpoch &&
      settingsEqual(this.#boundSettings, settings)
    ) {
      return;
    }

    this.#reset();
    this.#target = target;
    this.#boundAuthEpoch = authEpoch;
    this.#boundSettings = { ...settings };
    this.#notify();
    if (target && settings.enabled && settings.writeCursorConfig && auth) {
      await this.#publish(false);
    }
  }

  /** Ends the binding and all pending work. Safe to call repeatedly. */
  disconnect(): void {
    this.#reset();
    this.#target = null;
    this.#boundAuthEpoch = null;
    this.#boundSettings = null;
    this.#notify();
  }

  /** The definition for the bound project, or null when disabled, signed out, or not bound. */
  getDefinition(): McpDefinition | null {
    const target = this.#target;
    if (!this.#options.settings().enabled || !target || !this.#options.currentAuthContext()) {
      return null;
    }
    const cached = this.#cached;
    const fresh = cached && projectRefsEqual(cached.project, target.project) && cached.auth.isCurrent();
    return Object.freeze({
      label: `DATAMIMIC Platform (${target.projectName})`,
      url: mcpUrl(target.project),
      version: fresh ? cached.version : `${target.project.projectId}:0`,
      ...(fresh ? { headers: Object.freeze({ ...cached.config.headers }) } : {}),
    });
  }

  /** Creates or renews the credential and returns the full definition. Throws when setup fails. */
  async resolve(): Promise<McpDefinition | null> {
    const target = this.#target;
    if (!this.#options.settings().enabled || !target || !this.#options.currentAuthContext()) {
      return null;
    }
    const config = await this.#publish(true);
    if (!config) {
      return null;
    }
    const version = this.#cached?.version ?? `${target.project.projectId}:${this.#credentialSeq}`;
    return Object.freeze({
      label: `DATAMIMIC Platform (${target.projectName})`,
      url: config.url,
      version,
      headers: Object.freeze({ ...config.headers }),
    });
  }

  /** Forces credential publication. Returns the expiry, or null when obsolete. Throws when setup fails. */
  async reconnect(): Promise<{ readonly expiresAt: Date } | null> {
    const config = await this.#publish(true);
    if (config) {
      this.#notify();
      return { expiresAt: config.expiresAt };
    }
    return null;
  }

  /** Stops the timer and removes the managed Cursor config. Safe to call repeatedly. */
  shutdown(): void {
    this.#reset();
  }

  dispose(): void {
    this.#disposed = true;
    this.#reset();
    this.#target = null;
    this.#boundAuthEpoch = null;
    this.#boundSettings = null;
    this.#listeners.clear();
  }

  async #publish(rethrow: boolean): Promise<McpServerConfig | null> {
    const target = this.#target;
    const auth = this.#options.currentAuthContext();
    if (!target || !auth || this.#disposed) {
      return null;
    }
    const generation = this.#generation;
    if (this.#inFlightPublish && this.#inFlightPublish.generation === generation) {
      try {
        return await this.#inFlightPublish.promise;
      } catch (error) {
        if (rethrow) {
          throw error;
        }
        return null;
      }
    }

    const isCurrent = (): boolean => !this.#disposed && generation === this.#generation && auth.isCurrent();
    const writeCursor = this.#options.settings().writeCursorConfig;
    const cursor = writeCursor ? this.#cursorConfigFor(target.root) : null;

    const run = (async (): Promise<McpServerConfig | null> => {
      try {
        const config = await this.#options.access.publish(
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
        const prevSecret = this.#cached?.config.headers.Authorization;
        const nextSecret = config.headers.Authorization;
        if (!this.#cached || prevSecret !== nextSecret) {
          this.#credentialSeq += 1;
        }
        const version = `${target.project.projectId}:${this.#credentialSeq}`;
        this.#cached = { project: target.project, auth, config, version };
        this.#scheduleNext({ server: config, retryable: false }, isCurrent);
        this.#options.log(
          `Configured DATAMIMIC MCP for ${target.projectName}${writeCursor ? ' (.cursor/mcp.json)' : ''} (expires ${config.expiresAt.toISOString()}).`,
        );
        return config;
      } catch (error) {
        if (!isCurrent()) {
          return null;
        }
        const detail = error instanceof Error ? error.message : String(error);
        this.#options.log(`MCP setup failed: ${detail}`);
        this.#scheduleNext({ server: null, retryable: isRetryableMcpError(error) }, isCurrent);
        this.#options.warn(`DATAMIMIC MCP setup failed: ${detail}`);
        throw error;
      }
    })();

    this.#inFlightPublish = { generation, promise: run };
    const clearInFlight = () => {
      if (this.#inFlightPublish?.promise === run) {
        this.#inFlightPublish = null;
      }
    };
    try {
      return await run;
    } catch (error) {
      if (rethrow) {
        throw error;
      }
      return null;
    } finally {
      clearInFlight();
    }
  }

  #scheduleNext(outcome: { server: McpServerConfig | null; retryable: boolean }, isCurrent: () => boolean): void {
    this.#clearTimer();
    const delayMs = this.#schedule.next(outcome);
    if (delayMs === null) {
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (!isCurrent() || !this.#options.settings().enabled) {
        return;
      }
      void this.#publish(false).then((config) => {
        if (config) {
          this.#notify();
        }
      });
    }, delayMs);
    this.#timer.unref?.();
  }

  #cursorConfigFor(root: string): CursorMcpConfig {
    if (this.#cursor && this.#cursor.root === root) {
      return this.#cursor.config;
    }
    this.#unregisterCursor();
    const config = new CursorMcpConfig(root);
    this.#cursor = { root, config };
    return config;
  }

  #unregisterCursor(): void {
    const current = this.#cursor;
    if (!current) {
      return;
    }
    this.#cursor = null;
    try {
      current.config.unregister();
      this.#options.log(`Removed managed DATAMIMIC entry from .cursor/mcp.json in ${current.root}.`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.#options.log(`Failed to clean up .cursor/mcp.json: ${detail}`);
    }
  }

  /** Invalidates pending work and clears all state of the current binding. Idempotent. */
  #reset(): void {
    this.#generation += 1;
    this.#inFlightPublish = null;
    this.#clearTimer();
    this.#schedule.reset();
    this.#cached = null;
    this.#unregisterCursor();
  }

  #clearTimer(): void {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  #notify(): void {
    for (const listener of Array.from(this.#listeners)) {
      if (!this.#listeners.has(listener)) {
        continue;
      }
      try {
        listener();
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        this.#options.log(`MCP listener failed: ${detail}`);
      }
    }
  }
}

function mcpUrl(project: ProjectRef): string {
  return `${project.origin.value}/api/v2/mcp/projects/${encodeQueryValue(project.projectId)}`;
}
