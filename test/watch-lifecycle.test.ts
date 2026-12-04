import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WatchManager, type Burst, type WatchSpec, type WatchState } from '../src/watch.js';
import type { KeptFrame, LiveOptions, LiveOutcome, LiveSession } from '../src/peekaboo.js';

interface FakeSessionHandle {
  opts: LiveOptions;
  stopped: boolean;
  frame(file?: string): KeptFrame;
  end(outcome?: Partial<LiveOutcome>): void;
  reject(err: Error): void;
}

function createFakeLiveHarness() {
  const handles: FakeSessionHandle[] = [];
  const startLive = (opts: LiveOptions, cb: (f: KeptFrame) => void): LiveSession => {
    let idx = 0;
    let settled = false;
    let resolveDone!: (o: LiveOutcome) => void;
    let rejectDone!: (e: Error) => void;
    const done = new Promise<LiveOutcome>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    const finish = (o: LiveOutcome) => {
      if (settled) return;
      settled = true;
      resolveDone(o);
    };
    const handle: FakeSessionHandle = {
      opts,
      stopped: false,
      frame(file?: string) {
        idx += 1;
        const p = file ?? join(opts.dir, `keep-${String(idx).padStart(4, '0')}.png`);
        if (!existsSync(p)) writeFileSync(p, `frame-${idx}`);
        const f: KeptFrame = { index: idx, path: p, at: Date.now() };
        cb(f);
        return f;
      },
      end(partial: Partial<LiveOutcome> = {}) {
        const ok = partial.ok ?? true;
        finish({
          ok,
          exitCode: partial.exitCode ?? (ok ? 0 : 1),
          signal: partial.signal ?? null,
          error: partial.error,
          stats: partial.stats ?? (ok ? { framesKept: idx, framesSampled: idx, captureFailures: 0 } : undefined),
        });
      },
      reject(err: Error) {
        if (settled) return;
        settled = true;
        rejectDone(err);
      },
    };
    handles.push(handle);
    return {
      pid: 1000 + handles.length,
      done,
      stop() {
        handle.stopped = true;
        // Intentionally async like a real child exiting on SIGTERM
        setTimeout(() => finish({ ok: true, exitCode: null, signal: 'SIGTERM' }), 20);
      },
    };
  };
  return { startLive, handles };
}

function makeSpec(over: Partial<WatchSpec> = {}): WatchSpec {
  return {
    id: 'w',
    label: 'W',
    target: { app: 'Finder' },
    threshold: 2.5,
    coalesceSeconds: 0.05,
    maxHoldSeconds: 0.3,
    minIntervalSeconds: 0,
    image: 'inline',
    highlight: true,
    maxPx: 800,
    paused: false,
    createdAt: 0,
    ...over,
  };
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

test('error recovery: consecutive errors back off, then baseline restores watching and resets backoff', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'smcpl-life-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const harness = createFakeLiveHarness();
  const transitions: Array<{ prev: WatchState; next: WatchState }> = [];
  const m = new WatchManager(root, {
    push: async () => true,
    stateChanged: (_s, rt, prev) => transitions.push({ prev, next: rt.state }),
    log: () => {},
  }, {
    startLive: harness.startLive,
    initialBackoffMs: 40,
    maxBackoffMs: 120,
  });
  t.after(() => m.stopAll());

  const firstP = m.start(makeSpec({ image: 'none' }), 2000);
  await sleep(15);
  assert.equal(harness.handles.length, 1);

  // First failure: generic capture error -> blocked, retries after ~40ms
  const t0 = Date.now();
  harness.handles[0].end({ ok: false, error: { code: 'EXIT', message: 'transient glitch' } });
  const first = await firstP;
  assert.equal(first.ok, false);
  assert.equal((first as { state: WatchState }).state, 'blocked');

  // Wait for retry #1 (~40ms)
  await sleep(75);
  assert.equal(harness.handles.length, 2, 'first retry fired');
  const retry1Delay = Date.now() - t0;
  assert.ok(retry1Delay >= 30, `expected backoff delay, got ${retry1Delay}ms`);

  // Second consecutive failure: backoff doubles to 80ms
  const t1 = Date.now();
  harness.handles[1].end({ ok: false, error: { code: 'SIGNAL', message: 'peekaboo killed by SIGABRT' } });
  await sleep(45);
  assert.equal(harness.handles.length, 2, 'should not retry before doubled backoff (~80ms)');
  await sleep(65);
  assert.equal(harness.handles.length, 3, 'second retry fired after doubled backoff');
  assert.ok(Date.now() - t1 >= 70);

  // Recovery: baseline frame arrives -> watching, backoff resets to 40ms
  harness.handles[2].frame();
  assert.equal(m.get('w')!.rt.state, 'watching');
  assert.deepEqual(transitions, [
    { prev: 'starting', next: 'blocked' },
    { prev: 'blocked', next: 'watching' },
  ]);

  // Empty failed segment dirs (seg 1 & 2) should have been cleaned up; only seg 3 remains
  const segDirs = readdirSync(join(root, 'w')).filter(n => n.startsWith('seg-'));
  assert.equal(segDirs.length, 1, `expected only active segment dir, got ${segDirs.join(', ')}`);
});

