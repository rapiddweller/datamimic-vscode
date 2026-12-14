// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

const DEFAULT_WAITS_MS = [2_000, 5_000, 15_000, 60_000];

/**
 * Retries [connect] with increasing waits after connection loss until [reset] or [stop].
 * Repeats the final wait so an offline machine polls at most once per minute.
 */
export class Reconnector {
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private connecting = false;
  private generation = 0;

  constructor(
    private readonly connect: () => Promise<void>,
    private readonly waitsMs: readonly number[] = DEFAULT_WAITS_MS,
  ) {
    if (waitsMs.length === 0) {
      throw new Error('Wait schedule must not be empty.');
    }
  }

  get retrying(): boolean {
    return this.attempt > 0;
  }

  retry(): void {
    this.clearTimer();
    const wait = this.waitsMs[Math.min(this.attempt, this.waitsMs.length - 1)];
    this.attempt += 1;
    const myGen = ++this.generation;
    this.timer = setTimeout(async () => {
      this.timer = null;
      if (myGen !== this.generation) {
        return;
      }
      this.connecting = true;
      try {
        await this.connect();
      } finally {
        this.connecting = false;
      }
    }, wait);
    this.timer.unref?.();
  }

  /** Clears failure count and cancels a waiting retry without interrupting an active connect call. */
  reset(): void {
    if (!this.connecting) {
      this.clearTimer();
      this.generation += 1;
    }
    this.attempt = 0;
  }

  /** Cancels any waiting retry and prevents pending callbacks from running. */
  stop(): void {
    this.clearTimer();
    this.generation += 1;
    this.attempt = 0;
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
