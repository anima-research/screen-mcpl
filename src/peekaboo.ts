/**
 * Thin wrapper over the Peekaboo CLI (https://github.com/openclaw/Peekaboo).
 *
 * Everything screen-mcpl knows about the screen comes through here: one-shot
 * JSON commands (`pb`) and the long-running `capture live` session
 * (`startLive`) whose kept frames we pick up from disk as they land.
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

const execFileP = promisify(execFile);

export const PEEKABOO_BIN = process.env.PEEKABOO_BIN ?? 'peekaboo';

function peekabooBin(bin?: string): string {
  return bin ?? process.env.PEEKABOO_BIN ?? PEEKABOO_BIN;
}

export interface PbError { code?: string; message?: string; details?: string }
export interface PbResult<T = unknown> { success: boolean; data?: T; error?: PbError }

function normalizePbResult(v: unknown): PbResult | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.success !== 'boolean') return undefined;
  let error: PbError | undefined;
  if (typeof o.error === 'string') {
    error = { message: o.error };
  } else if (o.error && typeof o.error === 'object' && !Array.isArray(o.error)) {
    const e = o.error as Record<string, unknown>;
    error = {
      ...(typeof e.code === 'string' ? { code: e.code } : {}),
      ...(typeof e.message === 'string' ? { message: e.message } : {}),
      ...(typeof e.details === 'string' ? { details: e.details } : {}),
    };
  }
  return { success: o.success, ...(o.data !== undefined ? { data: o.data } : {}), ...(error ? { error } : {}) };
}

/** Extract and validate a Peekaboo JSON envelope, tolerating leading/trailing log lines. */
export function parsePbJson(s: string): PbResult | undefined {
  const t = s.trim();
  if (!t) return undefined;
  if (t.startsWith('{')) {
    try {
      const parsed = normalizePbResult(JSON.parse(t));
      if (parsed) return parsed;
    } catch { /* scan for embedded JSON object */ }
  }
  // Scan balanced top-level JSON objects from start to end, preferring the last valid envelope.
  let lastValid: PbResult | undefined;
  let i = 0;
  while (i < t.length) {
    const start = t.indexOf('{', i);
    if (start < 0) break;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let j = start; j < t.length; j++) {
      const ch = t[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) { end = j; break; }
      }
    }
    if (end > start) {
      try {
        const parsed = normalizePbResult(JSON.parse(t.slice(start, end + 1)));
        if (parsed) lastValid = parsed;
      } catch { /* not valid JSON; continue */ }
      i = end + 1;
    } else {
      i = start + 1;
    }
  }
  return lastValid;
}

/** Run a one-shot peekaboo command with --json and return its parsed envelope.
 *  Never throws: every failure mode becomes `{ success:false, error }`. */
export async function pb<T = unknown>(args: string[], opts: { timeoutMs?: number; bin?: string } = {}): Promise<PbResult<T>> {
  const bin = peekabooBin(opts.bin);
  const sub = args[0] ?? 'command';
  try {
    const { stdout } = await execFileP(bin, [...args, '--json'], {
      timeout: opts.timeoutMs ?? 30_000, maxBuffer: 64 * 1024 * 1024,
    });
    const parsed = parsePbJson(stdout);
    if (!parsed) {
      const msg = stdout.trim() ? `peekaboo ${sub} returned malformed JSON` : `peekaboo ${sub} returned empty output`;
      return { success: false, error: { code: 'INVALID_JSON', message: msg } };
    }
    return parsed as PbResult<T>;
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { stdout?: string; stderr?: string; killed?: boolean; signal?: NodeJS.Signals | null };
    if (err.stdout) {
      const parsed = parsePbJson(err.stdout);
      if (parsed && !parsed.success) return parsed as PbResult<T>;
    }
    if (err.stderr) {
      const parsed = parsePbJson(err.stderr);
      if (parsed && !parsed.success) return parsed as PbResult<T>;
    }
    if (err.code === 'ENOENT') return { success: false, error: { code: 'PEEKABOO_MISSING', message: `peekaboo binary not found (${bin}). Install: brew install openclaw/tap/peekaboo` } };
    if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { success: false, error: { code: 'MAX_BUFFER', message: `peekaboo ${sub} output exceeded buffer limit` } };
    if (err.killed || err.code === 'ETIMEDOUT') return { success: false, error: { code: 'TIMEOUT', message: `peekaboo ${sub} timed out` } };
    if (err.signal) return { success: false, error: { code: 'SIGNAL', message: (err.stderr ?? '').trim() || `peekaboo ${sub} killed by ${err.signal}` } };
    return { success: false, error: { code: 'EXEC', message: (err.stderr ?? '').trim() || err.message } };
  }
}

