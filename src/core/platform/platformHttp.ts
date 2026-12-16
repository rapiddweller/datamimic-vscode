// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { randomUUID } from 'node:crypto';
import type { Writable } from 'node:stream';
import WebSocket from 'ws';
import {
  CancellationError,
  PlatformErrorCode,
  PlatformException,
  SessionExpiredException,
} from './errors.js';
import { type AuthSessionContext, PlatformOrigin } from './identity.js';
import type { PlatformSocketHandle, SessionService, StoredSession } from './sessionService.js';

export const SESSION_COOKIE = 'datamimic_session';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

const METHOD_TIMEOUT_MS: Record<HttpMethod, number> = {
  GET: 15_000,
  POST: 60_000,
  PUT: 60_000,
  DELETE: 60_000,
};

export const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
export const UPLOAD_TIMEOUT_MS = 5 * 60_000;

/** Non-credential protocol headers allowed on domain HTTP requests and responses. */
export const PlatformProtocolHeader = Object.freeze({
  ETAG: 'ETag',
  IF_MATCH: 'If-Match',
  IF_NONE_MATCH: 'If-None-Match',
  LOCK_GENERATION: 'X-DATAMIMIC-Lock-Generation',
  LOG_COMPLETED: 'X-Log-Completed',
} as const);

export type PlatformProtocolHeaderName =
  (typeof PlatformProtocolHeader)[keyof typeof PlatformProtocolHeader];

const PROTOCOL_HEADER_SET = new Set<string>(Object.values(PlatformProtocolHeader));

/** Internal header vocabulary including credential and framing headers private to Platform. */
export const PlatformHeader = Object.freeze({
  ORIGIN: 'Origin',
  AUTHORIZATION: 'Authorization',
  COOKIE: 'Cookie',
  SET_COOKIE: 'Set-Cookie',
  CONTENT_TYPE: 'Content-Type',
  CLIENT_BINDING: 'X-DATAMIMIC-Client-Binding',
  ...PlatformProtocolHeader,
} as const);

export type PlatformHeaderName = (typeof PlatformHeader)[keyof typeof PlatformHeader];

export type PlatformRequestBody =
  | { readonly kind: 'empty' }
  | { readonly kind: 'json'; readonly text: string }
  | {
      readonly kind: 'multipart';
      readonly fileName: string;
      readonly bytes: Uint8Array;
      readonly fields?: Record<string, string>;
    };

export type RequestBody =
  | PlatformRequestBody
  | { readonly kind: 'form'; readonly fields: Record<string, string> };

export const EMPTY_BODY: PlatformRequestBody = Object.freeze({ kind: 'empty' });

/** Narrow immutable HTTP response exposed to core domain modules; never exposes Set-Cookie or raw Headers. */
export interface PlatformHttpResponse {
  readonly status: number;
  readonly body: string;
  header(name: PlatformProtocolHeaderName): string | undefined;
}

/** Narrow authenticated HTTP client capability for core domain modules. */
export interface PlatformHttpClient {
  boundTo(origin: PlatformOrigin): PlatformHttpClient;
  pinnedTo(origin: PlatformOrigin): PlatformHttpClient;
  forContext(context: AuthSessionContext): PlatformHttpClient;
  assertCurrentSession(): void;
  send(
    method: HttpMethod,
    path: string,
    body?: PlatformRequestBody,
    headers?: Partial<Record<PlatformProtocolHeaderName, string>>,
    signal?: AbortSignal,
  ): Promise<PlatformHttpResponse>;
  getJson<T = unknown>(path: string, signal?: AbortSignal): Promise<T>;
  postJson<T = unknown>(path: string, body: unknown, signal?: AbortSignal): Promise<T>;
  getTo(
    path: string,
    output: Writable,
    keepGoing?: () => boolean,
  ): Promise<PlatformSessionFence>;
}

/**
 * Narrow transport capability passed from composition to feature/domain services.
 * Exposes neither login/logout session mutations nor raw credentials.
 */
export interface PlatformTransport {
  readonly clientBindingId: string;
  readonly http: PlatformHttpClient;
  currentContext(): AuthSessionContext | null;
  openWebSocket(pathAndQuery: string): PlatformSocketHandle | null;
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

export class PlatformResponse {
  readonly #rawHeaders: Headers;

  constructor(
    public readonly status: number,
    public readonly body: string,
    rawHeaders: Headers,
  ) {
    this.#rawHeaders = rawHeaders;
  }

  header(name: PlatformHeaderName): string | undefined {
    return this.#rawHeaders.get(name) ?? undefined;
  }

  headers(name: PlatformHeaderName): string[] {
    if (name.toLowerCase() === 'set-cookie' && typeof this.#rawHeaders.getSetCookie === 'function') {
      return this.#rawHeaders.getSetCookie();
    }
    const single = this.#rawHeaders.get(name);
    return single !== null ? [single] : [];
  }

  toPublicResponse(): PlatformHttpResponse {
    const rawHeaders = this.#rawHeaders;
    return Object.freeze({
      status: this.status,
      body: this.body,
      header(name: PlatformProtocolHeaderName): string | undefined {
        if (!PROTOCOL_HEADER_SET.has(name)) {
          return undefined;
        }
        return rawHeaders.get(name) ?? undefined;
      },
    });
  }
}

/** Publishes a finished download only while the session that fetched it is still current. */
export interface PlatformSessionFence {
  publish(action: () => void): void;
}

class SessionFence implements PlatformSessionFence {
  readonly #sessions: SessionService;
  readonly #session: StoredSession;

