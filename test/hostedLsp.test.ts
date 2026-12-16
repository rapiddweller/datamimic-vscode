// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sleep, PlatformErrorCode, PlatformException } from '../src/core/platform/index.js';
import { DocumentUris, LspApi } from '../src/core/lsp/hostedLsp.js';
import { LspFrameParser, frameLspMessage, openLspStreamBridge } from '../src/core/lsp/lspStreamBridge.js';
import { Reconnector } from '../src/core/lsp/reconnector.js';
import { PlatformHttp } from '../src/core/platform/platformHttp.js';
import { SessionService } from '../src/core/platform/sessionService.js';
import { FakePlatform, waitFor } from './fakePlatform.js';
import { testTransport } from './testTransport.js';

describe('Hosted LSP URIs, init, WebSocket stream bridge, and Reconnector', () => {
  let platform: FakePlatform;

  beforeEach(async () => {
    platform = new FakePlatform();
    await platform.start();
  });

  afterEach(async () => {
    await platform.stop();
  });

  it('encodes and validates canonical datamimic:// document URIs with RFC 3986 uppercase hex', () => {
    const uri = DocumentUris.of('proj-1', 'models/ü space+plus.xml');
    expect(uri).toBe('datamimic://project/proj-1/models/%C3%BC%20space%2Bplus.xml');
    expect(DocumentUris.pathOf(uri, 'proj-1')).toBe('models/ü space+plus.xml');

    // Rejects lowercase hex, dot segments, wrong project, and non-canonical encoding
    expect(DocumentUris.pathOf('datamimic://project/proj-1/models/%c3%bc.xml', 'proj-1')).toBeNull();
    expect(DocumentUris.pathOf('datamimic://project/proj-1/../secret.xml', 'proj-1')).toBeNull();
    expect(DocumentUris.pathOf('datamimic://project/other/datamimic.xml', 'proj-1')).toBeNull();
    expect(DocumentUris.pathOf('datamimic://project/proj-1/%61.xml', 'proj-1')).toBeNull();
  });

  it('reads lsp/init, toggles config.lsp.enabled, and relays binary and text WebSocket frames with multibyte UTF-8', async () => {
    platform.addProject('p-lsp', 'LSP Project');
    const sessions = new SessionService({ load: () => undefined, save: () => {} });
    await sessions.initialize();
    await sessions.login(platform.origin, platform.validEmail, platform.validPassword);
    const http = new PlatformHttp(sessions, 'lsp-client-1');
    const lspApi = new LspApi(http);

    const init = await lspApi.init('p-lsp');
    expect(init.rootUri).toBe('datamimic://project/p-lsp');

    // Toggle off -> 403 LSP_DISABLED
    await lspApi.setEnabled('p-lsp', false);
    await expect(lspApi.init('p-lsp')).rejects.toSatisfy(
      (err: unknown) => err instanceof PlatformException && err.code === PlatformErrorCode.LSP_DISABLED,
    );

    // Toggle back on -> connect bridge and test binary + text frames with multibyte text
    await lspApi.setEnabled('p-lsp', true);

    for (const binary of [true, false]) {
      platform.lspBinaryFrames = binary;
      const received: string[] = [];
      let rejected = false;
      const links: string[] = [];

      const bridge = await openLspStreamBridge({
        transport: testTransport(sessions, 'lsp-client-1'),
        projectId: 'p-lsp',
        onRejected: () => {
          rejected = true;
        },
        onLink: (l) => links.push(l),
        pingIntervalMs: 60_000,
      });

      const parser = new LspFrameParser((msg) => received.push(msg));
      bridge.reader.on('data', (chunk: Buffer) => parser.push(chunk));

      expect(platform.lastLspHandshakeHeaders?.origin).toBe(platform.origin.value);
      expect(platform.lastLspHandshakeHeaders?.['x-datamimic-client-binding']).toBe('lsp-client-1');
      expect(platform.lastLspHandshakeHeaders?.cookie).toContain('datamimic_session=');

      const multiBytePayload = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'datamimic/echo',
        params: { text: 'Ümläut — 日本語 🚀' },
      });
      bridge.writer.write(frameLspMessage(multiBytePayload));

      await waitFor(() => received.length === 1);
      const parsed = JSON.parse(received[0]) as { result: { text: string } };
      expect(parsed.result.text).toBe('Ümläut — 日本語 🚀');
      expect(rejected).toBe(false);
      expect(links[0]).toBe('open');

      // Test mid-session policy close (1008) triggers onRejected
      bridge.writer.write(frameLspMessage(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'datamimic/policyClose' })));
      await waitFor(() => rejected);
      bridge.close();
    }
  });

  it('reports 403 handshake rejection and expires session on 401 handshake', async () => {
    platform.addProject('p-lsp2', 'LSP2');
    let expired = false;
    const sessions = new SessionService(
      { load: () => undefined, save: () => {} },
      () => {
        expired = true;
      },
    );
    await sessions.initialize();
    await sessions.login(platform.origin, platform.validEmail, platform.validPassword);

    platform.nextLspHandshakeStatus = 403;
    let rejected = false;
    await expect(
      openLspStreamBridge({
        transport: testTransport(sessions, 'b1'),
        projectId: 'p-lsp2',
        onRejected: () => {
          rejected = true;
        },
      }),
    ).rejects.toThrow(/403/);
    expect(rejected).toBe(true);

    platform.nextLspHandshakeStatus = 401;
    await expect(
      openLspStreamBridge({
        transport: testTransport(sessions, 'b1'),
        projectId: 'p-lsp2',
        onRejected: () => {},
      }),
    ).rejects.toThrow(/401/);
    await waitFor(() => expired);
    expect(sessions.current()).toBeNull();
  });

  it('backs off via Reconnector and cancels retries on reset or stop', async () => {
    let calls = 0;
    const reconnector = new Reconnector(
      async () => {
        calls += 1;
        if (calls < 2) {
          reconnector.retry();
        } else {
          reconnector.reset();
        }
      },
      [20, 30],
    );

    expect(reconnector.retrying).toBe(false);
    reconnector.retry();
    expect(reconnector.retrying).toBe(true);
    await waitFor(() => calls === 2);
    expect(reconnector.retrying).toBe(false);

    reconnector.retry();
    reconnector.stop();
    await sleep(60);
    expect(calls).toBe(2);
  });
});
