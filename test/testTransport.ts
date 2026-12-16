// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { PlatformHttp, type PlatformTransport } from '../src/core/platform/platformHttp.js';
import type { SessionService } from '../src/core/platform/sessionService.js';

/** Builds the transport capability around a session that the test controls. */
export function testTransport(sessions: SessionService, clientBindingId: string): PlatformTransport {
  return {
    clientBindingId,
    http: new PlatformHttp(sessions, clientBindingId),
    currentContext: () => sessions.currentContext(),
    openWebSocket: (pathAndQuery) => sessions.openWebSocket(clientBindingId, pathAndQuery),
  };
}