test('synchronous startLive throw and rejected session.done recover without unhandled rejection', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'smcpl-life-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  let calls = 0;
  const states: WatchState[] = [];
  const m = new WatchManager(root, {
    push: async () => true,
    stateChanged: (_s, rt) => states.push(rt.state),
    log: () => {},
  }, {
    initialBackoffMs: 30,
    maxBackoffMs: 60,
    startLive: (opts, cb) => {
      calls += 1;
      if (calls === 1) throw new Error('spawn exploded');
      if (calls === 2) {
        return { pid: 2, stop() {}, done: Promise.reject(new Error('done rejected')) };
      }
      const p = join(opts.dir, 'keep-0001.png');
      writeFileSync(p, 'ok');
      setTimeout(() => cb({ index: 1, path: p, at: Date.now() }), 5);
      return { pid: 3, stop() {}, done: new Promise(() => {}) };
    },
  });
  t.after(() => m.stopAll());

  const first = await m.start(makeSpec({ image: 'none' }), 2000);
  assert.equal(first.ok, false);
  await sleep(160);
  assert.equal(calls, 3, 'recovered across sync throw and rejected promise');
  assert.equal(m.get('w')!.rt.state, 'watching');
  assert.deepEqual(states, ['blocked', 'watching']);
});

test('stop() during in-flight renderFrame suppresses push and cleans up orphaned output file', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'smcpl-life-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const harness = createFakeLiveHarness();
  const pushes: Burst[] = [];
  let releaseRender!: () => void;
  let renderedPath = '';
  let onRenderStart!: () => void;
  const renderGate = new Promise<void>((r) => { onRenderStart = r; });

  const m = new WatchManager(root, {
    push: async (_s, _rt, b) => { pushes.push(b); return true; },
    stateChanged: () => {},
    log: () => {},
  }, {
    startLive: harness.startLive,
    renderFrame: async (_cur, out) => {
      renderedPath = out;
      writeFileSync(out, 'fake-jpeg');
      onRenderStart();
      await new Promise<void>((r) => { releaseRender = r; });
      return { path: out, bytes: 9, boxes: 1, changePercent: 12 };
    },
  });

  const firstP = m.start(makeSpec({ coalesceSeconds: 0.03, image: 'inline' }), 2000);
  await sleep(15);
  harness.handles[0].frame(); // baseline
  await firstP;

  harness.handles[0].frame(); // change
  await renderGate;
  assert.ok(existsSync(renderedPath), 'render created output file before stop');

  // Stop while renderFrame is in flight
  assert.equal(m.stop('w'), true);
  assert.equal(harness.handles[0].stopped, true);

  // Release the in-flight render
  releaseRender();
  await sleep(50);

  assert.equal(pushes.length, 0, 'push must not be delivered after stop()');
  assert.equal(existsSync(renderedPath), false, 'orphaned rendered image must be deleted');
  assert.equal(m.get('w'), undefined);
});

