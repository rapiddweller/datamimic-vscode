// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { randomUUID } from 'node:crypto';
import type { Writable } from 'node:stream';
import WebSocket from 'ws';
import type { AuthSessionContext } from './platform/identity.js';
import type { SessionService, StoredSession } from './sessionService.js';

export const SESSION_COOKIE = 'datamimic_session';

/** The platform's public origin. Cookie sessions accept unsafe requests only when they carry this exact Origin. */
export class PlatformOrigin {
  private constructor(public readonly value: string) {}

  static parse(raw: string): PlatformOrigin {
    const trimmed = raw.trim();
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new Error('This is not a valid URL.');
    }
    const protocol = url.protocol.toLowerCase();
    if (protocol !== 'http:' && protocol !== 'https:') {
      throw new Error('The platform URL must start with http:// or https://.');
    }
    if (!url.hostname) {
      throw new Error('The platform URL must contain a host name.');
    }
    if (url.username || url.password || url.search || url.hash) {
      throw new Error('The platform URL must not contain credentials, a query, or a fragment.');
    }
    if (url.pathname && url.pathname !== '/') {
      throw new Error("Use the platform's public URL without a path.");
    }
    const scheme = protocol.slice(0, -1);
    const defaultPort = scheme === 'https' ? '443' : '80';
    const port = !url.port || url.port === defaultPort ? '' : `:${url.port}`;
    return new PlatformOrigin(`${scheme}://${url.hostname.toLowerCase()}${port}`);
  }

  webSocketUrl(pathAndQuery: string): string {
    const url = new URL(this.value);
    const wsScheme = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${wsScheme}//${url.host}${pathAndQuery}`;
  }

  equals(other: PlatformOrigin | null | undefined): boolean {
    return other !== null && other !== undefined && this.value === other.value;
  }

  toString(): string {
    return this.value;
  }

  toJSON(): string {
    return this.value;
  }
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

const METHOD_TIMEOUT_MS: Record<HttpMethod, number> = {
  GET: 15_000,
  POST: 60_000,
  PUT: 60_000,
  DELETE: 60_000,
};

export const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
export const UPLOAD_TIMEOUT_MS = 5 * 60_000;

/** Every header name the client exchanges with the platform. */
export const PlatformHeader = {
  ORIGIN: 'Origin',
  AUTHORIZATION: 'Authorization',
  COOKIE: 'Cookie',
  SET_COOKIE: 'Set-Cookie',
  CONTENT_TYPE: 'Content-Type',
  ETAG: 'ETag',
  IF_MATCH: 'If-Match',
  IF_NONE_MATCH: 'If-None-Match',
  CLIENT_BINDING: 'X-DATAMIMIC-Client-Binding',
  LOCK_GENERATION: 'X-DATAMIMIC-Lock-Generation',
  LOG_COMPLETED: 'X-Log-Completed',
} as const;

export type PlatformHeaderName = (typeof PlatformHeader)[keyof typeof PlatformHeader];

export type RequestBody =
  | { readonly kind: 'empty' }
  | { readonly kind: 'json'; readonly text: string }
  | { readonly kind: 'form'; readonly fields: Record<string, string> }
  | {
      readonly kind: 'multipart';
      readonly fileName: string;
      readonly bytes: Uint8Array;
      readonly fields?: Record<string, string>;
    };

export const EMPTY_BODY: RequestBody = { kind: 'empty' };

/** Error codes the client reacts to. Anything else decodes as UNKNOWN. */
export enum PlatformErrorCode {
  AUTH_ORIGIN_FORBIDDEN = 'AUTH_ORIGIN_FORBIDDEN',
  CONFLICT = 'CONFLICT',
  TOKEN_NAME_CONFLICT = 'TOKEN_NAME_CONFLICT',
  NOT_FOUND = 'NOT_FOUND',
  FILE_ETAG_MISMATCH = 'FILE_ETAG_MISMATCH',
  FILE_DESTINATION_EXISTS = 'FILE_DESTINATION_EXISTS',
  FILE_LOCK_REQUIRED = 'FILE_LOCK_REQUIRED',
  FILE_LOCK_OWNER_MISMATCH = 'FILE_LOCK_OWNER_MISMATCH',
  FILE_LOCK_OWNED_BY_OTHER = 'FILE_LOCK_OWNED_BY_OTHER',
  FILE_LOCK_SUPERSEDED = 'FILE_LOCK_SUPERSEDED',
  LSP_DISABLED = 'LSP_DISABLED',
  UPLOAD_GENERATE_ALREADY_RUNNING = 'UPLOAD_GENERATE_ALREADY_RUNNING',
  UNKNOWN = 'UNKNOWN',
}

