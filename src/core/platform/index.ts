// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

/**
 * Public entry point of the Platform core module.
 * Credentials and raw session storage remain private to Platform.
 */

export {
  CancellationError,
  PlatformErrorCode,
  PlatformException,
  PlatformHeader,
  PlatformHttp,
  SessionExpiredException,
  createFeatureTransport,
  encodePath,
  encodeQueryValue,
  isTransientError,
  type PlatformTransportPort,
} from '../platformHttp.js';
export {
  AccountApi,
  SessionService,
  type PlatformUser,
  type SessionStorage,
} from '../sessionService.js';
export { ProjectsApi, type PlatformProject } from '../projectsApi.js';
export {
  DATAMIMIC_OAUTH_SCOPE,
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
  PlatformOrigin,
  createProjectRef,
  parseProjectId,
  projectRefsEqual,
  type AuthSessionContext,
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
