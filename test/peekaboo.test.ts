import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { errorText, parsePbJson, pb, permissions, startLive, type KeptFrame } from '../src/peekaboo.js';
import { classify } from '../src/watch.js';

function makeFakeBin(dir: string, name: string, scriptBody: string): string {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${scriptBody}\n`, 'utf8');
  chmodSync(p, 0o755);
  return p;
}

function makeNodeBin(dir: string, name: string, jsBody: string): string {
  const p = join(dir, name);
  writeFileSync(p, `#!${process.execPath}\n${jsBody}\n`, 'utf8');
  chmodSync(p, 0o755);
  return p;
}

test('parsePbJson handles clean JSON, leading/trailing log noise, string errors, and rejects invalid shapes', () => {
  assert.deepEqual(parsePbJson('{"success":true,"data":{"ok":1}}'), { success: true, data: { ok: 1 } });

  // Leading log line containing braces + trailing warning
  const noisy = '2026-01-01 WARN {init} starting\n{"success":false,"error":{"code":"PERMISSION_DENIED","message":"denied"}}\nWARN: trailing note';
  assert.deepEqual(parsePbJson(noisy), {
    success: false,
    error: { code: 'PERMISSION_DENIED', message: 'denied' },
  });

  // String error normalized to PbError
  assert.deepEqual(parsePbJson('{"success":false,"error":"screen recording denied"}'), {
    success: false,
    error: { message: 'screen recording denied' },
  });

  // Invalid / non-envelope payloads
  assert.equal(parsePbJson(''), undefined);
  assert.equal(parsePbJson('not json at all'), undefined);
  assert.equal(parsePbJson('null'), undefined);
  assert.equal(parsePbJson('[]'), undefined);
  assert.equal(parsePbJson('123'), undefined);
  assert.equal(parsePbJson('{"foo":"bar"}'), undefined);
  assert.equal(parsePbJson('{"success":"yes"}'), undefined);
});

test('pb() handles missing binary, malformed JSON, empty output, non-zero exit (stdout/stderr JSON & plain text), and timeouts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'smcpl-pb-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Missing binary -> PEEKABOO_MISSING
  const missing = await pb(['permissions'], { bin: join(dir, 'does-not-exist') });
  assert.equal(missing.success, false);
  assert.equal(missing.error?.code, 'PEEKABOO_MISSING');

  // Exit 0 with malformed JSON -> INVALID_JSON
  const badJsonBin = makeFakeBin(dir, 'bad-json', 'printf "not valid json\\n"');
  const badJson = await pb(['app', 'list'], { bin: badJsonBin });
  assert.equal(badJson.success, false);
  assert.equal(badJson.error?.code, 'INVALID_JSON');

  // Exit 0 with empty stdout -> INVALID_JSON
  const emptyBin = makeFakeBin(dir, 'empty', 'exit 0');
  const empty = await pb(['app', 'list'], { bin: emptyBin });
  assert.equal(empty.success, false);
  assert.equal(empty.error?.code, 'INVALID_JSON');

  // Exit 0 with non-envelope JSON (null) -> INVALID_JSON
  const nullJsonBin = makeFakeBin(dir, 'null-json', 'printf "null\\n"');
  const nullJson = await pb(['app', 'list'], { bin: nullJsonBin });
  assert.equal(nullJson.success, false);
  assert.equal(nullJson.error?.code, 'INVALID_JSON');

  // Non-zero exit with structured JSON error on stdout
  const stdoutErrBin = makeFakeBin(
    dir,
    'stdout-err',
    `printf '{"success":false,"error":{"code":"PERMISSION_ERROR_SCREEN_RECORDING","message":"Screen Recording denied"}}\\n'; exit 1`,
  );
  const stdoutErr = await pb(['see'], { bin: stdoutErrBin });
  assert.equal(stdoutErr.success, false);
  assert.equal(stdoutErr.error?.code, 'PERMISSION_ERROR_SCREEN_RECORDING');
  assert.match(errorText(stdoutErr), /Screen Recording denied/);

  // Non-zero exit with structured JSON error on stderr
  const stderrErrBin = makeFakeBin(
    dir,
    'stderr-err',
    `printf '{"success":false,"error":{"code":"PERMISSION_ERROR_ACCESSIBILITY","message":"Accessibility denied"}}\\n' >&2; exit 2`,
  );
  const stderrErr = await pb(['window', 'list'], { bin: stderrErrBin });
  assert.equal(stderrErr.success, false);
  assert.equal(stderrErr.error?.code, 'PERMISSION_ERROR_ACCESSIBILITY');

  // Non-zero exit with plain text stderr
  const plainErrBin = makeFakeBin(dir, 'plain-err', 'printf "fatal daemon crash\\n" >&2; exit 3');
  const plainErr = await pb(['see'], { bin: plainErrBin });
  assert.equal(plainErr.success, false);
  assert.equal(plainErr.error?.code, 'EXEC');
  assert.equal(plainErr.error?.message, 'fatal daemon crash');

  // Timeout -> TIMEOUT
  const hangBin = makeFakeBin(dir, 'hang', 'sleep 5');
  const timedOut = await pb(['see'], { bin: hangBin, timeoutMs: 120 });
  assert.equal(timedOut.success, false);
  assert.equal(timedOut.error?.code, 'TIMEOUT');
  assert.match(timedOut.error?.message ?? '', /timed out/);
});

