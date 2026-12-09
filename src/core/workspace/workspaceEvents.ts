// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type WebSocket from 'ws';
import { encodeQueryValue, openPlatformWebSocket } from '../platformHttp.js';
import type { SessionService, StoredSession } from '../sessionService.js';

export interface TransportConfig {
  readonly keepalive_interval_seconds: number;
  readonly stale_after_seconds: number;
}

export interface WorkspaceChangeItem {
  readonly path: string;
  readonly previous_path?: string | null;
}

export type OwnerRelation = 'this_client' | 'same_user_other_client' | 'other_user' | 'project_token';

export type LockProjection =
  | { readonly state: 'free' }
  | {
      readonly state: 'held';
      readonly owner_name?: string | null;
      readonly owner_relation: OwnerRelation;
      readonly lock_generation: string;
      readonly renew_after_seconds: number;
    };

export type WorkspaceEvent =
  | { readonly type: 'ping' }
  | {
      readonly type: 'snapshot';
      readonly tree_revision: string;
      readonly transport: TransportConfig;
      readonly locks: Record<string, LockProjection>;
    }
  | {
      readonly type: 'collaboration_changed';
      readonly locks: Record<string, LockProjection>;
    }
  | {
      readonly type: 'workspace_changed';
      readonly changes: WorkspaceChangeItem[];
    };

export enum StreamState {
  IDLE = 'IDLE',
  CONNECTING = 'CONNECTING',
  LIVE = 'LIVE',
  UNAVAILABLE = 'UNAVAILABLE',
  /** The platform refused the connection (HTTP 403); automatic retries stop. */
  REFUSED = 'REFUSED',
  SUPERSEDED = 'SUPERSEDED',
  CLOSED = 'CLOSED',
}

const DEFAULT_RECONNECT_DELAYS_MS = [250, 500, 1_000, 5_000, 15_000, 30_000];
const CLIENT_BINDING_SUPERSEDED = 4001;

/**
 * Receive-only workspace event stream of one platform project.
 * Lock state is unknown until the first snapshot arrives.
 */
export class WorkspaceEventStream {
  private socket: WebSocket | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastMessageAt = Date.now();
  private attempt = 0;
  private state: StreamState = StreamState.IDLE;
  private closed = false;
  private connectGeneration = 0;

  constructor(
    private readonly sessions: SessionService,
    private readonly clientBindingId: string,
    private readonly projectId: string,
    private readonly onEvent: (event: WorkspaceEvent) => void,
    private readonly onState: (state: StreamState) => void,
    private readonly log: (message: string) => void = () => {},
    private readonly reconnectDelaysMs: readonly number[] = DEFAULT_RECONNECT_DELAYS_MS,
  ) {
    if (reconnectDelaysMs.length === 0) {
      throw new Error('Reconnect delays must not be empty.');
    }
  }

  get currentState(): StreamState {
    return this.state;
  }

  /** Connects, or reconnects after giving up; a superseded or closed stream stays down. */
  start(): void {
    if (this.closed) {
      return;
    }
    if (this.state !== StreamState.IDLE && this.state !== StreamState.UNAVAILABLE && this.state !== StreamState.REFUSED) {
      return;
    }
    this.clearReconnect();
    this.attempt = 0;
    this.setState(StreamState.CONNECTING);
    this.connect();
  }