export function errorText(r: PbResult): string {
  const e = r.error ?? {};
  return [e.message, e.details && e.details !== e.message ? `(${e.details})` : '', e.code ? `[${e.code}]` : ''].filter(Boolean).join(' ');
}

// ── Permissions ──

export interface Permissions { screenRecording: boolean; accessibility: boolean; error?: string }

function entryGranted(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const o = entry as Record<string, unknown>;
  if (typeof o.isGranted === 'boolean') return o.isGranted;
  if (typeof o.granted === 'boolean') return o.granted;
  if (typeof o.is_granted === 'boolean') return o.is_granted;
  if (typeof o.status === 'string') return o.status.toLowerCase() === 'granted';
  return false;
}

export async function permissions(opts: { timeoutMs?: number; bin?: string } = {}): Promise<Permissions> {
  const r = await pb<Record<string, unknown>>(['permissions'], { timeoutMs: opts.timeoutMs ?? 15_000, bin: opts.bin });
  if (!r.success) return { screenRecording: false, accessibility: false, error: errorText(r) || 'permissions check failed' };
  const data = r.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { screenRecording: false, accessibility: false, error: 'unexpected permissions response' };
  }
  const perms = data.permissions;
  if (Array.isArray(perms)) {
    const has = (needle: string) => perms.some((p) => {
      if (!p || typeof p !== 'object') return false;
      const name = (p as Record<string, unknown>).name;
      return typeof name === 'string' && name.toLowerCase().includes(needle) && entryGranted(p);
    });
    return { screenRecording: has('screen'), accessibility: has('accessibility') };
  }
  const obj = (perms && typeof perms === 'object' ? perms : data) as Record<string, unknown>;
  const sr = obj.screenRecording ?? obj.screen_recording;
  const ax = obj.accessibility;
  if (typeof sr === 'boolean' || typeof ax === 'boolean') {
    return { screenRecording: sr === true, accessibility: ax === true };
  }
  return { screenRecording: false, accessibility: false, error: 'unexpected permissions response' };
}

// ── Targets ──

/** What to point the camera at. Exactly one of region / app / (nothing = whole screen). */
export interface Target {
  app?: string;
  windowTitle?: string;
  windowIndex?: number;
  screenIndex?: number;
  /** "x,y,width,height" in global display points. */
  region?: string;
}

export function describeTarget(t: Target): string {
  if (t.region) return `region ${t.region}`;
  if (t.app) {
    const w = t.windowTitle ? ` window "${t.windowTitle}"` : t.windowIndex != null ? ` window #${t.windowIndex}` : '';
    return `${t.app}${w}`;
  }
  return t.screenIndex != null ? `screen ${t.screenIndex}` : 'main screen';
}

export function targetArgs(t: Target): string[] {
  if (t.region) return ['--mode', 'area', '--region', t.region];
  if (t.app) {
    const a = ['--app', t.app, '--mode', 'window'];
    if (t.windowTitle) a.push('--window-title', t.windowTitle);
    if (t.windowIndex != null) a.push('--window-index', String(t.windowIndex));
    return a;
  }
  const a = ['--mode', 'screen'];
  if (t.screenIndex != null) a.push('--screen-index', String(t.screenIndex));
  return a;
}

// ── Live capture ──

export interface LiveOptions {
  target: Target;
  dir: string;
  /** Whole-frame change percent that counts as a change (Peekaboo --threshold). */
  threshold: number;
  highlight: boolean;
  durationSeconds: number;
  idleFps: number;
  activeFps: number;
  resolutionCap: number;
  maxFrames: number;
  /** Override binary path (defaults to PEEKABOO_BIN env / 'peekaboo'). */
  bin?: string;
  /** Frame directory poll interval in ms (default 250). */
  pollMs?: number;
  /** Grace period between SIGTERM and SIGKILL on stop() in ms (default 3000). */
  killGraceMs?: number;
}