test('permissions() parses granted, denied, partial, alternative shapes, and malformed payloads safely', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'smcpl-perm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Screen Recording granted, Accessibility denied
  const srOnlyBin = makeFakeBin(
    dir,
    'perm-sr',
    `printf '{"success":true,"data":{"permissions":[{"name":"Screen Recording","isGranted":true},{"name":"Accessibility","isGranted":false}]}}\\n'`,
  );
  assert.deepEqual(await permissions({ bin: srOnlyBin }), { screenRecording: true, accessibility: false });

  // Screen Recording denied, Accessibility granted (with alternative status/granted fields & junk entry)
  const axOnlyBin = makeFakeBin(
    dir,
    'perm-ax',
    `printf '{"success":true,"data":{"permissions":[null,{"bad":1},{"name":"Screen Recording","status":"denied"},{"name":"Accessibility","status":"granted"}]}}\\n'`,
  );
  assert.deepEqual(await permissions({ bin: axOnlyBin }), { screenRecording: false, accessibility: true });

  // Object shape (snake_case)
  const objBin = makeFakeBin(
    dir,
    'perm-obj',
    `printf '{"success":true,"data":{"screen_recording":true,"accessibility":true}}\\n'`,
  );
  assert.deepEqual(await permissions({ bin: objBin }), { screenRecording: true, accessibility: true });

  // Unexpected non-array / empty data object returns error cleanly instead of throwing
  const weirdBin = makeFakeBin(dir, 'perm-weird', `printf '{"success":true,"data":{"unexpected":123}}\\n'`);
  const weird = await permissions({ bin: weirdBin });
  assert.equal(weird.screenRecording, false);
  assert.equal(weird.accessibility, false);
  assert.ok(weird.error);

  // Missing binary returns error string
  const missing = await permissions({ bin: join(dir, 'missing-pb') });
  assert.equal(missing.screenRecording, false);
  assert.equal(missing.accessibility, false);
  assert.match(missing.error ?? '', /PEEKABOO_MISSING/);
});

test('classify() handles Screen Recording, Accessibility, locked, missing binary, not-found, and empty errors', () => {
  // Screen Recording denied via code
  const srCode = classify({ code: 'PERMISSION_ERROR_SCREEN_RECORDING', message: 'denied' }, {}, 5000);
  assert.equal(srCode.state, 'blocked');
  assert.equal(srCode.retryMs, 60_000);

  // Screen Recording denied via message only (no PERMISSION code)
  const srMsg = classify({ code: 'EXIT', message: 'Screen Recording permission is required' }, {}, 5000);
  assert.equal(srMsg.state, 'blocked');
  assert.equal(srMsg.retryMs, 60_000);
  assert.match(srMsg.reason, /System Settings/);

  // Accessibility denied via listWindows detail
  const axDetail = classify({ code: 'EXEC', message: 'failed', details: 'listWindows requires accessibility' }, { app: 'Safari' }, 5000);
  assert.equal(axDetail.state, 'blocked');
  assert.equal(axDetail.retryMs, 60_000);
  assert.match(axDetail.reason, /Accessibility/);

  // Missing binary
  const missing = classify({ code: 'PEEKABOO_MISSING', message: 'not installed' }, {}, 5000);
  assert.equal(missing.state, 'blocked');
  assert.equal(missing.retryMs, 5 * 60_000);

  // Empty error object falls back to 'unknown' (not empty string)
  const empty = classify({}, {}, 1234);
  assert.equal(empty.state, 'blocked');
  assert.equal(empty.retryMs, 1234);
  assert.match(empty.reason, /unknown/);
});

