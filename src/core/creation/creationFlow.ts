// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import type { CreationRequest } from './street/creationRequest.js';
import { nameProblem as genericNameProblem } from './street/creationRequest.js';

export interface ChoiceOption {
  readonly value: string;
  readonly label: string;
}

export interface ChoiceField {
  readonly kind: 'choice';
  readonly id: string;
  readonly label: string;
  readonly options: readonly ChoiceOption[];
  readonly default: string;
}

export interface TextField {
  readonly kind: 'text';
  readonly id: string;
  readonly label: string;
  readonly required?: boolean;
  readonly advanced?: boolean;
  readonly default?: string;
  readonly hint?: string;
}

export interface FileField {
  readonly kind: 'file';
  readonly id: string;
  readonly label: string;
  readonly extensions: readonly string[];
}

export type Field = ChoiceField | TextField | FileField;

export function choiceValueIn(field: ChoiceField, values: Record<string, string>): string {
  const value = values[field.id] ?? field.default;
  if (!field.options.some((opt) => opt.value === value)) {
    throw new Error(`${value} is not an option of ${field.id}.`);
  }
  return value;
}

/** One choice in the creation dialog. A flow is pure data: it builds a request and performs no I/O. */
export interface CreationFlow {
  readonly id: string;
  readonly label: string;
  readonly fields: readonly Field[];
  readonly initialName: string;
  nameProblem(name: string): string | null;
  toRequest(dir: string, name: string, values?: Record<string, string>): CreationRequest;
}

export function defaultNameProblem(name: string): string | null {
  return genericNameProblem(name);
}