export interface KeptFrame { index: number; path: string; at: number }

export interface LiveFrameInfo { index: number; file: string; timestampMs: number; changePercent: number; reason: string }
export interface LiveStats { framesKept?: number; framesSampled?: number; framesDiffFiltered?: number; captureFailures?: number }
export interface LiveOutcome {
  ok: boolean;
  error?: PbError;
  stats?: LiveStats;
  frames?: LiveFrameInfo[];
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

export interface LiveSession {
  /** Resolves when the capture process has exited and the last frames were collected. */
  done: Promise<LiveOutcome>;
  stop(): void;
  pid: number | undefined;
}

export type StartLive = (o: LiveOptions, onFrame: (f: KeptFrame) => void) => LiveSession;

const KEEP_RE = /^keep-(\d{4})\.png$/;
const MAX_LIVE_STDOUT = 16 * 1024 * 1024;

/**
 * Spawn `peekaboo capture live` into `o.dir` and hand each kept frame to
 * `onFrame` as soon as its file has stopped growing. Frame 1 of every session
 * is Peekaboo's forced baseline (100% change by definition) — the caller
 * decides what to do with it.
 */
export const startLive: StartLive = (o, onFrame) => {
  const bin = peekabooBin(o.bin);
  const args = [
    'capture', 'live', ...targetArgs(o.target),
    '--path', o.dir,
    '--duration', `${o.durationSeconds}s`,
    '--threshold', String(o.threshold),
    '--heartbeat', '0',
    '--idle-fps', String(o.idleFps),
    '--active-fps', String(o.activeFps),
    '--resolution-cap', String(o.resolutionCap),
    '--max-frames', String(o.maxFrames),
    '--capture-focus', 'background',
    ...(o.highlight ? ['--highlight-changes'] : []),
    '--json',
  ];
  let child: ChildProcess;
  try {
    child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    const code = err.code === 'ENOENT' ? 'PEEKABOO_MISSING' : 'SPAWN';
    return { pid: undefined, stop() {}, done: Promise.resolve({ ok: false, error: { code, message: err.message }, exitCode: null, signal: null }) };
  }
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (d: Buffer) => {
    if (stdout.length < MAX_LIVE_STDOUT) {
      stdout += d.toString();
      if (stdout.length > MAX_LIVE_STDOUT) stdout = stdout.slice(-MAX_LIVE_STDOUT);
    }
  });
  child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); if (stderr.length > 64_000) stderr = stderr.slice(-32_000); });

  // Frames appear as keep-NNNN.png; a frame is ready once its size is stable
  // across two polls (Peekaboo writes the PNG in one go, so this is cheap
  // insurance rather than a real race).
  const seen = new Set<number>();
  const sizes = new Map<number, number>();
  let polling = true;
  let stoppedByCaller = false;
  let stopping = false;
  let finished = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let sweepInFlight: Promise<void> | null = null;

  const sweepOnce = async (final: boolean) => {
    if (!final && (!polling || stoppedByCaller)) return;
    let names: string[];
    try { names = await readdir(o.dir); } catch { return; }
    const candidates: Array<{ index: number; name: string }> = [];
    for (const name of names) {
      const m = KEEP_RE.exec(name);
      if (!m) continue;
      const index = Number(m[1]);
      if (!seen.has(index)) candidates.push({ index, name });
    }
    candidates.sort((a, b) => a.index - b.index);
    for (const { index, name } of candidates) {
      if (stoppedByCaller) return;
      if (seen.has(index)) continue;
      const p = join(o.dir, name);
      let size: number;
      try { size = (await stat(p)).size; } catch { continue; }
      if (stoppedByCaller) return;
      if (size > 0 && (final || sizes.get(index) === size)) {
        seen.add(index);
        sizes.delete(index);
        try { onFrame({ index, path: p, at: Date.now() }); } catch { /* caller callback error must not break sweep */ }
      } else {
        sizes.set(index, size);
      }
    }
  };

  const triggerSweep = () => {
    if (!polling || stoppedByCaller || sweepInFlight) return;
    sweepInFlight = sweepOnce(false).finally(() => { sweepInFlight = null; });
  };

  const timer = setInterval(triggerSweep, o.pollMs ?? 250);

  const done = new Promise<LiveOutcome>((resolve) => {
    const finish = async (exitCode: number | null, signal: NodeJS.Signals | null, spawnErr?: Error) => {
      if (finished) return;
      finished = true;
      polling = false;
      clearInterval(timer);
      if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }
      if (sweepInFlight) { try { await sweepInFlight; } catch { /* ignore */ } }
      if (!stoppedByCaller && !spawnErr) await sweepOnce(true);
      const parsed = parsePbJson(stdout) as PbResult<{ stats?: LiveStats; frames?: LiveFrameInfo[] }> | undefined;
      if (spawnErr) {
        const code = (spawnErr as NodeJS.ErrnoException).code === 'ENOENT' ? 'PEEKABOO_MISSING' : 'SPAWN';
        resolve({ ok: false, error: { code, message: spawnErr.message }, exitCode, signal });
      } else if (stoppedByCaller) {
        resolve({ ok: true, exitCode, signal });
      } else if (parsed?.success) {
        resolve({ ok: true, stats: parsed.data?.stats, frames: parsed.data?.frames, exitCode, signal });
      } else if (signal) {
        const detail = stderr.trim().split('\n').slice(-3).join(' | ');
        resolve({ ok: false, error: { code: 'SIGNAL', message: detail || `peekaboo killed by ${signal}` }, exitCode, signal });
      } else {
        const stderrParsed = parsePbJson(stderr);
        const error: PbError = parsed?.error ?? stderrParsed?.error ?? (
          exitCode === 0
            ? { code: 'INVALID_JSON', message: stdout.trim() ? 'peekaboo capture live returned malformed JSON' : 'peekaboo capture live returned empty output' }
            : { code: 'EXIT', message: stderr.trim().split('\n').slice(-3).join(' | ') || `peekaboo exited ${exitCode}` }
        );
        resolve({ ok: false, error, exitCode, signal });
      }
    };
    child.once('error', (e) => void finish(null, null, e));
    child.once('close', (code, signal) => void finish(code, signal));
  });

  return {
    pid: child.pid,
    done,
    stop() {
      stoppedByCaller = true;
      polling = false;
      clearInterval(timer);
      if (stopping || finished) return;
      stopping = true;
      if (child.exitCode !== null || child.signalCode !== null) return;
      try { child.kill('SIGTERM'); } catch { /* gone */ }
      killTimer = setTimeout(() => {
        killTimer = undefined;
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch { /* gone */ }
        }
      }, o.killGraceMs ?? 3000);
      killTimer.unref?.();
    },
  };
};

