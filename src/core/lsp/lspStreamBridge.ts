// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { PassThrough, Writable, type Readable } from 'node:stream';
import type WebSocket from 'ws';
import { encodeQueryValue, openPlatformWebSocket } from '../platformHttp.js';
import type { SessionService } from '../sessionService.js';

export type LspLink = 'open' | 'closed';

export interface LspStreamPair {
  readonly reader: Readable;
  readonly writer: Writable;
  close(): void;
}

const MAX_FRAMED_BYTES = 16 * 1024 * 1024;
const POLICY_VIOLATION = 1008;
const DEFAULT_PING_INTERVAL_MS = 20_000;

/**
 * Parses Content-Length LSP stream framing into complete UTF-8 JSON payloads.
 */
export class LspFrameParser {
  private buffer: Buffer = Buffer.alloc(0);

  constructor(private readonly onMessage: (jsonText: string) => void) {}

  push(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (true) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) {
        return;
      }
      const headerText = this.buffer.subarray(0, headerEnd).toString('ascii');
      let contentLength: number | null = null;
      for (const line of headerText.split('\r\n')) {
        const colon = line.indexOf(':');
        if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === 'content-length') {
          const parsed = Number.parseInt(line.slice(colon + 1).trim(), 10);
          if (Number.isInteger(parsed)) {
            contentLength = parsed;
          }
        }
      }
      if (contentLength === null || contentLength < 0 || contentLength > MAX_FRAMED_BYTES) {
        throw new Error('Invalid Content-Length header in LSP stream.');
      }
      const bodyStart = headerEnd + 4;
      const bodyEnd = bodyStart + contentLength;
      if (this.buffer.length < bodyEnd) {
        return;
      }
      const payload = this.buffer.subarray(bodyStart, bodyEnd).toString('utf8');
      this.buffer = this.buffer.subarray(bodyEnd);
      this.onMessage(payload);
    }
  }
}

/** Formats a UTF-8 JSON payload (bytes or text) with Content-Length framing. */
export function frameLspMessage(body: Buffer | string): Buffer {
  const payload = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  const header = Buffer.from(`Content-Length: ${payload.byteLength}\r\n\r\n`, 'ascii');
  return Buffer.concat([header, payload]);
}

export interface WebSocketLspBridgeOptions {
  readonly sessions: SessionService;
  readonly clientBindingId: string;
  readonly projectId: string;
  readonly onRejected: () => void;
  readonly onLink?: (link: LspLink) => void;
  readonly log?: (message: string) => void;
  readonly pingIntervalMs?: number;
}

/**
 * Connects an in-process Content-Length LSP stream pair directly to the platform's
 * `/lsp/{projectId}` WebSocket (one JSON message per WebSocket frame, supporting binary and text frames).
 */
export function openLspStreamBridge(options: WebSocketLspBridgeOptions): Promise<LspStreamPair> {
  const {
    sessions,
    clientBindingId,
    projectId,
    onRejected,
    onLink = () => {},
    log = () => {},
    pingIntervalMs = DEFAULT_PING_INTERVAL_MS,
  } = options;

  const session = sessions.current();
  if (!session) {
    return Promise.reject(new Error('Not signed in; the language server connection was not opened.'));
  }

  const wsPath = `/lsp/${encodeQueryValue(projectId)}?client_binding_id=${encodeQueryValue(clientBindingId)}`;

  return new Promise<LspStreamPair>((resolve, reject) => {
    const ws: WebSocket = openPlatformWebSocket(session, clientBindingId, wsPath);
    const reader = new PassThrough();
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let settled = false;
    let closed = false;

    const cleanup = (notifyClosed: boolean) => {
      if (closed) {
        return;
      }
      closed = true;
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (!reader.destroyed) {
        reader.push(null);
      }
      try {
        if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
          ws.terminate();
        }
      } catch {
        // Ignore teardown errors.
      }
      if (notifyClosed) {
        onLink('closed');
      }
    };

    const parser = new LspFrameParser((jsonText) => {
      if (!closed && ws.readyState === ws.OPEN) {
        ws.send(jsonText, (err) => {
          if (err) {
            log(`Failed to send LSP message: ${err.message}`);
            cleanup(true);
          }
        });
      }
    });

    const writer = new Writable({
      write(chunk, _encoding, callback) {
        try {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          parser.push(buf);
          callback();
        } catch (error) {
          callback(error instanceof Error ? error : new Error(String(error)));
        }
      },
      final(callback) {
        cleanup(true);
        callback();
      },
    });

    ws.on('unexpected-response', (_req, res) => {
      const status = res.statusCode ?? 0;
      log(`The platform did not open the language server connection: HTTP ${status}`);
      ws.terminate();
      if (status === 401) {
        void sessions.expire(session);
      } else if (status === 403) {
        onRejected();
      } else {
        onLink('closed');
      }
      if (!settled) {
        settled = true;
        reject(new Error(`Language server handshake failed with HTTP ${status}.`));
      }
    });

    ws.on('open', () => {
      if (settled) {
        ws.terminate();
        return;
      }
      settled = true;
      log('Language server connection open.');
      onLink('open');
      pingTimer = setInterval(() => {
        if (ws.readyState === ws.OPEN) {
          try {
            ws.ping();
          } catch {
            // Connection close event handles recovery.
          }
        }
      }, pingIntervalMs);
      pingTimer.unref?.();

      resolve({
        reader,
        writer,
        close: () => cleanup(false),
      });
    });

    ws.on('message', (data) => {
      if (closed) {
        return;
      }
      let payload: Buffer;
      if (Buffer.isBuffer(data)) {
        payload = data;
      } else if (Array.isArray(data)) {
        payload = Buffer.concat(data);
      } else {
        payload = Buffer.from(data);
      }
      reader.write(frameLspMessage(payload));
    });

    ws.on('close', (code, reasonBuf) => {
      const reason = reasonBuf.toString('utf8');
      log(`The platform closed the language server connection: ${code} ${reason}`.trim());
      if (code === POLICY_VIOLATION) {
        onRejected();
      }
      if (!settled) {
        settled = true;
        if (code !== POLICY_VIOLATION) {
          onLink('closed');
        }
        reject(new Error(`Language server closed before open (${code}).`));
        return;
      }
      cleanup(code !== POLICY_VIOLATION);
    });

    ws.on('error', (error) => {
      log(`The language server connection failed: ${error.message}`);
      if (!settled) {
        settled = true;
        onLink('closed');
        reject(error);
        return;
      }
      cleanup(true);
    });
  });
}