test('stop() while start() is waiting settles start() immediately without hanging for waitMs', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'smcpl-life-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const harness = createFakeLiveHarness();
  const m = new WatchManager(root, {
    push: async () => true,
    stateChanged: () => {},
    log: () => {},
  }, { startLive: harness.startLive });

  const t0 = Date.now();
  const startP = m.start(makeSpec({ image: 'none' }), 10_000);
  await sleep(20);
  m.stop('w');
  const outcome = await startP;
  const elapsed = Date.now() - t0;

  assert.equal(outcome.ok, false);
  assert.equal((outcome as { state: WatchState }).state, 'stopped');
  assert.ok(elapsed < 500, `expected prompt settle on stop, took ${elapsed}ms`);
});

test('rapid pause+resume does not spawn duplicate concurrent segments or clobber new session', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'smcpl-life-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const harness = createFakeLiveHarness();
  const pushes: Burst[] = [];
  const m = new WatchManager(root, {
    push: async (_s, _rt, b) => { pushes.push(b); return true; },
    stateChanged: () => {},
    log: () => {},
  }, { startLive: harness.startLive });
  t.after(() => m.stopAll());

  const firstP = m.start(makeSpec({ image: 'none', coalesceSeconds: 0.08, maxHoldSeconds: 0.5 }), 2000);
  await sleep(15);
  harness.handles[0].frame(); // seg 1 baseline
  await firstP;
  harness.handles[0].frame(); // sets holdStart on seg 1

  // Mimic toolWatchSet restarting immediately via pause + resume
  m.update('w', { threshold: 1.0, paused: true });
  m.update('w', { paused: false });

  // Wait long enough for old session's async SIGTERM exit (20ms) and any spurious setImmediate
  await sleep(80);
  assert.equal(harness.handles.length, 2, 'must have exactly 2 sessions (old + resumed), no duplicate 3rd');
  assert.equal(harness.handles[0].stopped, true);
  assert.equal(harness.handles[1].stopped, false);

  // Stopping now must stop the NEW session (proving old session exit did not clobber l.session)
  m.stop('w');
  assert.equal(harness.handles[1].stopped, true, 'new session must be stopped when watch stops');
});

test('concurrent bursts during slow flush serialize pushNumbers and drain cleanly', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'smcpl-life-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const harness = createFakeLiveHarness();
  const pushes: Burst[] = [];
  let inFlightRenders = 0;
  let maxConcurrentRenders = 0;

  const m = new WatchManager(root, {
    push: async (_s, _rt, b) => { pushes.push(b); return true; },
    stateChanged: () => {},
    log: () => {},
  }, {
    startLive: harness.startLive,
    renderFrame: async (_cur, out) => {
      inFlightRenders += 1;
      maxConcurrentRenders = Math.max(maxConcurrentRenders, inFlightRenders);
      writeFileSync(out, 'jpg');
      await sleep(90);
      inFlightRenders -= 1;
      return { path: out, bytes: 3 };
    },
  });
  t.after(() => m.stopAll());

  const firstP = m.start(makeSpec({ coalesceSeconds: 0.03, maxHoldSeconds: 0.1, image: 'inline' }), 2000);
  await sleep(15);
  harness.handles[0].frame(); // baseline
  await firstP;

  // Burst 1
  harness.handles[0].frame();
  await sleep(50); // Burst 1 flush is now inside 90ms renderFrame
  // Burst 2 arrives and its quietTimer (30ms) fires while Burst 1 is still rendering
  harness.handles[0].frame();
  harness.handles[0].frame();
  await sleep(260);

  assert.equal(maxConcurrentRenders, 1, 'renderFrame/flush must never overlap');
  assert.equal(pushes.length, 2, `expected 2 serialized pushes, got ${pushes.length}`);
  assert.deepEqual(pushes.map(p => p.pushNumber), [1, 2]);
  assert.notEqual(pushes[0].imagePath, pushes[1].imagePath, 'pushed files must not collide');
});