  /** Permanently closes the stream and cancels pending timers. */
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.clearReconnect();
    this.stopSocket();
    this.setState(StreamState.CLOSED);
  }

  private connect(): void {
    if (this.closed || this.state === StreamState.SUPERSEDED) {
      return;
    }
    const generation = ++this.connectGeneration;
    const session = this.sessions.current();
    if (!session) {
      this.setState(StreamState.UNAVAILABLE);
      return;
    }
    if (this.state !== StreamState.UNAVAILABLE) {
      this.setState(StreamState.CONNECTING);
    }

    const path = `/api/v2/projects/${encodeQueryValue(this.projectId)}/workspace/events?client_binding_id=${encodeQueryValue(this.clientBindingId)}`;
    const ws = openPlatformWebSocket(session, this.clientBindingId, path);
    let handshakeHandled = false;

    ws.on('open', () => {
      if (this.closed || generation !== this.connectGeneration) {
        ws.terminate();
        return;
      }
      this.stopSocket();
      this.socket = ws;
      this.lastMessageAt = Date.now();
    });

    ws.on('message', (data, isBinary) => {
      if (isBinary || !this.ownsSocket(ws, generation)) {
        return;
      }
      this.onMessage(data.toString('utf8'));
    });

    ws.on('unexpected-response', (_req, res) => {
      handshakeHandled = true;
      ws.terminate();
      if (this.closed || generation !== this.connectGeneration) {
        return;
      }
      this.onConnectFailed(session, res.statusCode ?? -1);
    });

    ws.on('close', (code) => {
      if (handshakeHandled) {
        return;
      }
      if (this.ownsSocket(ws, generation)) {
        this.onClosed(code);
      } else if (!this.closed && generation === this.connectGeneration && this.socket === null) {
        this.scheduleReconnect();
      }
    });

    ws.on('error', (error) => {
      if (handshakeHandled) {
        return;
      }
      if (this.closed || generation !== this.connectGeneration) {
        return;
      }
      this.log(`Live updates of ${this.projectId} failed: ${error.message}`);
      if (this.ownsSocket(ws, generation)) {
        this.onClosed(-1);
      } else if (this.socket === null) {
        ws.terminate();
        this.scheduleReconnect();
      }
    });
  }

  private onConnectFailed(session: StoredSession, statusCode: number): void {
    this.log(`Live updates of ${this.projectId} did not connect: HTTP ${statusCode}`);
    if (statusCode === 401) {
      this.setState(StreamState.UNAVAILABLE);
      void this.sessions.expire(session);
    } else if (statusCode === 403) {
      this.setState(StreamState.REFUSED);
    } else {
      this.scheduleReconnect();
    }
  }

  private onMessage(text: string): void {
    this.lastMessageAt = Date.now();
    let parsed: WorkspaceEvent;
    try {
      parsed = JSON.parse(text) as WorkspaceEvent;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
      return;
    }
    if (parsed.type !== 'ping') {
      this.attempt = 0;
    }
    if (parsed.type === 'snapshot') {
      this.setState(StreamState.LIVE);
      this.startWatchdog(parsed.transport);
    }
    this.onEvent(parsed);
  }

  private startWatchdog(transport: TransportConfig): void {
    this.clearWatchdog();
    const intervalMs = Math.max(1, transport.keepalive_interval_seconds) * 1_000;
    const staleMs = Math.max(1, transport.stale_after_seconds) * 1_000;
    this.watchdogTimer = setInterval(() => {
      if (Date.now() - this.lastMessageAt > staleMs) {
        this.stopSocket();
        this.scheduleReconnect();
      }
    }, intervalMs);
    this.watchdogTimer.unref?.();
  }

  private onClosed(code: number): void {
    this.stopSocket();
    if (this.state === StreamState.CLOSED) {
      return;
    }
    if (code === CLIENT_BINDING_SUPERSEDED) {
      this.setState(StreamState.SUPERSEDED);
    } else {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.state === StreamState.SUPERSEDED) {
      return;
    }
    this.clearReconnect();
    const delayMs = this.reconnectDelaysMs[Math.min(this.attempt, this.reconnectDelaysMs.length - 1)];
    this.attempt += 1;
    this.setState(this.attempt > this.reconnectDelaysMs.length ? StreamState.UNAVAILABLE : StreamState.CONNECTING);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private ownsSocket(ws: WebSocket, generation: number): boolean {
    return !this.closed && generation === this.connectGeneration && this.socket === ws;
  }

  private stopSocket(): void {
    this.clearWatchdog();
    if (this.socket) {
      const s = this.socket;
      this.socket = null;
      try {
        s.terminate();
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setState(next: StreamState): void {
    if (this.state === next) {
      return;
    }
    this.state = next;
    this.log(`Live updates of ${this.projectId}: ${next}`);
    this.onState(next);
  }
}