const KNOWN_ERROR_CODES = new Set<string>(Object.values(PlatformErrorCode));

interface PlatformValidationError {
  loc?: Array<string | number>;
  msg?: string;
}

interface PlatformErrorBody {
  detail?: string;
  code?: string;
  errors?: PlatformValidationError[];
}

export class PlatformException extends Error {
  constructor(
    public readonly status: number,
    public readonly code: PlatformErrorCode,
    public readonly detail: string,
    message: string = detail,
  ) {
    super(message);
    this.name = 'PlatformException';
  }
}

export class SessionExpiredException extends Error {
  constructor() {
    super('Your DATAMIMIC session has ended. Sign in again.');
    this.name = 'SessionExpiredException';
  }
}

export class CancellationError extends Error {
  constructor(message = 'Operation cancelled.') {
    super(message);
    this.name = 'CancellationError';
  }
}

/** Whether the same platform call can succeed later (network failure or HTTP 5xx). A 4xx answer does not change. */
export function isTransientError(error: unknown): boolean {
  if (error instanceof PlatformException) {
    return error.status >= 500;
  }
  if (error instanceof SessionExpiredException || error instanceof CancellationError) {
    return false;
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
      return true;
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code &&
      ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(
        code,
      )
    ) {
      return true;
    }
    if (error.name === 'TypeError' && /fetch failed/i.test(error.message)) {
      return true;
    }
  }
  return false;
}

export class PlatformResponse {
  constructor(
    public readonly status: number,
    public readonly body: string,
    private readonly rawHeaders: Headers,
  ) {}

  header(name: PlatformHeaderName): string | undefined {
    return this.rawHeaders.get(name) ?? undefined;
  }

  headers(name: PlatformHeaderName): string[] {
    if (name.toLowerCase() === 'set-cookie' && typeof this.rawHeaders.getSetCookie === 'function') {
      return this.rawHeaders.getSetCookie();
    }
    const single = this.rawHeaders.get(name);
    return single !== null ? [single] : [];
  }
}

export class PlatformSessionFence {
  constructor(
    private readonly sessions: SessionService,
    private readonly session: StoredSession,
  ) {}

  publish(action: () => void): void {
    if (!this.sessions.publishIfCurrent(this.session, action)) {
      throw new CancellationError('The DATAMIMIC session changed during download.');
    }
  }
}

export function encodeQueryValue(value: string): string {
  return encodeURIComponent(value);
}

/** Encodes each path segment; the platform routes take project-relative POSIX paths. */
export function encodePath(projectPath: string): string {
  return projectPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function buildMultipart(
  boundary: string,
  fileName: string,
  bytes: Uint8Array,
  fields?: Record<string, string>,
): Buffer {
  const chunks: Buffer[] = [];
  if (fields) {
    for (const [name, value] of Object.entries(fields)) {
      chunks.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
          'utf8',
        ),
      );
    }
  }
  const safeName = fileName.replace(/"/g, '');
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      'utf8',
    ),
  );
  chunks.push(Buffer.from(bytes));
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return Buffer.concat(chunks);
}

function extractErrorDetail(body: string, status: number): { code: PlatformErrorCode; detail: string } {
  try {
    const parsed = JSON.parse(body) as PlatformErrorBody;
    const code =
      parsed.code && KNOWN_ERROR_CODES.has(parsed.code)
        ? (parsed.code as PlatformErrorCode)
        : PlatformErrorCode.UNKNOWN;
    const validation = parsed.errors?.[0];
    if (validation) {
      const loc = (validation.loc ?? []).map(String);
      while (loc.length > 0 && loc[0] === 'body') {
        loc.shift();
      }
      const path = loc.join('.');
      const valMsg = [path, validation.msg].filter((part) => part && part.trim().length > 0).join(': ');
      const combined = [parsed.detail, valMsg].filter((part) => part && part.trim().length > 0).join(': ');
      if (combined) {
        return { code, detail: combined };
      }
    }
    if (parsed.detail && parsed.detail.trim().length > 0) {
      return { code, detail: parsed.detail };
    }
    return { code, detail: body.slice(0, 200).trim() || `HTTP ${status}` };
  } catch {
    return {
      code: PlatformErrorCode.UNKNOWN,
      detail: body.slice(0, 200).trim() || `HTTP ${status}`,
    };
  }
}

export function orThrow(response: PlatformResponse, method: HttpMethod, path: string): PlatformResponse {
  if (response.status >= 200 && response.status <= 299) {
    return response;
  }
  const { code, detail } = extractErrorDetail(response.body, response.status);
  throw new PlatformException(response.status, code, detail, `${detail} (${method} ${path} -> ${response.status})`);
}