test('startLive() delivers frames in index order, reads full stdout on close, handles crash vs caller stop, and escalates SIGKILL', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'smcpl-live-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const baseOpts = (segDir: string, bin: string) => ({
    target: {},
    dir: segDir,
    threshold: 2.5,
    highlight: false,
    durationSeconds: 5,
    idleFps: 1,
    activeFps: 4,
    resolutionCap: 800,
    maxFrames: 10,
    bin,
    pollMs: 25,
    killGraceMs: 120,
  });

  // 1. Out-of-order frame writes delivered in ascending index order + stdout JSON parsed on close
  const seg1 = join(dir, 'seg1');
  const okBin = makeNodeBin(dir, 'live-ok.mjs', `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const pathIdx = process.argv.indexOf('--path');
    const outDir = process.argv[pathIdx + 1];
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'keep-0002.png'), 'second');
    writeFileSync(join(outDir, 'keep-0001.png'), 'first');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ success: true, data: { stats: { framesKept: 2, framesSampled: 4, captureFailures: 0 } } }) + '\\n');
    }, 80);
  `);
  const frames1: KeptFrame[] = [];
  const s1 = startLive(baseOpts(seg1, okBin), (f) => frames1.push(f));
  const o1 = await s1.done;
  assert.equal(o1.ok, true);
  assert.equal(o1.stats?.framesKept, 2);
  assert.deepEqual(frames1.map(f => f.index), [1, 2], 'frames must be sorted by index');

  // 2. Unexpected signal crash (SIGABRT, NOT caller stop()) -> ok: false, code: SIGNAL
  const seg2 = join(dir, 'seg2');
  const crashBin = makeNodeBin(dir, 'live-crash.mjs', `
    process.stderr.write('fatal abort\\n');
    process.kill(process.pid, 'SIGABRT');
  `);
  const s2 = startLive(baseOpts(seg2, crashBin), () => {});
  const o2 = await s2.done;
  assert.equal(o2.ok, false, 'unexpected signal crash must not be reported as ok:true');
  assert.equal(o2.signal, 'SIGABRT');
  assert.equal(o2.error?.code, 'SIGNAL');

  // 3. Caller stop() on a child that ignores SIGTERM -> escalates to SIGKILL cleanly & returns ok: true
  const seg3 = join(dir, 'seg3');
  const readyFile = join(dir, 'stubborn-ready');
  const stubbornBin = makeFakeBin(
    dir,
    'live-stubborn',
    `trap '' TERM\nprintf ok > "${readyFile}"\nwhile :; do sleep 1; done`,
  );
  const s3 = startLive(baseOpts(seg3, stubbornBin), () => {});
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (existsSync(readyFile)) break;
    await new Promise(r => setTimeout(r, 15));
  }
  s3.stop();
  s3.stop(); // idempotent
  const o3 = await s3.done;
  assert.equal(o3.ok, true, 'caller-initiated stop resolves ok:true');
  assert.equal(o3.signal, 'SIGKILL');

  // 4. Missing binary in startLive -> PEEKABOO_MISSING
  const seg4 = join(dir, 'seg4');
  const s4 = startLive(baseOpts(seg4, join(dir, 'no-such-peekaboo')), () => {});
  const o4 = await s4.done;
  assert.equal(o4.ok, false);
  assert.equal(o4.error?.code, 'PEEKABOO_MISSING');
});
