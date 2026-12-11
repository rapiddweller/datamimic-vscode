// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { sleep } from '../asyncUtils.js';
import type { AuthSessionContext } from '../platform/index.js';
import { PlatformErrorCode, PlatformException, isTransientError } from '../platformHttp.js';
import type { SessionService } from '../sessionService.js';
import type { FolderIdentity } from '../workspace/index.js';
import { DocumentUris, type LspApi } from './hostedLsp.js';
import { type LspStreamPair, openLspStreamBridge } from './lspStreamBridge.js';
import { Reconnector } from './reconnector.js';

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

/** Read-only mapping between local files and project paths. `ProjectFolder` satisfies it. */
export interface LspPathMapper {
  readonly root: string;
  resolve(projectPath: string): string | null;
  pathOf(localPath: string): string | null;
}

/** The project that the language server serves. The caller owns eligibility (valid stored identity). */
export interface LspTarget {
  readonly identity: FolderIdentity;
  readonly paths: LspPathMapper;
}

/** Everything the VS Code adapter needs to start one native language client. Holds no credentials. */
export interface LspClientSession {
  readonly projectName: string;
  readonly root: string;
  readonly rootUri: string;
  readonly initializationOptions: Readonly<Record<string, unknown>>;
  /** True when [localPath] belongs to the synced project folder. */
  isProjectFile(localPath: string): boolean;
  /** Canonical `datamimic://` URI for a local file, or null outside the project. */
  toProtocolUri(localPath: string): string | null;
  /** Local file path for a canonical URI of this project, or null. */
  toLocalPath(protocolUri: string): string | null;
  /** Opens the bound language server stream. Rejects when this session is obsolete. */
  openStream(): Promise<LspStreamPair>;
}

/** Host port implemented by the VS Code adapter. `start` resolves after the client initializes. */
export interface LspClientHost {
  start(session: LspClientSession): Promise<void>;
  stop(): Promise<void>;
}

export interface LspServiceOptions {
  readonly api: LspApi;
  readonly sessions: SessionService;
  readonly clientBindingId: string;
  readonly currentAuthContext: () => AuthSessionContext | null;
  readonly host: LspClientHost;
  readonly log: (message: string) => void;
  /** Called when a connect finds the language server turned off on the platform. */
  readonly onTurnedOff?: (identity: FolderIdentity) => void;
  readonly reconnectWaitsMs?: readonly number[];
  readonly enableChecks?: number;
  readonly enableCheckIntervalMs?: number;
}

const ENABLE_CHECKS = 9;
const ENABLE_CHECK_INTERVAL_MS = 5_000;

/**
 * Single owner of the hosted language server connection lifecycle:
 * state, reconnect, stale-work fencing, and cleanup. Allows exactly one current connection.
 * The VS Code `LanguageClient` stays behind [LspClientHost].
 */
export class LspService {
  private state: LspState = { status: 'SIGNED_OUT' };
  private readonly listeners = new Set<(state: LspState) => void>();
  private readonly reconnector: Reconnector;
  private target: LspTarget | null = null;
  private activeStream: LspStreamPair | null = null;
  private hostRunning = false;
  private generation = 0;
  private disposed = false;

  constructor(private readonly options: LspServiceOptions) {
    this.reconnector = new Reconnector(() => this.reconnect(), options.reconnectWaitsMs);
  }

  getState(): LspState {
    return this.state;
  }