export async function sendPlatformRequest(
  origin: PlatformOrigin,
  method: HttpMethod,
  path: string,
  body: RequestBody,
  headers: Partial<Record<PlatformHeaderName, string>> = {},
  signal?: AbortSignal,
): Promise<PlatformResponse> {
  const timeoutMs = body.kind === 'multipart' && method === 'POST' ? UPLOAD_TIMEOUT_MS : METHOD_TIMEOUT_MS[method];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs} ms`)), timeoutMs);
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      throw new CancellationError();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    const reqHeaders = new Headers();
    reqHeaders.set(PlatformHeader.ORIGIN, origin.value);
    for (const [name, value] of Object.entries(headers)) {
      if (value !== undefined) {
        reqHeaders.set(name, value);
      }
    }

    let payload: string | Uint8Array | undefined;
    switch (body.kind) {
      case 'empty':
        payload = undefined;
        break;
      case 'json':
        reqHeaders.set(PlatformHeader.CONTENT_TYPE, 'application/json');
        payload = body.text;
        break;
      case 'form': {
        reqHeaders.set(PlatformHeader.CONTENT_TYPE, 'application/x-www-form-urlencoded');
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(body.fields)) {
          params.set(key, value);
        }
        payload = params.toString();
        break;
      }
      case 'multipart': {
        const boundary = `datamimic-${randomUUID()}`;
        reqHeaders.set(PlatformHeader.CONTENT_TYPE, `multipart/form-data; boundary=${boundary}`);
        payload = buildMultipart(boundary, body.fileName, body.bytes, body.fields);
        break;
      }
    }

    const res = await fetch(`${origin.value}${path}`, {
      method,
      headers: reqHeaders,
      body: payload,
      redirect: 'manual',
      signal: controller.signal,
    });
    const text = await res.text();
    return new PlatformResponse(res.status, text, res.headers);
  } catch (error) {
    if (signal?.aborted) {
      throw new CancellationError();
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/** Authenticated transport of one IDE process: session cookie, platform Origin, and client binding on every request. */
export class PlatformHttp {
  constructor(
    private readonly sessions: SessionService,
    public readonly clientBindingId: string,
    private readonly boundOrigin: PlatformOrigin | null = null,
    private readonly pinnedSession: StoredSession | null = null,
  ) {}

  boundTo(origin: PlatformOrigin): PlatformHttp {
    const session = this.sessions.current();
    if (!session) {
      throw new SessionExpiredException();
    }
    if (!session.origin.equals(origin)) {
      throw new Error('The DATAMIMIC session is connected to another platform.');
    }
    return new PlatformHttp(this.sessions, this.clientBindingId, origin, null);
  }

  pinnedTo(origin: PlatformOrigin): PlatformHttp {
    const session = this.sessions.current();
    if (!session) {
      throw new SessionExpiredException();
    }
    if (!session.origin.equals(origin)) {
      throw new Error('The DATAMIMIC session is connected to another platform.');
    }
    return new PlatformHttp(this.sessions, this.clientBindingId, origin, session);
  }

  /** Pins transport calls to the authenticated session epoch represented by [context]. */
  forContext(context: AuthSessionContext): PlatformHttp {
    context.assertCurrent();
    return this.pinnedTo(context.origin);
  }

  assertCurrentSession(): void {
    const current = this.sessions.current();
    if (this.pinnedSession && !sessionsEqual(current, this.pinnedSession)) {
      throw new SessionExpiredException();
    }
  }

  async send(
    method: HttpMethod,
    path: string,
    body: RequestBody = EMPTY_BODY,
    headers: Partial<Record<PlatformHeaderName, string>> = {},
    signal?: AbortSignal,
  ): Promise<PlatformResponse> {
    const session = this.sessions.current();
    if (!session) {
      throw new SessionExpiredException();
    }
    if (this.pinnedSession && !sessionsEqual(session, this.pinnedSession)) {
      throw new SessionExpiredException();
    }
    if (this.boundOrigin && !session.origin.equals(this.boundOrigin)) {
      throw new Error('The DATAMIMIC session is connected to another platform.');
    }
    let response = await sendPlatformRequest(
      session.origin,
      method,
      path,
      body,
      {
        ...headers,
        ...sessionAuthHeaders(session),
        [PlatformHeader.CLIENT_BINDING]: this.clientBindingId,
      },
      signal,
    );
    if (response.status === 401) {
      const refreshed = await this.sessions.refresh(session);
      if (refreshed) {
        response = await sendPlatformRequest(
          refreshed.origin,
          method,
          path,
          body,
          {
            ...headers,
            ...sessionAuthHeaders(refreshed),
            [PlatformHeader.CLIENT_BINDING]: this.clientBindingId,
          },
          signal,
        );
        if (response.status === 401) {
          await this.sessions.expire(refreshed);
          throw new SessionExpiredException();
        }
      } else {
        await this.sessions.expire(session);
        throw new SessionExpiredException();
      }
    }
    return orThrow(response, method, path);
  }

  async getJson<T = unknown>(path: string, signal?: AbortSignal): Promise<T> {
    const response = await this.send('GET', path, EMPTY_BODY, {}, signal);
    return JSON.parse(response.body) as T;
  }

  async postJson<T = unknown>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    const response = await this.send('POST', path, { kind: 'json', text }, {}, signal);
    return JSON.parse(response.body) as T;
  }

  /** Streams a GET response directly to an output stream without buffering the whole payload in memory. */
  async getTo(
    path: string,
    output: Writable,
    keepGoing: () => boolean = () => true,
  ): Promise<PlatformSessionFence> {
    const session = this.sessions.current();
    if (!session) {
      throw new SessionExpiredException();
    }
    if (this.boundOrigin && !session.origin.equals(this.boundOrigin)) {
      throw new Error('The DATAMIMIC session is connected to another platform.');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Download timed out.')), DOWNLOAD_TIMEOUT_MS);
    try {
      let activeSession = session;
      let res = await fetch(`${activeSession.origin.value}${path}`, {
        method: 'GET',
        headers: {
          [PlatformHeader.ORIGIN]: activeSession.origin.value,
          ...sessionAuthHeaders(activeSession),
          [PlatformHeader.CLIENT_BINDING]: this.clientBindingId,
        },
        redirect: 'manual',
        signal: controller.signal,
      });

      if (res.status === 401) {
        const refreshed = await this.sessions.refresh(activeSession);
        if (refreshed) {
          activeSession = refreshed;
          res = await fetch(`${activeSession.origin.value}${path}`, {
            method: 'GET',
            headers: {
              [PlatformHeader.ORIGIN]: activeSession.origin.value,
              ...sessionAuthHeaders(activeSession),
              [PlatformHeader.CLIENT_BINDING]: this.clientBindingId,
            },
            redirect: 'manual',
            signal: controller.signal,
          });
        }
      }

      if (res.status === 401) {
        await this.sessions.expire(activeSession);
        throw new SessionExpiredException();
      }
      if (res.status < 200 || res.status > 299) {
        const text = (await res.text()).slice(0, 200);
        orThrow(new PlatformResponse(res.status, text, res.headers), 'GET', path);
      }

      if (res.body) {
        const reader = res.body.getReader();
        try {
          while (true) {
            if (!keepGoing()) {
              await reader.cancel();
              throw new CancellationError('Artifact download cancelled.');
            }
            const { done, value } = await reader.read();
            if (done) {
              break;
            }
            if (value && value.byteLength > 0) {
              await writeChunk(output, value);
            }
          }
        } finally {
          reader.releaseLock();
        }
      }
      return new PlatformSessionFence(this.sessions, activeSession);
    } finally {
      clearTimeout(timer);
    }
  }
}

function writeChunk(output: Writable, chunk: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    output.once('error', onError);
    const ok = output.write(chunk, (err) => {
      output.removeListener('error', onError);
      if (err) {
        reject(err);
      } else if (ok) {
        resolve();
      }
    });
    if (!ok) {
      output.once('drain', () => {
        output.removeListener('error', onError);
        resolve();
      });
    }
  });
}

export function sessionAuthHeaders(session: StoredSession): Record<string, string> {
  if (session.kind === 'oauth') {
    return { [PlatformHeader.AUTHORIZATION]: `Bearer ${session.accessToken}` };
  }
  return { [PlatformHeader.COOKIE]: `${SESSION_COOKIE}=${session.sessionId}` };
}

export function sessionsEqual(a: StoredSession | null | undefined, b: StoredSession | null | undefined): boolean {
  if (!a || !b) {
    return a === b;
  }
  if (!a.origin.equals(b.origin)) {
    return false;
  }
  if (a.kind === 'oauth' || b.kind === 'oauth') {
    return a.kind === 'oauth' && b.kind === 'oauth' && a.accessToken === b.accessToken;
  }
  return a.sessionId === b.sessionId;
}

/** Opens a platform WebSocket authenticated with session cookie or OAuth bearer token, exact Origin, and client binding. */
export function openPlatformWebSocket(
  session: StoredSession,
  clientBindingId: string,
  pathAndQuery: string,
): WebSocket {
  return new WebSocket(session.origin.webSocketUrl(pathAndQuery), {
    headers: {
      [PlatformHeader.ORIGIN]: session.origin.value,
      ...sessionAuthHeaders(session),
      [PlatformHeader.CLIENT_BINDING]: clientBindingId,
    },
  });
}
