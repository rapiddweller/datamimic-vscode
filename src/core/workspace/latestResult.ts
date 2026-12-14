// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

/**
 * Keeps the result of the request that started last so a slow earlier request
 * never replaces a newer result.
 */
export class LatestResult<T> {
  private started = 0;
  private stored = 0;
  private value: T | undefined;

  get current(): T | undefined {
    return this.value;
  }

  begin(): number {
    this.started += 1;
    return this.started;
  }

  offer(ticket: number, result: T): T {
    if (ticket > this.stored) {
      this.stored = ticket;
      this.value = result;
    }
    if (this.value === undefined) {
      throw new Error('LatestResult has no stored value.');
    }
    return this.value;
  }
}
