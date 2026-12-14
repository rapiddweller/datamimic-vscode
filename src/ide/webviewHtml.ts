// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { randomBytes } from 'node:crypto';

/** Generates a cryptographic nonce for Webview Content-Security-Policy script tags. */
export function newNonce(): string {
  return randomBytes(16).toString('hex');
}

/** Escapes text for safe interpolation into HTML text nodes and quoted attributes. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Serializes JSON safely for embedding inside an inline `<script>` tag. */
export function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}