test('renderFrame error removes partial output and falls back to raw frame; throwing sink does not deadlock flush', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'smcpl-life-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const harness = createFakeLiveHarness();
  let pushCalls = 0;
  const pushedPaths: Array<string | undefined> = [];
  let partialOut = '';

  const m = new WatchManager(root, {
    push: async (_s, _rt, b) => {
      pushCalls += 1;
      pushedPaths.push(b.imagePath);
      if (pushCalls === 1) throw new Error('sink exploded');
      return true;
    },
    stateChanged: () => {},
    log: () => {},
  }, {
    startLive: harness.startLive,
    renderFrame: async (_cur, out) => {
      partialOut = out;
      writeFileSync(out, 'corrupt-partial');
      throw new Error('render boom');
    },
  });
  t.after(() => m.stopAll());

  const firstP = m.start(makeSpec({ coalesceSeconds: 0.03, image: 'inline' }), 2000);
  await sleep(15);
  harness.handles[0].frame(); // baseline
  await firstP;

  const f2 = harness.handles[0].frame();
  await sleep(80);
  assert.equal(pushCalls, 1);
  assert.equal(pushedPaths[0], f2.path, 'fell back to raw frame path on render error');
  assert.equal(existsSync(partialOut), false, 'partial output file removed on render error');

  // Verify flush lock was released after sink threw
  const f3 = harness.handles[0].frame();
  await sleep(80);
  assert.equal(pushCalls, 2, 'subsequent flush still runs after sink threw');
  assert.equal(pushedPaths[1], f3.path);
  assert.equal(m.get('w')!.rt.pushes, 1);

  // Verify no leftover reference temp files
  const leftovers = readdirSync(join(root, 'w')).filter(n => n.includes('.tmp-'));
  assert.deepEqual(leftovers, []);
});

test('stopping inside stateChanged callback does not leak retryTimer', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'smcpl-life-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const harness = createFakeLiveHarness();
  const m = new WatchManager(root, {
    push: async () => true,
    stateChanged: (s, rt) => {
      if (rt.state === 'blocked') m.stop(s.id);
    },
    log: () => {},
  }, {
    startLive: harness.startLive,
    initialBackoffMs: 25,
  });

  const firstP = m.start(makeSpec({ image: 'none' }), 2000);
  await sleep(15);
  harness.handles[0].end({ ok: false, error: { code: 'EXIT', message: 'fail' } });
  await firstP;
  await sleep(90);

  assert.equal(harness.handles.length, 1, 'no retry must run after stop() inside stateChanged');
});

test('stopAll() clears pending quietTimer, flushTimer, retryTimer, and start timeout with no leaked callbacks', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'smcpl-life-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const activeTimers = new Set<unknown>();
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const id = origSetTimeout((...cbArgs: unknown[]) => {
      activeTimers.delete(id);
      fn(...cbArgs);
    }, ms, ...args);
    activeTimers.add(id);
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout> | undefined) => {
    if (id !== undefined) activeTimers.delete(id);
    return origClearTimeout(id);
  }) as typeof clearTimeout;
  t.after(() => {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  });

  const harness = createFakeLiveHarness();
  const pushes: Burst[] = [];
  const m = new WatchManager(root, {
    push: async (_s, _rt, b) => { pushes.push(b); return true; },
    stateChanged: () => {},
    log: () => {},
  }, {
    startLive: harness.startLive,
    initialBackoffMs: 5000,
  });

  // Watch 1: active quietTimer + minInterval flushTimer
  const p1 = m.start(makeSpec({ id: 'w1', image: 'none', coalesceSeconds: 5, maxHoldSeconds: 10 }), 5000);
  await new Promise(r => origSetTimeout(r, 15));
  harness.handles[0].frame(); // baseline -> clears start timeout
  await p1;
  harness.handles[0].frame(); // schedules quietTimer (5000ms)

  // Watch 2: failed segment -> schedules retryTimer (5000ms)
  const p2 = m.start(makeSpec({ id: 'w2', image: 'none' }), 5000);
  await new Promise(r => origSetTimeout(r, 15));
  harness.handles[1].end({ ok: false, error: { code: 'EXIT', message: 'fail' } });
  await p2;

  assert.ok(activeTimers.size >= 2, `expected active quiet + retry timers, got ${activeTimers.size}`);

  // Stop all watches; only harness's 20ms fake SIGTERM timers (if any) may be pending briefly
  m.stopAll();
  await new Promise(r => origSetTimeout(r, 40));

  assert.equal(activeTimers.size, 0, `expected 0 leaked timers after stopAll(), found ${activeTimers.size}`);
  assert.equal(pushes.length, 0);
});
