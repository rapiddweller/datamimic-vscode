// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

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
      [
        'ECONNREFUSED',
        'ECONNRESET',
        'ETIMEDOUT',
        'ENOTFOUND',
        'EAI_AGAIN',
        'EPIPE',
        'EHOSTUNREACH',
        'UND_ERR_CONNECT_TIMEOUT',
      ].includes(code)
    ) {
      return true;
    }
    if (error.name === 'TypeError' && /fetch failed/i.test(error.message)) {
      return true;
    }
  }
  return false;
}
