// DATAMIMIC for VS Code
// Copyright (c) 2026 rapiddweller
// SPDX-License-Identifier: MIT

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GenerationApi, TaskLog, TaskObservation } from '../src/core/generation/generationApi.js';
import { GenerationRunRegistry } from '../src/core/generation/runRegistry.js';
import type { GenerationSnapshot, RunRef } from '../src/core/generation/index.js';
import { type AuthSessionContext, PlatformOrigin, createProjectRef } from '../src/core/platform/index.js';

const POLL_MS = 2_000;

interface StubCalls {
  observe: Array<{ origin: string; projectId: string; taskId: string }>;
  logs: number;
  previews: number;
  stop: string[];
}

/** Minimal GenerationApi stub. Each task key maps to scripted observation and log results. */
function stubApi(script: {
  observe: (key: string) => TaskObservation | Error;
  logs?: (key: string) => TaskLog;
}): { api: GenerationApi; calls: StubCalls } {
  const calls: StubCalls = { observe: [], logs: 0, previews: 0, stop: [] };
  const bound = (origin: PlatformOrigin): GenerationApi =>
    ({
      forContext: (context: AuthSessionContext) => bound(context.origin),
      observe: async (projectId: string, taskId: string) => {
        calls.observe.push({ origin: origin.value, projectId, taskId });
        const result = script.observe(`${origin.value}|${projectId}|${taskId}`);
        if (result instanceof Error) {
          throw result;
        }
        return result;
      },
      logs: async (projectId: string, taskId: string) => {
        calls.logs += 1;
        return script.logs?.(`${origin.value}|${projectId}|${taskId}`) ?? { content: '', completed: true };
      },
      previews: async () => {
        calls.previews += 1;
        return [];
      },
      stop: async (taskId: string) => {
        calls.stop.push(taskId);
      },
    }) as unknown as GenerationApi;
  return { api: bound(PlatformOrigin.parse('http://unbound.invalid')), calls };
}

function auth(origin: PlatformOrigin, epoch: number): AuthSessionContext {
  return {
    epoch,
    origin,
    isCurrent: () => true,
    assertCurrent: () => {},
    runIfCurrent: (action) => action(),
  };
}

const ORIGIN_A = PlatformOrigin.parse('http://platform-a.test');
const ORIGIN_B = PlatformOrigin.parse('http://platform-b.test');

function ref(origin: PlatformOrigin, projectId: string, taskId: string, epoch = 1): RunRef {
  return { project: createProjectRef(origin, projectId), taskId, auth: auth(origin, epoch) };
}

/** Lets pending promise callbacks run without advancing fake time. */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