  subscribe(listener: (state: LspState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Connects [target]. Any earlier connection ends first. Sets SIGNED_OUT or FAILED when not eligible. */
  async connect(target: LspTarget): Promise<void> {
    this.target = target;
    const auth = this.options.currentAuthContext();
    if (!auth) {
      this.reconnector.stop();
      await this.teardown();
      this.setState({ status: 'SIGNED_OUT', detail: 'Sign in to connect the DATAMIMIC language server.' });
      return;
    }
    await this.teardown();
    if (!target.identity.origin.equals(auth.origin)) {
      this.setState({ status: 'FAILED', detail: `This folder belongs to ${target.identity.origin.value}.` });
      return;
    }
    const status = await this.start(target, auth);
    if (status === 'TURNED_OFF') {
      this.options.onTurnedOff?.(target.identity);
    }
  }

  /** Cancels a pending retry, then connects [target] again. */
  async checkAgain(target: LspTarget): Promise<void> {
    this.reconnector.stop();
    await this.connect(target);
  }

  /** Ends the connection and any pending retry. Safe to call repeatedly. */
  async disconnect(): Promise<void> {
    this.target = null;
    this.reconnector.stop();
    await this.teardown();
    this.setState({ status: 'SIGNED_OUT' });
  }

  /** Enables the server on the platform, then waits until the platform reports it on. */
  async turnOn(target: LspTarget): Promise<void> {
    const auth = this.options.currentAuthContext();
    if (!auth) {
      return;
    }
    this.target = target;
    this.reconnector.stop();
    if (!(await this.setEnabled(target.identity, true, auth))) {
      return;
    }
    this.setState({ status: 'STARTING', detail: 'Waiting for the platform to report the language server on.' });
    const checks = this.options.enableChecks ?? ENABLE_CHECKS;
    const interval = this.options.enableCheckIntervalMs ?? ENABLE_CHECK_INTERVAL_MS;
    // Each platform process can cache "turned off" for up to 30 seconds.
    for (let attempt = 0; attempt < checks; attempt++) {
      if (attempt > 0) {
        await sleep(interval);
      }
      if (this.disposed || this.target !== target || !auth.isCurrent()) {
        return;
      }
      if ((await this.start(target, auth)) !== 'TURNED_OFF') {
        return;
      }
    }
    this.setState({
      status: 'TURNED_OFF',
      detail: 'Turned on, but the platform still reports it off. Check again in a minute.',
    });
  }

  async turnOff(target: LspTarget): Promise<void> {
    const auth = this.options.currentAuthContext();
    if (!auth) {
      return;
    }
    this.reconnector.stop();
    if (!(await this.setEnabled(target.identity, false, auth))) {
      return;
    }
    await this.teardown();
    this.setState({ status: 'TURNED_OFF', detail: `Turned off for ${target.identity.projectName}.` });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.target = null;
    this.reconnector.stop();
    this.listeners.clear();
    await this.teardown();
  }

  private async reconnect(): Promise<void> {
    const target = this.target;
    const auth = this.options.currentAuthContext();
    if (!target || !auth || this.disposed) {
      return;
    }
    await this.connect(target);
  }

  private async start(target: LspTarget, auth: AuthSessionContext): Promise<LspStatus> {
    const { identity, paths } = target;
    const projectId = identity.projectId;
    const myGen = ++this.generation;
    const isCurrent = (): boolean => !this.disposed && myGen === this.generation && auth.isCurrent();
    this.setState({ status: 'STARTING' });

    let init;
    try {
      init = await this.options.api.init(projectId);
    } catch (error) {
      if (!isCurrent()) {
        return this.state.status;
      }
      const reason = error instanceof Error ? error.message : String(error);
      this.options.log(`Language server init failed for ${projectId}: ${reason}`);
      if (error instanceof PlatformException && error.code === PlatformErrorCode.LSP_DISABLED) {
        this.reconnector.reset();
        this.setState({ status: 'TURNED_OFF', detail: `Turned off for ${identity.projectName} on the platform.` });
      } else if (this.reconnector.retrying && isTransientError(error)) {
        this.setState({ status: 'RECONNECTING', detail: `${reason} Trying again.` });
        this.reconnector.retry();
      } else {
        this.reconnector.reset();
        this.setState({ status: 'FAILED', detail: reason });
      }
      return this.state.status;
    }

    if (!isCurrent()) {
      return this.state.status;
    }

    const session: LspClientSession = {
      projectName: identity.projectName,
      root: paths.root,
      rootUri: init.rootUri,
      initializationOptions: init.rawBody,
      isProjectFile: (localPath) => paths.pathOf(localPath) !== null,
      toProtocolUri: (localPath) => {
        const rel = paths.pathOf(localPath);
        return rel === null ? null : DocumentUris.of(projectId, rel);
      },
      toLocalPath: (protocolUri) => {
        const rel = DocumentUris.pathOf(protocolUri, projectId);
        return rel === null ? null : paths.resolve(rel);
      },
      openStream: async () => {
        if (!isCurrent()) {
          throw new Error('The language server connection is obsolete.');
        }
        const stream = await openLspStreamBridge({
          sessions: this.options.sessions,
          clientBindingId: this.options.clientBindingId,
          projectId,
          onRejected: () => {
            if (isCurrent()) {
              void this.rejected();
            }
          },
          onLink: (link) => {
            if (!isCurrent()) {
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
          log: (msg) => this.options.log(`[LSP] ${msg}`),
        });
        if (!isCurrent()) {
          stream.close();
          throw new Error('The language server connection is obsolete.');
        }
        this.activeStream = stream;
        return stream;
      },
    };

    this.hostRunning = true;
    this.setState({ status: 'READY', detail: 'Starting hosted language server…' });
    try {
      await this.options.host.start(session);
      if (isCurrent() && this.state.status !== 'CONNECTED') {
        this.setState({ status: 'CONNECTED', detail: `Connected to ${identity.origin.value}` });
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.options.log(`Language client start failed: ${reason}`);
      if (isCurrent() && this.state.status !== 'FAILED' && this.state.status !== 'TURNED_OFF') {
        this.setState({ status: 'RECONNECTING', detail: `${reason} Trying again.` });
        this.reconnector.retry();
      }
    }
    return this.state.status;
  }

  private async rejected(): Promise<void> {
    this.reconnector.stop();
    await this.teardown();
    this.setState({
      status: 'FAILED',
      detail: 'The platform refused the connection: turned off for this project, or access denied.',
    });
  }

  private async setEnabled(identity: FolderIdentity, enabled: boolean, auth: AuthSessionContext): Promise<boolean> {
    try {
      await this.options.api.setEnabled(identity.projectId, enabled);
      if (!auth.isCurrent()) {
        return false;
      }
      this.options.log(`Language server of ${identity.projectId} turned ${enabled ? 'on' : 'off'}.`);
      return true;
    } catch (error) {
      if (auth.isCurrent()) {
        this.setState({
          status: 'FAILED',
          detail: `Could not change the setting on the platform: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      return false;
    }
  }

  /** Invalidates all pending work, closes the stream, and stops the host. Idempotent. */
  private async teardown(): Promise<void> {
    this.generation += 1;
    const stream = this.activeStream;
    this.activeStream = null;
    stream?.close();
    if (this.hostRunning) {
      this.hostRunning = false;
      try {
        await this.options.host.stop();
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  private setState(next: LspState): void {
    if (this.disposed) {
      return;
    }
    this.state = next;
    for (const listener of [...this.listeners]) {
      listener(next);
    }
  }
}
