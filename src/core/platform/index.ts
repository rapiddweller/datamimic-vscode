// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

/**
 * Public entry point of the Platform core module.
 * Credentials, raw session storage, concrete transport (`PlatformHttp`), and `SessionService`
 * remain strictly private inside `src/core/platform/`.
 */

export { AsyncMutex, sleep } from './asyncUtils.js';
export {
  CancellationError,
  PlatformErrorCode,
  PlatformException,
  SessionExpiredException,
  isTransientError,
} from './errors.js';
export { isProcessAlive, safeRmdir, safeUnlink, writeAtomically } from './fsUtils.js';
export {
  PlatformOrigin,
  createProjectRef,
  isAuthContextValid,
  parseProjectId,
  projectRefsEqual,
  type AuthSessionContext,
  type AuthState,
  type PlatformUser,
  type ProjectRef,
} from './identity.js';
export {
  expectArray,
  expectFiniteNumber,
  expectNonEmptyString,
  expectOptionalNullableString,
  expectRecord,
  expectString,
} from './jsonDecode.js';
export {
  NATIVE_CALLBACK_AUTHORITY,
  NATIVE_CALLBACK_PATH,
  buildNativeOAuthRedirectUri,
  buildOAuthAuthorizationUrl,
  createOAuthState,
  createPkcePair,
  exchangeOAuthCode,
  registerOAuthClient,
  type OAuthGrant,
} from './oauthClient.js';
export {
  PlatformProtocolHeader,
  type PlatformSessionFence,
  encodePath,
  encodeQueryValue,
  type HttpMethod,
  type PlatformHttpClient,
  type PlatformHttpResponse,
  type PlatformProtocolHeaderName,
  type PlatformRequestBody,
  type PlatformTransport,
} from './platformHttp.js';
export { parsePlatformInstant } from './platformTime.js';
export { type PlatformProject } from './projectsApi.js';
export {
  createPlatformRuntime,
  type CreatePlatformRuntimeOptions,
  type PlatformAuthController,
  type PlatformRuntime,
} from './runtime.js';
export { type PlatformSocketHandle, type SessionStorage } from './sessionService.js';
