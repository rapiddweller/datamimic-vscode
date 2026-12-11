// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

/** Boundary validation helpers for untrusted external JSON payloads. */
export function expectRecord(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${context}: expected an object.`);
  }
  return value as Record<string, unknown>;
}

export function expectArray(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid ${context}: expected an array.`);
  }
  return value;
}

export function expectNonEmptyString(value: unknown, context: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid ${context}: expected a non-empty string.`);
  }
  return value;
}

export function expectString(value: unknown, context: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${context}: expected a string.`);
  }
  return value;
}

export function expectOptionalNullableString(value: unknown, context: string): string | null | undefined {
  if (value === undefined || value === null) {
    return value;
  }
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${context}: expected a string or null.`);
  }
  return value;
}

export function expectFiniteNumber(value: unknown, context: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid ${context}: expected a finite number.`);
  }
  return value;
}
