// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

const OFFSET_SUFFIX = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * Parses a timestamp returned by the platform.
 * The platform stores naive UTC timestamps, which arrive with or without a timezone offset.
 */
export function parsePlatformInstant(value: string): Date {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new RangeError('Empty platform timestamp.');
  }
  const normalized = OFFSET_SUFFIX.test(trimmed) ? trimmed : `${trimmed}Z`;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) {
    throw new RangeError(`Invalid platform timestamp: ${value}`);
  }
  return parsed;
}