  constructor(sessions: SessionService, session: StoredSession) {
    this.#sessions = sessions;
    this.#session = session;
    Object.freeze(this);
  }

  publish(action: () => void): void {
    if (!this.#sessions.publishIfCurrent(this.#session, action)) {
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

function sanitizeProtocolHeaders(
  headers: Partial<Record<PlatformProtocolHeaderName, string>>,
): Partial<Record<PlatformProtocolHeaderName, string>> {
  const clean: Partial<Record<PlatformProtocolHeaderName, string>> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (PROTOCOL_HEADER_SET.has(name) && value !== undefined) {
      clean[name as PlatformProtocolHeaderName] = value;
    }
  }
  return clean;
}

/** Internal authenticated transport of one IDE process. Hidden behind [PlatformHttpClient]. */
export class PlatformHttp implements PlatformHttpClient {
  readonly #sessions: SessionService;
  readonly #clientBindingId: string;
  readonly #boundOrigin: PlatformOrigin | null;
  readonly #pinnedSession: StoredSession | null;

  constructor(
    sessions: SessionService,
    clientBindingId: string,
    boundOrigin: PlatformOrigin | null = null,
    pinnedSession: StoredSession | null = null,
  ) {
    this.#sessions = sessions;
    this.#clientBindingId = clientBindingId;
    this.#boundOrigin = boundOrigin;
    this.#pinnedSession = pinnedSession;
    Object.freeze(this);
  }

  get clientBindingId(): string {
    return this.#clientBindingId;
  }

  boundTo(origin: PlatformOrigin): PlatformHttpClient {
    const session = this.#sessions.current();
    if (!session) {
      throw new SessionExpiredException();
    }
    if (!session.origin.equals(origin)) {
      throw new Error('The DATAMIMIC session is connected to another platform.');
    }
    return new PlatformHttp(this.#sessions, this.#clientBindingId, origin, null);
  }

  pinnedTo(origin: PlatformOrigin): PlatformHttpClient {
    const session = this.#sessions.current();
    if (!session) {
      throw new SessionExpiredException();
    }
    if (!session.origin.equals(origin)) {
      throw new Error('The DATAMIMIC session is connected to another platform.');
    }
    return new PlatformHttp(this.#sessions, this.#clientBindingId, origin, session);
  }

  /** Pins transport calls to the authenticated session epoch represented by [context]. */
  forContext(context: AuthSessionContext): PlatformHttpClient {
    context.assertCurrent();
    return this.pinnedTo(context.origin);
  }

  assertCurrentSession(): void {
    const current = this.#sessions.current();
    if (this.#pinnedSession && !sessionsEqual(current, this.#pinnedSession)) {
      throw new SessionExpiredException();
    }
  }

  async send(
    method: HttpMethod,
    path: string,
    body: PlatformRequestBody = EMPTY_BODY,
    headers: Partial<Record<PlatformProtocolHeaderName, string>> = {},
    signal?: AbortSignal,
  ): Promise<PlatformHttpResponse> {
    const session = this.#sessions.current();
    if (!session) {
      throw new SessionExpiredException();
    }
    if (this.#pinnedSession && !sessionsEqual(session, this.#pinnedSession)) {
      throw new SessionExpiredException();
    }
    if (this.#boundOrigin && !session.origin.equals(this.#boundOrigin)) {
      throw new Error('The DATAMIMIC session is connected to another platform.');
    }
    const safeHeaders = sanitizeProtocolHeaders(headers);
    let response = await sendPlatformRequest(
      session.origin,
      method,
      path,
      body,
      {
        ...safeHeaders,
        ...sessionAuthHeaders(session),
        [PlatformHeader.CLIENT_BINDING]: this.#clientBindingId,
      },
      signal,
    );
    if (response.status === 401) {
      const refreshed = await this.#sessions.refresh(session);
      if (refreshed) {
        response = await sendPlatformRequest(
          refreshed.origin,
          method,
          path,
          body,
          {
            ...safeHeaders,
            ...sessionAuthHeaders(refreshed),
            [PlatformHeader.CLIENT_BINDING]: this.#clientBindingId,
          },
          signal,
        );
        if (response.status === 401) {
          await this.#sessions.expire(refreshed);
          throw new SessionExpiredException();
        }
      } else {
        await this.#sessions.expire(session);
        throw new SessionExpiredException();
      }
    }
    return orThrow(response, method, path).toPublicResponse();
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
    const session = this.#sessions.current();
    if (!session) {
      throw new SessionExpiredException();
    }
    if (this.#pinnedSession && !sessionsEqual(session, this.#pinnedSession)) {
      throw new SessionExpiredException();
    }
    if (this.#boundOrigin && !session.origin.equals(this.#boundOrigin)) {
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
          [PlatformHeader.CLIENT_BINDING]: this.#clientBindingId,
        },
        redirect: 'manual',
        signal: controller.signal,
      });

      if (res.status === 401) {
        const refreshed = await this.#sessions.refresh(activeSession);
        if (refreshed) {
          activeSession = refreshed;
          res = await fetch(`${activeSession.origin.value}${path}`, {
            method: 'GET',
            headers: {
              [PlatformHeader.ORIGIN]: activeSession.origin.value,
              ...sessionAuthHeaders(activeSession),
              [PlatformHeader.CLIENT_BINDING]: this.#clientBindingId,
            },
            redirect: 'manual',
            signal: controller.signal,
          });
        }
      }

      if (res.status === 401) {
        await this.#sessions.expire(activeSession);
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
      return new SessionFence(this.#sessions, activeSession);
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
