// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { createHash, randomBytes } from 'node:crypto';
import { PlatformErrorCode, PlatformException } from './errors.js';
import type { PlatformOrigin } from './identity.js';
import { expectNonEmptyString, expectRecord } from './jsonDecode.js';
import { orThrow, sendPlatformRequest } from './platformHttp.js';

export const DATAMIMIC_OAUTH_SCOPE = 'datamimic';
export const NATIVE_CALLBACK_AUTHORITY = 'rapiddweller.datamimic';
export const NATIVE_CALLBACK_PATH = '/oauth/callback';

const OAUTH_REGISTER_PATH = '/api/v2/oauth/register';
const OAUTH_AUTHORIZE_PATH = '/api/v2/oauth/authorize';
const OAUTH_TOKEN_PATH = '/api/v2/oauth/token';
const OAUTH_REVOKE_PATH = '/api/v2/oauth/revoke';

export interface PkcePair {
  readonly verifier: string;
  readonly challenge: string;
}

export interface OAuthGrant {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly clientId: string;
  readonly expiresAt?: number;
}

/** Generates a random PKCE S256 verifier/challenge pair and opaque OAuth state. */
export function createPkcePair(): PkcePair {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return Object.freeze({ verifier, challenge });
}

export function createOAuthState(): string {
  return randomBytes(24).toString('base64url');
}

/** Builds the Platform HTTPS relay URI that hands the OAuth result back to the IDE URI handler. */
export function buildNativeOAuthRedirectUri(origin: PlatformOrigin, ideCallbackUri: string): string {
  const encoded = Buffer.from(ideCallbackUri, 'utf8').toString('base64url');
  return `${origin.value}/api/v2/oauth/native-callback/${encoded}`;
}

export function platformApiResource(origin: PlatformOrigin): string {
  return `${origin.value}/api/v2`;
}

/** Registers a public PKCE OAuth client with the Platform via Dynamic Client Registration. */
export async function registerOAuthClient(
  origin: PlatformOrigin,
  redirectUri: string,
  clientName = 'DATAMIMIC VS Code',
): Promise<string> {
  const raw = await sendPlatformRequest(origin, 'POST', OAUTH_REGISTER_PATH, {
    kind: 'json',
    text: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: DATAMIMIC_OAUTH_SCOPE,
    }),
  });
  if (raw.status === 404) {
    throw new PlatformException(
      404,
      PlatformErrorCode.NOT_FOUND,
      'This platform does not support browser OAuth sign-in. Sign in with email and password instead.',
    );
  }
  const response = orThrow(raw, 'POST', OAUTH_REGISTER_PATH);
  const body = expectRecord(JSON.parse(response.body) as unknown, 'OAuth client registration');
  return expectNonEmptyString(body.client_id, 'client_id');
}

export interface BuildAuthorizeUrlOptions {
  readonly origin: PlatformOrigin;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly state: string;
}

/** Builds the Platform OAuth 2.1 authorization URL with PKCE and RFC 8707 resource binding. */
export function buildOAuthAuthorizationUrl(options: BuildAuthorizeUrlOptions): string {
  const url = new URL(`${options.origin.value}${OAUTH_AUTHORIZE_PATH}`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', options.clientId);
  url.searchParams.set('redirect_uri', options.redirectUri);
  url.searchParams.set('code_challenge', options.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', options.state);
  url.searchParams.set('scope', DATAMIMIC_OAUTH_SCOPE);
  url.searchParams.set('resource', platformApiResource(options.origin));
  return url.toString();
}

export interface ExchangeCodeOptions {
  readonly origin: PlatformOrigin;
  readonly clientId: string;
  readonly code: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
}

/** Exchanges an authorization code for Platform OAuth access and refresh tokens. */
export async function exchangeOAuthCode(options: ExchangeCodeOptions): Promise<OAuthGrant> {
  const raw = await sendPlatformRequest(options.origin, 'POST', OAUTH_TOKEN_PATH, {
    kind: 'form',
    fields: {
      grant_type: 'authorization_code',
      code: options.code,
      redirect_uri: options.redirectUri,
      client_id: options.clientId,
      code_verifier: options.codeVerifier,
      resource: platformApiResource(options.origin),
    },
  });
  const response = orThrow(raw, 'POST', OAUTH_TOKEN_PATH);
  return parseOAuthTokenResponse(response.body, options.clientId);
}

/** Rotates a refresh token for a fresh OAuth access and refresh token pair. */
export async function refreshOAuthGrant(
  origin: PlatformOrigin,
  clientId: string,
  refreshToken: string,
): Promise<OAuthGrant> {
  const raw = await sendPlatformRequest(origin, 'POST', OAUTH_TOKEN_PATH, {
    kind: 'form',
    fields: {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
      resource: platformApiResource(origin),
    },
  });
  const response = orThrow(raw, 'POST', OAUTH_TOKEN_PATH);
  return parseOAuthTokenResponse(response.body, clientId);
}

/** Revokes an OAuth grant family on sign-out. */
export async function revokeOAuthGrant(
  origin: PlatformOrigin,
  clientId: string,
  token: string,
  tokenTypeHint: 'access_token' | 'refresh_token',
): Promise<boolean> {
  try {
    const raw = await sendPlatformRequest(origin, 'POST', OAUTH_REVOKE_PATH, {
      kind: 'form',
      fields: {
        token,
        client_id: clientId,
        token_type_hint: tokenTypeHint,
      },
    });
    orThrow(raw, 'POST', OAUTH_REVOKE_PATH);
    return true;
  } catch {
    return false;
  }
}

function parseOAuthTokenResponse(rawBody: string, clientId: string): OAuthGrant {
  const body = expectRecord(JSON.parse(rawBody) as unknown, 'OAuth token response');
  const accessToken = expectNonEmptyString(body.access_token, 'access_token');
  const refreshToken = typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : undefined;
  const expiresIn = typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) ? body.expires_in : undefined;
  return Object.freeze({
    accessToken,
    refreshToken,
    clientId,
    expiresAt: expiresIn !== undefined ? Date.now() + expiresIn * 1000 : undefined,
  });
}