describe('GenerationRunRegistry: one observation owner per run', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('polls once per interval for a terminal and a panel subscriber, and stops polling at terminal state', async () => {
    let status: 'RUNNING' | 'SUCCESS' = 'RUNNING';
    const { api, calls } = stubApi({
      observe: () => ({ kind: 'known', status }),
      logs: () => ({ content: 'line\n', completed: status === 'SUCCESS' }),
    });
    const registry = new GenerationRunRegistry({ api, pollIntervalMs: POLL_MS });
    const runRef = ref(ORIGIN_A, 'p-1', 't-1');

    const terminal: GenerationSnapshot[] = [];
    const panel: GenerationSnapshot[] = [];
    const run = registry.observe(runRef);
    run.subscribe((s) => terminal.push(s));
    // The panel opens the same task from history and gets the same owner.
    const sameRun = registry.observe(runRef);
    expect(sameRun).toBe(run);
    sameRun.subscribe((s) => panel.push(s));
    await settle();

    expect(calls.observe).toHaveLength(1);
    expect(panel.length).toBeGreaterThanOrEqual(1);

    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(calls.observe).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(calls.observe).toHaveLength(3);

    status = 'SUCCESS';
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(calls.observe).toHaveLength(4);
    expect(terminal.at(-1)?.needsRefresh).toBe(false);
    expect(panel.at(-1)?.status).toBe('SUCCESS');

    await vi.advanceTimersByTimeAsync(POLL_MS * 5);
    expect(calls.observe).toHaveLength(4);
    registry.dispose();
  });

  it('deduplicates a manual refresh with an in-flight poll', async () => {
    const { api, calls } = stubApi({ observe: () => ({ kind: 'known', status: 'RUNNING' }) });
    const registry = new GenerationRunRegistry({ api, pollIntervalMs: POLL_MS });
    const run = registry.observe(ref(ORIGIN_A, 'p-1', 't-1'));
    run.subscribe(() => {});
    const a = run.refreshNow();
    const b = run.refreshNow();
    expect(a).toBe(b);
    await settle();
    expect(calls.observe).toHaveLength(1);
    registry.dispose();
  });

  it('keeps the other consumer working when one closes, and cleans up when both close', async () => {
    const { api, calls } = stubApi({
      observe: () => ({ kind: 'known', status: 'RUNNING' }),
      logs: () => ({ content: '', completed: false }),
    });
    const registry = new GenerationRunRegistry({ api, pollIntervalMs: POLL_MS });
    const run = registry.observe(ref(ORIGIN_A, 'p-1', 't-1'));
    const terminal: GenerationSnapshot[] = [];
    const releaseTerminal = run.subscribe((s) => terminal.push(s));
    const releasePanel = run.subscribe(() => {});
    await settle();

    // Closing the panel never cancels the platform task.
    releasePanel();
    releasePanel();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(calls.observe).toHaveLength(2);
    expect(terminal).toHaveLength(2);
    expect(calls.stop).toEqual([]);
    expect(registry.activeCount).toBe(1);

    releaseTerminal();
    expect(registry.activeCount).toBe(0);
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);
    expect(calls.observe).toHaveLength(2);
    expect(calls.stop).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    // Reopening observes the current remote run with a new local owner.
    const reopened = registry.observe(ref(ORIGIN_A, 'p-1', 't-1'));
    expect(reopened).not.toBe(run);
    reopened.subscribe(() => {});
    await settle();
    expect(calls.observe).toHaveLength(3);
    registry.dispose();
  });

  it('closing the terminal first leaves the panel subscriber polling', async () => {
    const { api, calls } = stubApi({ observe: () => ({ kind: 'known', status: 'RUNNING' }) });
    const registry = new GenerationRunRegistry({ api, pollIntervalMs: POLL_MS });
    const run = registry.observe(ref(ORIGIN_A, 'p-1', 't-1'));
    const releaseTerminal = run.subscribe(() => {});
    const panel: GenerationSnapshot[] = [];
    run.subscribe((s) => panel.push(s));
    await settle();
    releaseTerminal();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(calls.observe).toHaveLength(2);
    expect(panel).toHaveLength(2);
    registry.dispose();
  });

  it('unsubscribing or disposing observation never requests a platform stop', async () => {
    const { api, calls } = stubApi({ observe: () => ({ kind: 'known', status: 'RUNNING' }) });
    const registry = new GenerationRunRegistry({ api, pollIntervalMs: POLL_MS });
    const run = registry.observe(ref(ORIGIN_A, 'p-1', 't-1'));
    const release = run.subscribe(() => {});
    release();
    expect(calls.stop).toEqual([]);
    registry.dispose();
    expect(calls.stop).toEqual([]);
  });

  it('reports unavailable and unknown states without inferring success', async () => {
    let observation: TaskObservation = { kind: 'unavailable' };
    const { api } = stubApi({ observe: () => observation });
    const registry = new GenerationRunRegistry({ api, pollIntervalMs: POLL_MS });

    const missing: GenerationSnapshot[] = [];
    registry.observe(ref(ORIGIN_A, 'p-1', 'gone')).subscribe((s) => missing.push(s));
    await settle();
    expect(missing.at(-1)).toMatchObject({ status: null, unavailable: true, needsRefresh: false, active: false });

    observation = { kind: 'unknown' };
    const unknown: GenerationSnapshot[] = [];
    registry.observe(ref(ORIGIN_A, 'p-1', 'odd')).subscribe((s) => unknown.push(s));
    await settle();
    expect(unknown.at(-1)).toMatchObject({ status: 'UNKNOWN', unavailable: false });
    expect(unknown.at(-1)?.status).not.toBe('SUCCESS');
    registry.dispose();
  });

  it('keeps pending visibility after start and keeps polling until the task appears', async () => {
    let visible = false;
    const { api, calls } = stubApi({
      observe: () => (visible ? { kind: 'known', status: 'RUNNING' } : { kind: 'unavailable' }),
    });
    const registry = new GenerationRunRegistry({ api, pollIntervalMs: POLL_MS });
    const snaps: GenerationSnapshot[] = [];
    registry.observe(ref(ORIGIN_A, 'p-1', 't-1'), { awaitVisibility: true }).subscribe((s) => snaps.push(s));
    await settle();
    expect(snaps.at(-1)).toMatchObject({ unavailable: false, needsRefresh: true });
    visible = true;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(calls.observe).toHaveLength(2);
    expect(snaps.at(-1)?.status).toBe('RUNNING');
    registry.dispose();
  });

  it('keeps polling a terminal run until its log is complete', async () => {
    let logDone = false;
    const { api, calls } = stubApi({
      observe: () => ({ kind: 'known', status: 'WORKER_FAILURE' }),
      logs: () => ({ content: logDone ? 'a\nb\n' : 'a\n', completed: logDone }),
    });
    const registry = new GenerationRunRegistry({ api, pollIntervalMs: POLL_MS });
    const snaps: GenerationSnapshot[] = [];
    registry.observe(ref(ORIGIN_A, 'p-1', 't-1')).subscribe((s) => snaps.push(s));
    await settle();
    expect(snaps.at(-1)).toMatchObject({ status: 'WORKER_FAILURE', active: false, logCompleted: false, needsRefresh: true });

    logDone = true;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(snaps.at(-1)).toMatchObject({ log: 'a\nb\n', logCompleted: true, needsRefresh: false });
    await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    expect(calls.observe).toHaveLength(2);
    registry.dispose();
  });

  it('surfaces a failed observation and keeps polling', async () => {
    let fail = true;
    const { api, calls } = stubApi({
      observe: () => (fail ? new Error('network down') : { kind: 'known', status: 'RUNNING' }),
    });
    const registry = new GenerationRunRegistry({ api, pollIntervalMs: POLL_MS });
    const snaps: GenerationSnapshot[] = [];
    registry.observe(ref(ORIGIN_A, 'p-1', 't-1')).subscribe((s) => snaps.push(s));
    await settle();
    expect(snaps.at(-1)?.statusError?.message).toBe('network down');
    expect(snaps.at(-1)?.status).toBeNull();
    expect(snaps.at(-1)?.needsRefresh).toBe(true);

    fail = false;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(calls.observe).toHaveLength(2);
    expect(snaps.at(-1)).toMatchObject({ status: 'RUNNING', statusError: null });
    registry.dispose();
  });

  it('keeps the same task ID in distinct project contexts apart', async () => {
    const { api, calls } = stubApi({
      observe: (key) => ({ kind: 'known', status: key.startsWith('http://platform-a.test') ? 'RUNNING' : 'WORKER_FAILURE' }),
    });
    const registry = new GenerationRunRegistry({ api, pollIntervalMs: POLL_MS });
    const a = registry.observe(ref(ORIGIN_A, 'p-1', 'same'));
    const otherProject = registry.observe(ref(ORIGIN_A, 'p-2', 'same'));
    const otherOrigin = registry.observe(ref(ORIGIN_B, 'p-1', 'same'));
    expect(new Set([a, otherProject, otherOrigin]).size).toBe(3);
    expect(registry.activeCount).toBe(3);

    const seenA: GenerationSnapshot[] = [];
    const seenB: GenerationSnapshot[] = [];
    a.subscribe((s) => seenA.push(s));
    otherOrigin.subscribe((s) => seenB.push(s));
    await settle();
    expect(seenA.at(-1)?.status).toBe('RUNNING');
    expect(seenB.at(-1)?.status).toBe('WORKER_FAILURE');
    expect(calls.observe).toEqual(
      expect.arrayContaining([
        { origin: 'http://platform-a.test', projectId: 'p-1', taskId: 'same' },
        { origin: 'http://platform-b.test', projectId: 'p-1', taskId: 'same' },
      ]),
    );
    registry.dispose();
  });

  it('ends observation on session invalidation and on a new session epoch, and tells subscribers', async () => {
    const { api, calls } = stubApi({ observe: () => ({ kind: 'known', status: 'RUNNING' }) });
    const registry = new GenerationRunRegistry({ api, pollIntervalMs: POLL_MS });

    const ended: string[] = [];
    const first = registry.observe(ref(ORIGIN_A, 'p-1', 't-1', 1));
    first.subscribe(() => {}, () => ended.push('epoch-1'));
    await settle();

    // A new authenticated session replaces the old owner for the same run.
    const second = registry.observe(ref(ORIGIN_A, 'p-1', 't-1', 2));
    expect(second).not.toBe(first);
    expect(ended).toEqual(['epoch-1']);
    await expect(first.refreshNow()).rejects.toThrow();

    second.subscribe(() => {}, () => ended.push('epoch-2'));
    await settle();
    registry.invalidateSession(2);
    expect(ended).toEqual(['epoch-1', 'epoch-2']);
    expect(registry.activeCount).toBe(0);

    const observedBefore = calls.observe.length;
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);
    expect(calls.observe).toHaveLength(observedBefore);
    expect(vi.getTimerCount()).toBe(0);

    // Subscribing to a closed handle reports the end at once.
    first.subscribe(() => {}, () => ended.push('late'));
    expect(ended).toEqual(['epoch-1', 'epoch-2', 'late']);
    expect(calls.stop).toEqual([]);
  });

  it('dispose stops every observation without a platform stop', async () => {
    const { api, calls } = stubApi({ observe: () => ({ kind: 'known', status: 'RUNNING' }) });
    const registry = new GenerationRunRegistry({ api, pollIntervalMs: POLL_MS });
    let ended = 0;
    registry.observe(ref(ORIGIN_A, 'p-1', 't-1')).subscribe(() => {}, () => (ended += 1));
    registry.observe(ref(ORIGIN_A, 'p-1', 't-2')).subscribe(() => {}, () => (ended += 1));
    await settle();
    registry.dispose();
    expect(ended).toBe(2);
    expect(registry.activeCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(calls.stop).toEqual([]);
  });

  it('ends the observation and stops polling when its sign-in ends', async () => {
    const { api, calls } = stubApi({ observe: () => ({ kind: 'known', status: 'RUNNING' }) });
    const registry = new GenerationRunRegistry({ api, pollIntervalMs: POLL_MS });
    let current = true;
    const runRef = { ...ref(ORIGIN_A, 'p-1', 't-1'), auth: { ...auth(ORIGIN_A, 1), isCurrent: () => current } };
    let ended = 0;
    registry.observe(runRef).subscribe(() => {}, () => (ended += 1));
    await settle();
    expect(calls.observe).toHaveLength(1);

    current = false;
    await vi.advanceTimersByTimeAsync(POLL_MS * 3);

    expect(calls.observe).toHaveLength(1);
    expect(ended).toBe(1);
    expect(registry.activeCount).toBe(0);
  });

  it('binds polling to the context of the run and drops a result that arrives after its sign-in ended', async () => {
    let current = true;
    const { api } = stubApi({
      observe: () => {
        current = false;
        return { kind: 'known', status: 'RUNNING' };
      },
    });
    const forContext = vi.spyOn(api, 'forContext');
    const registry = new GenerationRunRegistry({ api, pollIntervalMs: POLL_MS });
    const context = { ...auth(ORIGIN_A, 1), isCurrent: () => current };
    const snapshots: GenerationSnapshot[] = [];
    let ended = 0;

    const run = registry.observe({ ...ref(ORIGIN_A, 'p-1', 't-1'), auth: context });
    run.subscribe((snapshot) => snapshots.push(snapshot), () => (ended += 1));
    await settle();

    expect(forContext.mock.calls[0]?.[0]).toBe(context);
    expect(snapshots).toEqual([]);
    expect(run.latest).toBeNull();
    expect(ended).toBe(1);
    expect(registry.activeCount).toBe(0);
  });
});
