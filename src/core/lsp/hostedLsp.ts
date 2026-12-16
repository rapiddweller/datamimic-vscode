// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { type PlatformHttpClient, encodeQueryValue } from '../platform/index.js';
import { DocumentRef } from '../workspace/index.js';

const PREFIX = 'datamimic://project/';
const UNRESERVED = /^[A-Za-z0-9\-._~]$/;

function encodeSegment(segment: string): string {
  const bytes = Buffer.from(segment, 'utf8');
  let out = '';
  for (const byte of bytes) {
    const ch = String.fromCharCode(byte);
    if (byte < 0x80 && UNRESERVED.test(ch)) {
      out += ch;
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return out;
}

function decodeSegment(segment: string): string | null {
  const bytes: number[] = [];
  for (let i = 0; i < segment.length; ) {
    if (segment[i] === '%') {
      if (i + 3 > segment.length) {
        return null;
      }
      const hex = segment.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) {
        return null;
      }
      bytes.push(Number.parseInt(hex, 16));
      i += 3;
    } else {
      const code = segment.charCodeAt(i);
      if (code >= 0x80) {
        return null;
      }
      bytes.push(code);
      i += 1;
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

/**
 * Canonical document URIs accepted by the hosted DATAMIMIC language server:
 * `datamimic://project/<project-id>/<path>` with RFC 3986 uppercase percent-encoding per segment.
 */
export const DocumentUris = {
  root(projectId: string): string {
    return PREFIX + encodeSegment(projectId);
  },

  of(projectId: string, projectPath: string): string {
    const validated = new DocumentRef(projectId, projectPath);
    const encodedPath = validated.path.split('/').map(encodeSegment).join('/');
    return `${DocumentUris.root(projectId)}/${encodedPath}`;
  },

  /** Returns the project-relative POSIX path for a canonical URI of [projectId], or null if non-canonical. */
  pathOf(uri: string, projectId: string): string | null {
    const prefix = `${DocumentUris.root(projectId)}/`;
    if (!uri.startsWith(prefix)) {
      return null;
    }
    const segments = uri.slice(prefix.length).split('/');
    const decoded: string[] = [];
    for (const seg of segments) {
      const text = decodeSegment(seg);
      if (text === null || !DocumentRef.isValidSegment(text) || encodeSegment(text) !== seg) {
        return null;
      }
      decoded.push(text);
    }
    return decoded.join('/');
  },
};

export interface LspInit {
  readonly rootUri: string;
  readonly rawBody: Record<string, unknown>;
}

interface LspInitIdentity {
  project_id?: string;
  root_uri?: string;
  [key: string]: unknown;
}

export class LspApi {
  constructor(private readonly http: PlatformHttpClient) {}

  /** Turns the project's language server on or off for everyone by merging `config.lsp.enabled`. */
  async setEnabled(projectId: string, enabled: boolean): Promise<void> {
    await this.http.send('PUT', `/api/v2/projects/${encodeQueryValue(projectId)}`, {
      kind: 'json',
      text: JSON.stringify({ config: { lsp: { enabled } } }),
    });
  }

  /** Reads LSP initialization parameters. Throws PlatformException(LSP_DISABLED) when turned off. */
  async init(projectId: string): Promise<LspInit> {
    const raw = await this.http.getJson<LspInitIdentity>(
      `/api/v2/projects/${encodeQueryValue(projectId)}/lsp/init`,
    );
    if (raw.project_id !== projectId || raw.root_uri !== DocumentUris.root(projectId)) {
      throw new Error('The platform returned the language server of another project.');
    }
    return { rootUri: raw.root_uri, rawBody: raw };
  }
}