// ── Daemon / TCC self-heal ──

/**
 * macOS attributes a Screen Recording request to the *responsible app*. A
 * peekaboo daemon spawned from tmux or launchd has none, so no prompt ever
 * appears and the Screen Recording pane silently refuses bare binaries via "+".
 * The grant that works is Terminal.app's — so when the grant is missing, relaunch
 * the daemon (manual mode, survives idle) from Terminal.app via AppleScript.
 */
let lastDaemonRepair = 0;
export async function ensureDaemon(log: (...a: unknown[]) => void): Promise<Permissions> {
  const before = await permissions();
  if (before.screenRecording) return before;
  if (Date.now() - lastDaemonRepair < 10 * 60_000) return before;
  lastDaemonRepair = Date.now();
  log('Screen Recording not granted to the current peekaboo daemon; relaunching it under Terminal.app');
  const bin = peekabooBin();
  try {
    await execFileP('osascript', ['-e', `tell application "Terminal" to do script "${bin} daemon stop; ${bin} daemon start; exit"`], { timeout: 15_000 });
  } catch (e) {
    log('osascript failed (Automation permission for Terminal?):', (e as Error).message);
    return before;
  }
  await new Promise(r => setTimeout(r, 5000));
  const after = await permissions();
  log(`after daemon relaunch: screenRecording=${after.screenRecording} accessibility=${after.accessibility}`);
  return after;
}

export async function daemonStatus(): Promise<string> {
  const r = await pb<{ pid?: number; lifecycleMode?: string; mode?: string }>(['daemon', 'status'], { timeoutMs: 10_000 });
  if (!r.success) return 'daemon: not running';
  const d = r.data ?? {};
  return `daemon pid ${d.pid ?? '?'} (${d.lifecycleMode ?? d.mode ?? 'auto'})`;
}
