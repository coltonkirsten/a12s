import { createHash, randomBytes } from 'node:crypto';
import { chownSync, existsSync, readFileSync, renameSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { ResumeError, type Adapter, type AdapterEvent, type McpServer, type RunningTurn, type TaskEvent, type ToolEvent, type TurnStatus } from './adapters/adapter.js';
import type { Config, HarnessKind } from './config.js';
import { credentialFiles, credentialGeneration, wireCredentials, type Wiring } from './credentials.js';
import { Detached, detachedPrompt, LinuxProcesses, tailOf, type DetachedTask, type ProcessTable } from './detached.js';
import { homeDisk, isDiskFull, nextLevel, type DiskLevel, type DiskUsage } from './disk.js';
import type { InboxOutcome, InboxRecord, Journal } from './journal.js';
import type { Skills } from './skills.js';

export interface SessionRecord {
  sessionId: string;
  harness: HarnessKind;
  cwd: string;
}

export interface TurnRequest {
  requestId: string;
  session: string;
  prompt: string;
  cwd?: string;
  /** The Controller's Batch description, copied into turn.started. */
  inbox?: Record<string, unknown>;
  /** Runs the owed restart_harness continuation; requestId must be its id and prompt is computerd's own. */
  continuation?: boolean;
  /** Recovery replay: return the turn if this requestId is known, else refuse it for good. */
  lookupOnly?: boolean;
}

export interface TurnReply {
  turnId: string;
  sessionId: string | null;
}

/** POST /v1/turns/{turn}/inbox: Messages for the running turn. Idempotent by requestId. */
export interface TurnInboxRequest {
  requestId: string;
  prompt: string;
  inbox: Record<string, unknown>;
  /** Recovery replay: return the outcome if this requestId is known, else refuse it for good. */
  lookupOnly?: boolean;
}

export interface TurnInboxReply {
  requestId: string;
  /** The turn the request named; with `joined`, the turn that took the Messages in. */
  turnId: string;
  outcome: InboxOutcome;
  /** With `started`: the turn the harness ran the Messages in. */
  startedTurn?: string;
  /** With `missed`: why the harness never received them. */
  reason?: string;
}

export type Phase = 'starting' | 'ready' | 'busy' | 'stopping' | 'disk-full';

/** How computerd reads the home drive's use, and how often. */
export interface DiskProbe {
  usage: () => DiskUsage | null;
  pollMs: number;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Delivery {
  requestId: string;
  target: ActiveTurn;
  req: TurnInboxRequest;
}

interface ActiveTurn {
  turnId: string;
  started: boolean;
  /** The harness received the turn's prompt. */
  dispatched: boolean;
  /** Messages may join it: it carries an inbox Batch, or the harness started it by itself. */
  takesMessages: boolean;
  stopRequested: boolean;
  done: Promise<void>;
  resolveDone: () => void;
}

/** How long background work may run: `defaultMs` unless the agent asks for up to `maxMs`; `graceMs` for a stop to land. */
export interface TaskLimits {
  defaultMs: number;
  maxMs: number;
  graceMs: number;
}

export const TASK_LIMITS: TaskLimits = { defaultMs: 2 * 3600_000, maxMs: 24 * 3600_000, graceMs: 30_000 };

/** A running background task's clock. `expired`: its limit passed and computerd is stopping it. */
interface TaskClock {
  kind: string;
  description: string;
  startedAt: number;
  deadline: number;
  timer: NodeJS.Timeout | null;
  expired: boolean;
  toolUseId?: string;
}

export interface BackgroundTask {
  id: string;
  kind: string;
  description: string;
  startedAt: string;
  deadline: string;
  toolUseId?: string;
}

/** How long a detached process has between SIGTERM and SIGKILL. */
const KILL_AFTER_MS = 5_000;

const CONTINUE_PROMPT = 'a12s restarted your harness at your request and resumed this session. Continue the task you were working on.';
const PRECHECK_TIMEOUT_MS = 60_000;
const SKILLS_SYNC_TIMEOUT_MS = 5_000;
const RECLAIM_DEBOUNCE_MS = 200;

/**
 * One Computer's runtime state: admission, the active turn, the session record, harness restarts. The harness
 * session outlives turns: a turn it starts by itself, when background work ends, runs in `background`.
 */
export class Computer {
  private base: 'starting' | 'ready' | 'stopping' = 'starting';
  private session: SessionRecord | null = null;
  /** Why session.json could not be used; `session: current` fails until `new`, an explicit id, or a repair. */
  private sessionDamaged: string | null = null;
  private resumePending = false;
  private active: ActiveTurn | null = null;
  private background: ActiveTurn | null = null;
  /** Messages handed to the running turn, until the harness took them in, ran them as a turn, or lost them. */
  private delivering: Delivery | null = null;
  /** The last turn to end and how, for the idle-boundary work a delivery's outcome defers. */
  private lastEnded: { turnId: string; status: TurnStatus } | null = null;
  private restarting = false;
  private restartRequested = false;
  private readonly inflight = new Map<string, { hash: string; reply: Promise<TurnReply> }>();
  /** The restart_harness continuation owed to the Controller, by id. */
  private owedContinuation: { id: string; parentTurn: string | null } | null = null;
  /** The credential generation actually in effect: wired, and any long-lived harness restarted with it. */
  private ackedGeneration: number | null = null;
  /** Copies the Controller's skills into the harness's skills folder; null when there is no Controller. */
  skills: Skills | null = null;
  /** The skills digest the running harness started with. */
  private skillsLoaded: string | null = null;
  private credentialTimer: NodeJS.Timeout | null = null;
  private failedGeneration: number | null = null;
  private watchers: FSWatcher[] = [];
  private reclaimTimer: NodeJS.Timeout | null = null;
  private readonly clocks = new Map<string, TaskClock>();
  /**
   * Tasks whose end was journaled before their start: a start travels in the turn's stream, an end after the turn
   * through the listener, which can overtake it.
   */
  private readonly endedEarly = new Set<string>();
  /** A task outlived its stop: the session restarts at the next moment no turn runs. */
  private forceStop = false;
  private readonly detached: Detached | null;
  /** Detached work that ended after the turn that started it, waiting for the turn that reports it. */
  private detachedEnded: { task: DetachedTask; tail: string | null }[] = [];
  private scanTimer: NodeJS.Timeout | null = null;
  /** A journal write failed for lack of space: admission is closed until a write succeeds again. */
  private diskFull = false;
  private diskLevel: DiskLevel = 'normal';
  private diskTimer: NodeJS.Timeout | null = null;
  private recovering = false;

  constructor(
    private readonly cfg: Config,
    private readonly journal: Journal,
    private readonly adapter: Adapter,
    private readonly mcpServers: Record<string, McpServer>,
    private readonly credentialPollMs = 2_000,
    private readonly limits: TaskLimits = TASK_LIMITS,
    processes: ProcessTable | null = LinuxProcesses.available() ? new LinuxProcesses() : null,
    private readonly scanMs = 2_000,
    private readonly disk: DiskProbe = { usage: () => homeDisk(cfg.homeRoot), pollMs: 15_000 },
  ) {
    this.detached = processes ? new Detached(processes) : null;
    adapter.listen({
      backgroundTurn: (run) => this.journaling(() => this.beginBackgroundTurn(run)),
      taskEvent: (ev) => this.journaling(() => this.journal.append(ev.type, this.clockTask(ev), { session: this.session?.sessionId ?? null })),
    });
  }

  get phase(): Phase {
    if (this.diskFull) return 'disk-full';
    if (this.base !== 'ready') return this.base;
    return this.active || this.background || this.delivering || this.restarting ? 'busy' : 'ready';
  }

  /** No turn runs and none is about to: a delivery whose turn ended may still become one. */
  private get idle(): boolean {
    return !this.active && !this.background && !this.delivering;
  }

  /** The turn the harness is running: one it started by itself runs first, ahead of a requested one queued behind it. */
  private get running(): ActiveTurn | null {
    return this.background ?? this.active;
  }

  private get sessionPath(): string {
    return join(this.cfg.stateDir, 'session.json');
  }

  private closed(): HttpError {
    return this.diskFull ? new HttpError(507, 'home disk full: computerd cannot write its journal') : new HttpError(503, `computer is ${this.base}`);
  }

  /** Wake: load the session record, precheck it where the harness allows, then open admission. */
  async start(): Promise<void> {
    const cutOff = this.journal.unfinishedTasks();
    this.lifecycle('starting');
    for (const t of cutOff) this.journal.append('task.finished', { ...t.data, status: 'killed', lost: true }, { session: t.session });
    // Never redispatch: a turn accepted before a crash ends interrupted, and "continue" is the human's call.
    this.journal.missPendingInbox('computerd restarted before the harness took the messages in');
    for (const t of this.journal.unfinishedTurns()) {
      this.journal.append('turn.finished', { status: 'interrupted', usage: null, error: 'computerd restarted' }, { turn: t.turnId, session: t.session });
    }
    this.owedContinuation = this.journal.owedContinuation();
    // A continuation accepted before the crash, and never dispatched (its owed flag clears with the dispatch), was
    // just ended interrupted above. It failed before dispatch: abandon it instead of owing it forever.
    const owed = this.owedContinuation;
    const accepted = owed ? this.journal.findRequest(owed.id) : undefined;
    if (owed && accepted) {
      this.owedContinuation = null;
      this.journal.append('continuation.abandoned', { continuation: owed.id, reason: 'computerd restarted before the harness received the continuation' }, { turn: accepted.turnId });
    }
    const loaded = loadSessionRecord(this.sessionPath);
    this.session = loaded.record;
    this.sessionDamaged = loaded.damaged;
    // A session belongs to the harness that made it: after a harness switch there is no session to resume, so it
    // ends here, visibly, and the next Turn starts this harness's first one. Its files stay on the home drive.
    if (this.session && this.session.harness !== this.cfg.harness.kind) {
      const reason = `harness changed from ${this.session.harness} to ${this.cfg.harness.kind}`;
      this.journal.append('session.changed', { from: this.session.sessionId, to: null, reason });
      rmSync(this.sessionPath, { force: true });
      this.session = null;
    }
    if (this.sessionDamaged) {
      this.resumePending = true;
      this.journal.append('resume.failed', { sessionId: null, reason: this.sessionDamaged, at: 'wake' });
    }
    const generation = credentialGeneration(this.cfg); // read before wiring: never acknowledge more than was applied
    const wired = this.wire(null);
    if (this.session) {
      this.resumePending = true;
      const reason = await this.precheck(this.session);
      if (reason) this.journal.append('resume.failed', { sessionId: this.session.sessionId, reason, at: 'wake' }, { session: this.session.sessionId });
    }
    if (wired) this.ackedGeneration = generation; // no harness process holds older credentials yet
    this.diskLevel = this.journal.lastDiskLevel();
    this.lifecycle('ready');
    this.base = 'ready';
    this.diskFull = false;
    if (this.credentialTimer) return; // started again after a full disk: the timers already run
    this.credentialTimer = setInterval(() => void this.applyCredentials(), this.credentialPollMs);
    this.credentialTimer.unref();
    this.watchCredentialFiles();
    if (this.detached) {
      this.scanTimer = setInterval(() => this.scanDetached(), this.scanMs);
      this.scanTimer.unref();
    }
    this.diskTimer = setInterval(() => this.checkDisk(), this.disk.pollMs);
    this.diskTimer.unref();
  }

  /**
   * The journal could not be written: no space left. computerd stays up and says so, stops the harness (it can't
   * record what the harness does), and refuses turns until checkDisk finds a journal write succeeds again.
   */
  enterDiskFull(): void {
    if (this.diskFull || this.base === 'stopping') return;
    this.diskFull = true;
    if (this.base === 'ready') {
      this.base = 'starting';
      this.stopAll();
    }
    this.journal.statusChanged();
  }

  /** A turn's journaling failed: a full disk is a state computerd waits out, anything else stays fatal. */
  private readonly diskFullOr = (err: unknown): void => {
    if (!isDiskFull(err)) throw err;
    this.enterDiskFull();
  };

  /** Runs a write the harness's own callbacks make, so a full disk never throws into the adapter. */
  private journaling(write: () => void): void {
    try {
      write();
    } catch (err) {
      this.diskFullOr(err);
    }
  }

  /** Journals disk.usage when use crosses HIGH upwards, or back under NORMAL; recovers from a full disk. */
  checkDisk(): void {
    if (this.diskFull) return void this.recoverDisk();
    const u = this.disk.usage();
    if (!u || this.base !== 'ready') return;
    const level = nextLevel(u, this.diskLevel);
    if (level === this.diskLevel) return;
    this.journal.append('disk.usage', { level, usedBytes: u.usedBytes, totalBytes: u.totalBytes }, { session: this.session?.sessionId ?? null });
    this.diskLevel = level;
  }

  /** Runs the wake recovery again: turns cut off by the full disk end interrupted, as after a crash. */
  private async recoverDisk(): Promise<void> {
    if (this.recovering || this.base === 'stopping') return;
    this.recovering = true;
    try {
      for (const t of [this.active, this.background]) t?.resolveDone();
      this.active = this.background = null;
      this.delivering = null;
      await this.start();
    } catch {
      // still full: the next check tries again
    } finally {
      this.recovering = false;
    }
  }

  status(): Record<string, unknown> {
    return {
      phase: this.phase,
      session: this.session?.sessionId ?? null,
      activeTurn: this.running?.turnId ?? null,
      steerTurn: this.steerTarget()?.turnId ?? null,
      background: { tasks: this.backgroundCount(), items: this.backgroundList() },
      harness: { kind: this.cfg.harness.kind, version: this.cfg.harness.version, model: this.cfg.harness.model },
      credentialGeneration: this.ackedGeneration,
      resumePending: this.resumePending,
      continuation: this.owedContinuation?.id ?? null,
      disk: this.disk.usage(),
    };
  }

  /** POST /v1/turns. Resolves once the turn is journaled. Idempotent by requestId. */
  submitTurn(req: TurnRequest): Promise<TurnReply> {
    if (req.continuation) req = { ...req, prompt: CONTINUE_PROMPT, session: 'current' };
    // lookupOnly is a mode of the call, not part of the request it replays.
    const lookupOnly = req.lookupOnly === true;
    const { lookupOnly: _lo, ...body } = req;
    const hash = createHash('sha256')
      .update(JSON.stringify(body.inbox || body.continuation ? [body.session, body.prompt, body.cwd ?? null, body.inbox ?? null, body.continuation ?? false] : [body.session, body.prompt, body.cwd ?? null]))
      .digest('hex');
    // In-flight first: its reply carries the session id a new session gets only after dispatch.
    const prior = this.inflight.get(req.requestId) ?? this.journal.findRequest(req.requestId);
    if (prior) {
      const priorHash = 'bodyHash' in prior ? prior.bodyHash : prior.hash;
      if (priorHash !== hash) return Promise.reject(new HttpError(409, 'requestId was already used with a different body'));
      if ('reply' in prior) return prior.reply;
      return Promise.resolve({ turnId: prior.turnId, sessionId: this.journal.turnInfo(prior.turnId)?.session ?? null });
    }
    if (this.journal.isRefused(req.requestId)) return Promise.reject(new HttpError(404, 'unknown_request: this requestId was refused by a lookup-only replay'));
    if (lookupOnly) {
      this.journal.refuse(req.requestId);
      return Promise.reject(new HttpError(404, 'unknown_request: no turn was accepted for this requestId'));
    }
    if (this.base !== 'ready') return Promise.reject(this.closed());
    if (req.continuation && this.owedContinuation?.id !== req.requestId) {
      return Promise.reject(new HttpError(409, `no continuation ${req.requestId} is owed`));
    }
    if (!this.idle || this.restarting) return Promise.reject(new HttpError(409, 'computer is busy'));
    const reply = this.beginTurn(body, hash).finally(() => this.inflight.delete(req.requestId));
    this.inflight.set(req.requestId, { hash, reply });
    return reply;
  }

  /** `background`: a turn computerd starts by itself to report detached work that ended; it has no request. */
  private async beginTurn(req: TurnRequest, hash: string, background = false): Promise<TurnReply> {
    const turnId = `t_${randomBytes(8).toString('hex')}`;
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => (resolveDone = r));
    const active: ActiveTurn = { turnId, started: false, dispatched: false, takesMessages: !!req.inbox || background, stopRequested: false, done, resolveDone };
    this.active = active;

    const previous = this.session;
    const wanted = req.session === 'new' ? null : req.session === 'current' ? (previous?.sessionId ?? null) : req.session;
    const cwd = req.cwd ?? previous?.cwd ?? this.cfg.agentHome;
    const started: Record<string, unknown> = {
      harness: { kind: this.cfg.harness.kind, version: this.cfg.harness.version },
      model: this.cfg.harness.model,
      resumed: wanted !== null,
      prompt: req.prompt,
      cwd,
      ...(background ? { reason: 'background' } : { requestId: req.requestId }),
    };
    if (req.inbox) started.inbox = req.inbox;
    if (req.continuation) started.continuation = req.requestId;

    // Durable acceptance first: once this commits, a retry of the same requestId can never dispatch again.
    this.journal.acceptTurn(req.requestId, turnId, hash, started, wanted);
    let run;
    try {
      await this.testHooks('accept');
      if (req.session === 'current' && this.sessionDamaged) throw new ResumeError(this.sessionDamaged);
      const skills = await this.syncSkills();
      const generation = credentialGeneration(this.cfg);
      // Rotated credentials and changed skills must not wait in a long-lived harness, but restarting it would end
      // background work: with some running, both wait for the idle boundary.
      // A background turn may have started during the awaits above; a restart would kill it.
      const quiet = this.backgroundCount() === 0 && !this.background;
      const rotated = this.wire(turnId) && generation !== this.ackedGeneration;
      // A harness may already be running (Codex starts at wake): new folders on disk reach it only through a restart.
      const relearn = skills !== null && (skills.wrote || (this.skillsLoaded !== null && skills.digest !== this.skillsLoaded));
      if ((rotated || relearn) && quiet) {
        await this.adapter.restart();
        if (rotated) this.ackedGeneration = generation;
      }
      if (skills !== null && quiet) this.skillsLoaded = skills.digest;
      // A stop may have landed during the awaits above: then nothing reaches the harness.
      if (active.stopRequested) throw new Error('stopped before dispatch');
      if (wanted !== (previous?.sessionId ?? null)) this.endDetached(); // leaving a session ends its background work
      run = await this.adapter.startTurn({
        prompt: req.prompt,
        sessionId: wanted,
        cwd,
        model: this.cfg.harness.model,
        mcpServers: this.mcpServers,
      });
    } catch (err) {
      const message = (err as Error).message;
      const scope = { turn: turnId, session: wanted };
      if (active.stopRequested) {
        this.journal.append('turn.finished', { status: 'interrupted', usage: null, error: 'stopped before the harness started' }, scope);
        this.endTurn(active);
        return { turnId, sessionId: wanted };
      }
      if (err instanceof ResumeError) {
        this.resumePending = true;
        this.journal.append('resume.failed', { sessionId: wanted, reason: message, at: 'prompt' }, scope);
      } else {
        this.journal.append('diagnostic', { message: `harness failed to start the turn: ${message}` }, scope);
      }
      this.abandonContinuation(req, message, scope);
      this.journal.append('turn.finished', { status: 'failed', usage: null, error: message }, scope);
      this.endTurn(active);
      return { turnId, sessionId: wanted };
    }

    const sessionId = run.sessionId;
    if (sessionId !== previous?.sessionId) {
      this.journal.append('session.changed', { from: previous?.sessionId ?? null, to: sessionId }, { turn: turnId, session: sessionId });
    }
    this.saveSession({ sessionId, harness: this.cfg.harness.kind, cwd });
    this.sessionDamaged = null;
    if (wanted === null) this.resumePending = false;
    active.started = true;
    if (active.stopRequested) void this.stopSession();
    this.pump(active, sessionId, wanted !== null, run.events, req).catch(this.diskFullOr);
    return { turnId, sessionId };
  }

  /** A turn the harness started by itself: journaled like any other, with reason `background` and no request. */
  private beginBackgroundTurn(run: RunningTurn): void {
    const turnId = `t_${randomBytes(8).toString('hex')}`;
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => (resolveDone = r));
    const active: ActiveTurn = { turnId, started: true, dispatched: true, takesMessages: true, stopRequested: false, done, resolveDone };
    this.background = active;
    const started = {
      harness: { kind: this.cfg.harness.kind, version: this.cfg.harness.version },
      model: this.cfg.harness.model,
      resumed: true,
      prompt: run.prompt ?? '',
      cwd: this.session?.cwd ?? this.cfg.agentHome,
      reason: 'background',
    };
    this.journal.acceptTurn(turnId, turnId, '', started, run.sessionId);
    this.pump(active, run.sessionId, false, run.events, { requestId: turnId, session: 'current', prompt: '' }).catch(this.diskFullOr);
  }

  /**
   * End-to-end test hooks: files in the root-only state dir, so only an operator with
   * `docker exec -u 0` can arm them, and each fires once. At 'accept': `exit-after-accept` kills computerd. At
   * 'dispatch': `exit-after-dispatch` kills computerd right after turn.dispatched is on disk.
   */
  private async testHooks(at: 'accept' | 'dispatch'): Promise<void> {
    const dir = join(this.cfg.stateDir, 'test-hooks');
    const take = (name: string): string | null => {
      const p = join(dir, name);
      if (!existsSync(p)) return null;
      const v = readFileSync(p, 'utf8').trim();
      rmSync(p, { force: true });
      return v;
    };
    if (at === 'accept') {
      if (take('exit-after-accept') !== null) process.exit(70);
    } else if (take('exit-after-dispatch') !== null) process.exit(71);
  }

  /**
   * Cancels the owed continuation (`a12s inbox resume --new`: a new session has nothing to continue). Returns its
   * id, or null when none is owed.
   */
  cancelContinuation(reason: string): string | null {
    const owed = this.owedContinuation;
    if (!owed || this.active) return null;
    this.owedContinuation = null;
    this.journal.append('continuation.abandoned', { continuation: owed.id, reason, cancelled: true }, {});
    return owed.id;
  }

  /** A continuation that failed before dispatch is dropped, never retried. */
  private abandonContinuation(req: TurnRequest, reason: string, scope: { turn: string | null; session: string | null }): void {
    if (!req.continuation || this.owedContinuation?.id !== req.requestId) return;
    this.owedContinuation = null;
    this.journal.append('continuation.abandoned', { continuation: req.requestId, reason }, scope);
  }

  private async pump(active: ActiveTurn, sessionId: string, resumed: boolean, events: AsyncIterable<AdapterEvent>, req: TurnRequest): Promise<void> {
    let session = sessionId;
    let status: TurnStatus | null = null;
    let dispatched = false;
    try {
      for await (const ev of events) {
        if (status) break;
        if (ev.type === 'turn.dispatched') {
          if (dispatched) continue;
          dispatched = active.dispatched = true;
          // The owed flag clears in the same append as the continuation's receipt.
          const cont = req.continuation && this.owedContinuation?.id === req.requestId ? req.requestId : null;
          if (cont) this.owedContinuation = null;
          this.journal.append('turn.dispatched', cont ? { continuation: cont } : {}, { turn: active.turnId, session });
          await this.testHooks('dispatch');
          continue;
        }
        if (ev.type === 'session.changed') {
          session = ev.data.to;
          this.saveSession({ sessionId: session, harness: this.cfg.harness.kind, cwd: this.session?.cwd ?? this.cfg.agentHome });
        }
        if (ev.type === 'resume.failed') this.resumePending = true; // the session record stays as it was
        if (ev.type === 'turn.finished') {
          status = ev.data.status;
          const tokens = tokensOf(ev.data.usage);
          if (tokens) {
            this.journal.append(ev.type, { ...ev.data, tokens }, { turn: active.turnId, session });
            continue;
          }
        }
        const data = ev.type === 'task.started' || ev.type === 'task.finished' ? this.clockTask(ev) : ev.data;
        this.journal.append(ev.type, data, { turn: active.turnId, session });
      }
    } catch (err) {
      this.journal.append('diagnostic', { message: `adapter stream failed: ${(err as Error).message}` }, { turn: active.turnId, session });
    }
    if (!dispatched) this.abandonContinuation(req, 'the harness never received the continuation', { turn: active.turnId, session });
    if (!status) {
      status = 'failed';
      this.journal.append('turn.finished', { status, usage: null, error: 'adapter ended without turn.finished' }, { turn: active.turnId, session });
    }
    if (resumed && status === 'completed') this.resumePending = false;
    this.endTurn(active);
    this.lastEnded = { turnId: active.turnId, status };
    this.atIdle();
  }

  /** The work that waits for no turn to run: a forced stop, a requested restart, reports, rotated credentials. */
  private atIdle(): void {
    if (!this.idle) return;
    if (this.forceStop) void this.forceStopSession();
    else if (this.restartRequested) void this.restartHarness(this.lastEnded?.turnId ?? null, this.lastEnded?.status ?? 'interrupted');
    else {
      this.reportDetached();
      void this.applyCredentials();
    }
  }

  /** The turn Messages can join now: none while one is being handed over, or while a requested turn waits. */
  private steerTarget(): ActiveTurn | null {
    if (!this.adapter.steers || this.base !== 'ready' || this.restarting || this.delivering) return null;
    if (this.active && this.background) return null;
    const t = this.running;
    return t && t.started && t.dispatched && t.takesMessages && !t.stopRequested ? t : null;
  }

  /**
   * POST /v1/turns/{turn}/inbox. Answers once the request is journaled, before the harness takes the Messages in;
   * a replay with the same requestId reads the outcome and never hands them over twice.
   */
  deliverToTurn(turnId: string, req: TurnInboxRequest): TurnInboxReply {
    const hash = createHash('sha256').update(JSON.stringify([turnId, req.prompt, req.inbox])).digest('hex');
    const prior = this.journal.findInbox(req.requestId);
    if (prior) {
      if (prior.bodyHash !== hash) throw new HttpError(409, 'requestId was already used with a different body');
      return inboxReply(prior);
    }
    if (this.journal.isRefused(req.requestId)) throw new HttpError(404, 'unknown_request: this requestId was refused by a lookup-only replay');
    if (this.journal.findRequest(req.requestId) || this.inflight.has(req.requestId)) throw new HttpError(409, 'requestId was already used with a different body');
    if (req.lookupOnly) {
      this.journal.refuse(req.requestId);
      throw new HttpError(404, 'unknown_request: no delivery was accepted for this requestId');
    }
    if (this.base !== 'ready') throw this.closed();
    const target = this.steerTarget();
    if (!target || target.turnId !== turnId) throw new HttpError(409, `turn ${turnId} cannot take messages now`);
    // Durable acceptance first: a replay after a crash reads this record and never hands the Messages over again.
    this.journal.acceptInbox(req.requestId, turnId, hash);
    const delivering: Delivery = { requestId: req.requestId, target, req };
    this.delivering = delivering;
    this.adapter
      .steer(req.prompt)
      .then(
        (r) => this.delivered(delivering, r),
        (err: Error) => this.missed(delivering, err.message),
      )
      .catch((err: Error) => this.journal.append('diagnostic', { message: `delivering ${req.requestId} into turn ${turnId} failed: ${err.message}` }, { turn: turnId }));
    return { requestId: req.requestId, turnId, outcome: 'pending' };
  }

  private async delivered(d: Delivery, r: 'joined' | RunningTurn): Promise<void> {
    const session = this.session?.sessionId ?? null;
    if (r === 'joined') {
      // The target, or a turn the harness started by itself after it ended, which then runs ahead of it.
      const turn = this.background && this.background !== d.target ? this.background : d.target;
      this.journal.joinInbox(d.requestId, turn.turnId, { requestId: d.requestId, inbox: d.req.inbox }, session);
      this.delivering = null;
      return this.atIdle();
    }
    // The turn ended first. Begin the new one only once the old one is journaled as finished.
    await d.target.done;
    if (d.target.stopRequested || this.base !== 'ready') {
      void collectQuietly(r.events);
      return this.missed(d, 'the turn was stopped before the harness took the messages in');
    }
    const turnId = `t_${randomBytes(8).toString('hex')}`;
    let resolveDone!: () => void;
    const done = new Promise<void>((res) => (resolveDone = res));
    const active: ActiveTurn = { turnId, started: true, dispatched: false, takesMessages: true, stopRequested: false, done, resolveDone };
    this.active = active;
    this.delivering = null;
    const started = {
      harness: { kind: this.cfg.harness.kind, version: this.cfg.harness.version },
      model: this.cfg.harness.model,
      resumed: true,
      prompt: d.req.prompt,
      cwd: this.session?.cwd ?? this.cfg.agentHome,
      requestId: d.requestId,
      inbox: d.req.inbox,
    };
    this.journal.startInboxTurn(d.requestId, turnId, started, r.sessionId);
    this.pump(active, r.sessionId, false, r.events, { requestId: d.requestId, session: 'current', prompt: d.req.prompt }).catch(this.diskFullOr);
  }

  private missed(d: Delivery, reason: string): void {
    this.journal.missInbox(d.requestId, reason);
    // A turn still running after a miss would be offered the same Messages again and again, until it ends.
    d.target.takesMessages = false;
    if (this.delivering === d) this.delivering = null;
    this.atIdle();
  }

  private endTurn(active: ActiveTurn): void {
    this.wire(active.turnId);
    if (this.active === active) this.active = null;
    if (this.background === active) this.background = null;
    active.resolveDone();
  }

  /**
   * Starts a background task's clock, or stops it and returns the task.finished data to journal: with `timeLimit`
   * (seconds) when computerd stopped the task at its limit.
   */
  private clockTask(ev: TaskEvent | ToolEvent): Record<string, unknown> {
    if (ev.type === 'task.started') {
      if (this.endedEarly.delete(ev.data.id)) return ev.data;
      const now = Date.now();
      const clock: TaskClock = { kind: ev.data.kind, description: ev.data.description, startedAt: now, deadline: now + this.limits.defaultMs, timer: null, expired: false, ...(ev.data.toolUseId ? { toolUseId: ev.data.toolUseId } : {}) };
      const previous = this.clocks.get(ev.data.id)?.timer;
      if (previous) clearTimeout(previous);
      this.clocks.set(ev.data.id, clock);
      this.arm(ev.data.id, clock);
      return ev.data;
    }
    if (ev.type !== 'task.finished') return ev.data;
    const clock = this.clocks.get(ev.data.id);
    if (!clock) {
      this.endedEarly.add(ev.data.id);
      return ev.data;
    }
    this.clocks.delete(ev.data.id);
    if (clock.timer) clearTimeout(clock.timer);
    if (!clock.expired) return this.base === 'stopping' && ev.data.status === 'killed' ? { ...ev.data, lost: true } : ev.data;
    if (![...this.clocks.values()].some((c) => c.expired)) this.forceStop = false;
    return { ...ev.data, status: 'stopped', timeLimit: Math.max(1, Math.round((clock.deadline - clock.startedAt) / 1000)) };
  }

  private arm(id: string, clock: TaskClock): void {
    if (clock.timer) clearTimeout(clock.timer);
    clock.timer = setTimeout(() => this.expire(id, clock), Math.max(0, clock.deadline - Date.now()));
    clock.timer.unref();
  }

  /**
   * A task reached its limit: the harness stops it alone. A harness that cannot, or a task still running after the
   * grace period, ends the whole session (as `a12s stop` does) once no turn runs, so it can never keep the computer up.
   */
  private expire(id: string, clock: TaskClock): void {
    if (this.clocks.get(id) !== clock) return;
    clock.expired = true;
    clock.timer = null;
    const force = () => {
      if (this.clocks.get(id) !== clock) return;
      this.forceStop = true;
      if (this.idle) void this.forceStopSession();
    };
    this.stopTask(id).then(
      (running) => {
        if (!running) {
          if (this.clocks.get(id) === clock) this.clocks.delete(id);
          return;
        }
        const t = setTimeout(force, this.limits.graceMs);
        t.unref();
      },
      (err: Error) => {
        this.journal.append('diagnostic', { message: `stopping background task ${id} at its time limit failed: ${err.message}` }, { session: this.session?.sessionId ?? null });
        force();
      },
    );
  }

  private async forceStopSession(): Promise<void> {
    if (!this.forceStop || !this.idle || this.restarting) return;
    this.forceStop = false;
    this.restarting = true;
    try {
      await this.restartSession();
    } catch (err) {
      this.journal.append('diagnostic', { message: `ending the session after a task outlived its time limit failed: ${(err as Error).message}` });
    } finally {
      this.restarting = false;
    }
  }

  private backgroundCount(): number {
    return this.adapter.backgroundTasks() + (this.detached?.size ?? 0);
  }

  private stopTask(id: string): Promise<boolean> {
    if (this.detached?.has(id)) return Promise.resolve(this.detached.stop(id, KILL_AFTER_MS));
    return this.adapter.stopTask(id);
  }

  /** Stops the turn and ends the session, with the harness's background work and the detached processes. */
  private async stopSession(): Promise<void> {
    this.endDetached();
    await this.adapter.stop();
    this.detached?.sweep(KILL_AFTER_MS);
  }

  private async restartSession(): Promise<void> {
    this.endDetached();
    await this.adapter.restart();
    this.detached?.sweep(KILL_AFTER_MS);
  }

  /** Detached processes appear and end on their own; computerd finds them by rescanning the process table. */
  private scanDetached(): void {
    if (!this.detached || this.base !== 'ready') return;
    const turn = this.running?.turnId ?? null;
    const scope = { turn, session: this.session?.sessionId ?? null };
    const { started, ended } = this.detached.scan(turn);
    for (const t of started) {
      this.journal.append('task.started', this.clockTask({ type: 'task.started', data: { id: t.id, kind: 'process', description: t.command } }), scope);
    }
    for (const t of ended) {
      const tail = t.output ? tailOf(t.output) : null;
      const finished = { id: t.id, kind: 'process', description: t.command, status: 'completed' as const, ...(tail ? { result: tail } : {}) };
      const data = this.clockTask({ type: 'task.finished', data: finished });
      this.journal.append('task.finished', data, scope);
      // Stopped at its limit: the inbox says so instead. Ended inside the turn that started it: that turn saw it.
      if (data.timeLimit === undefined && (t.turn === null || t.turn !== turn)) this.detachedEnded.push({ task: t, tail });
    }
    this.reportDetached();
  }

  /** At an idle boundary, a turn of the agent's own tells it which detached processes exited and what they wrote. */
  private reportDetached(): void {
    if (!this.detachedEnded.length || this.base !== 'ready' || !this.idle || this.restarting || this.forceStop || this.restartRequested || !this.session) return;
    const ended = this.detachedEnded;
    this.detachedEnded = [];
    void this.beginTurn({ requestId: `bg_${randomBytes(8).toString('hex')}`, session: 'current', prompt: detachedPrompt(ended) }, '', true);
  }

  /** The session ends: its detached processes are killed with it and journaled `killed`, never reported. */
  private endDetached(): void {
    if (!this.detached) return;
    const scope = { turn: this.running?.turnId ?? null, session: this.session?.sessionId ?? null };
    for (const t of this.detached.killAll(KILL_AFTER_MS)) {
      this.journal.append('task.finished', this.clockTask({ type: 'task.finished', data: { id: t.id, kind: 'process', description: t.command, status: 'killed' } }), scope);
    }
    this.detachedEnded = [];
  }

  backgroundList(): BackgroundTask[] {
    return [...this.clocks].map(([id, c]) => ({ id, kind: c.kind, description: c.description, startedAt: new Date(c.startedAt).toISOString(), deadline: new Date(c.deadline).toISOString(), ...(c.toolUseId ? { toolUseId: c.toolUseId } : {}) }));
  }

  /** The background_tasks tool: lists the tasks, and with `id` and `hours` gives that task `hours` from now. */
  backgroundTasksTool(id?: string, hours?: number): { tasks: BackgroundTask[]; message?: string } {
    if (id === undefined) return { tasks: this.backgroundList() };
    const clock = this.clocks.get(id);
    if (!clock || clock.expired) throw new HttpError(404, `no running background task ${id}; call background_tasks without arguments to list them`);
    const maxHours = this.limits.maxMs / 3600_000;
    if (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0 || hours > maxHours) {
      throw new HttpError(400, `hours must be more than 0 and at most ${maxHours}`);
    }
    clock.deadline = Date.now() + hours * 3600_000;
    this.arm(id, clock);
    return { tasks: this.backgroundList(), message: `${id} may now run until ${new Date(clock.deadline).toISOString()}` };
  }

  /** POST /v1/turns/{id}/stop: the turn ends interrupted and the session's background work ends too. Idempotent. */
  stopTurn(turnId: string): { turnId: string; status: string } {
    const a = [this.active, this.background].find((t) => t?.turnId === turnId);
    if (a) {
      if (!a.stopRequested) {
        a.stopRequested = true;
        void this.stopSession(); // also cancels a turn the adapter is still starting
      }
      return { turnId, status: 'stopping' };
    }
    const info = this.journal.turnInfo(turnId);
    if (!info) throw new HttpError(404, 'unknown turn');
    return { turnId, status: info.finished ?? 'stopping' };
  }

  /** POST /v1/stop: stops whatever runs, turns and background work. Returns what it stopped. */
  stopAll(): { turns: string[]; background: number } {
    const turns: string[] = [];
    for (const t of [this.active, this.background]) {
      if (!t) continue;
      t.stopRequested = true;
      turns.push(t.turnId);
    }
    const background = this.backgroundCount();
    void this.stopSession();
    return { turns, background };
  }

  diagnostic(message: string, data: unknown): number {
    const scope = { turn: this.running?.turnId ?? null, session: this.session?.sessionId ?? null };
    return this.journal.append('diagnostic', { message, data, source: 'controller' }, scope).seq;
  }

  /** The Controller's egress proxy refused a connection: one structured event, in the Turn it happened in. */
  egressDenied(host: string, port: number, reason: string): number {
    const scope = { turn: this.running?.turnId ?? null, session: this.session?.sessionId ?? null };
    return this.journal.append('egress.denied', { host, port, reason }, scope).seq;
  }

  /** restart_harness: after the current turn ends, restart, resume the session, and continue. */
  requestRestart(): string {
    if (!this.idle) {
      this.restartRequested = true;
      return 'The harness will restart when this turn ends, resume this session, and continue with a new turn.';
    }
    void this.restartHarness(null, 'interrupted');
    return 'No turn is running; restarting the harness now.';
  }

  private async restartHarness(afterTurn: string | null, status: TurnStatus): Promise<void> {
    this.restartRequested = false;
    this.restarting = true;
    let resumed = false;
    const session = this.session;
    try {
      const generation = credentialGeneration(this.cfg);
      const wired = this.wire(null);
      await this.restartSession();
      if (wired) this.ackedGeneration = generation;
      this.skillsLoaded = null; // the new harness read whatever skills the folder holds now
      if (session) {
        const reason = await this.precheck(session);
        if (reason) {
          this.resumePending = true;
          this.journal.append('resume.failed', { sessionId: session.sessionId, reason, at: 'restart' }, { session: session.sessionId });
        } else resumed = true;
      }
      // A human stop (interrupted) or a failure does not get an automatic continuation. One that is owed is
      // journaled with its id and run by the Controller at the next idle boundary; computerd starts nothing.
      const continuation = resumed && status === 'completed' && afterTurn ? `c_${ulid()}` : null;
      if (continuation) this.owedContinuation = { id: continuation, parentTurn: afterTurn };
      this.journal.append(
        'harness.restarted',
        { afterTurn, sessionId: session?.sessionId ?? null, resumed, continuation, parentTurn: continuation ? afterTurn : null },
        { session: session?.sessionId ?? null },
      );
    } catch (err) {
      this.journal.append('diagnostic', { message: `harness restart failed: ${(err as Error).message}` });
    } finally {
      this.restarting = false;
    }
  }

  /** At an idle boundary, applies a new credential generation: rewire, restart the harness, then acknowledge. */
  private async applyCredentials(): Promise<void> {
    const generation = credentialGeneration(this.cfg);
    if (generation === this.ackedGeneration || generation === this.failedGeneration) return;
    if (this.base !== 'ready' || !this.idle || this.restarting || this.backgroundCount() > 0) return;
    this.restarting = true;
    try {
      if (!this.wire(null)) {
        this.failedGeneration = generation; // retried at the next turn or the next injection, not every poll
        return;
      }
      this.failedGeneration = null;
      await this.adapter.restart();
      this.ackedGeneration = generation;
      this.journal.append('lifecycle', { phase: 'credentials-applied', credentialGeneration: generation }, { session: this.session?.sessionId ?? null });
    } catch (err) {
      this.journal.append('diagnostic', { message: `applying credential generation ${generation} failed: ${(err as Error).message}` });
    } finally {
      this.restarting = false;
    }
  }

  /** Closes admission, interrupts the active turn and waits (bounded) for it to finish. */
  async shutdown(flushMs = 20_000): Promise<void> {
    if (this.base === 'stopping') return;
    this.base = 'stopping';
    if (this.credentialTimer) clearInterval(this.credentialTimer);
    if (this.scanTimer) clearInterval(this.scanTimer);
    if (this.diskTimer) clearInterval(this.diskTimer);
    for (const w of this.watchers) w.close();
    if (this.reclaimTimer) clearTimeout(this.reclaimTimer);
    this.lifecycle('stopping');
    const running = [this.active, this.background].filter((t): t is ActiveTurn => t !== null);
    if (running.length) {
      this.stopAll();
      const timeout = new Promise((r) => setTimeout(r, flushMs).unref());
      await Promise.race([Promise.all(running.map((t) => t.done)), timeout]);
    }
    await this.adapter.close();
    this.endDetached();
    this.wire(null);
  }

  /** (Re)wires credentials, moving any file a harness rewrote on the home drive back onto tmpfs. */
  /**
   * A harness refreshing its token replaces the symlink with a regular file on the home drive; reclaim it right away
   * (debounced) instead of waiting for the turn to end. The watch only yields file names; the work runs as the agent.
   */
  private watchCredentialFiles(): void {
    for (const [dir, name] of credentialFiles(this.cfg)) {
      try {
        const w = watch(dir, (_event, file) => {
          if (file !== name || this.reclaimTimer) return;
          this.reclaimTimer = setTimeout(() => {
            this.reclaimTimer = null;
            this.wire(this.running?.turnId ?? null);
          }, RECLAIM_DEBOUNCE_MS);
        });
        w.on('error', () => w.close());
        w.unref();
        this.watchers.push(w);
      } catch {
        // dir missing: the after-turn reclaim still covers it
      }
    }
  }

  // wireCredentials is synchronous end to end (sync fs, spawnSync), so the watcher, after-turn, prompt-time and
  // .generation paths cannot interleave inside computerd; the commit itself guards against the external injector.
  /** Returns true only if every declared credential is wired; failures are journaled (names, never values). */
  private async syncSkills(): Promise<{ digest: string; wrote: boolean } | null> {
    if (!this.skills) return null;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>((r) => (timer = setTimeout(() => r(null), SKILLS_SYNC_TIMEOUT_MS)));
    try {
      return await Promise.race([this.skills.sync().catch(() => null), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private wire(turn: string | null): boolean {
    const scope = { turn, session: this.session?.sessionId ?? null };
    let w: Wiring;
    try {
      w = wireCredentials(this.cfg);
    } catch (err) {
      this.journal.append('diagnostic', { message: `credential wiring failed: ${(err as Error).message}` }, scope);
      return false;
    }
    if (w.reclaimed.length) this.journal.append('diagnostic', { message: 'refreshed credential moved back onto tmpfs', names: w.reclaimed }, scope);
    for (const n of w.notes) this.journal.append('diagnostic', { message: `credential wiring: ${n}` }, scope);
    if (w.failures.length) this.journal.append('diagnostic', { message: 'credential wiring failed', failures: w.failures }, scope);
    return w.failures.length === 0;
  }

  private async precheck(session: SessionRecord): Promise<string | null> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<string>((r) => (timer = setTimeout(() => r('precheck timed out'), PRECHECK_TIMEOUT_MS)));
    try {
      return await Promise.race([this.adapter.precheck(session.sessionId).catch((err: Error) => err.message), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private saveSession(record: SessionRecord): void {
    const same = this.session && JSON.stringify(this.session) === JSON.stringify(record);
    this.session = record;
    if (same) return;
    const tmp = `${this.sessionPath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    if (this.cfg.isRoot) chownSync(tmp, 0, 0);
    renameSync(tmp, this.sessionPath);
  }

  private lifecycle(phase: string): void {
    this.journal.append(
      'lifecycle',
      { phase, generation: this.cfg.generation, harness: this.cfg.harness, imageTier: this.cfg.imageTier, resumePending: this.resumePending },
      { session: this.session?.sessionId ?? null },
    );
  }
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A ULID: 48-bit milliseconds and 80 random bits, Crockford base32. */
export function ulid(now = Date.now()): string {
  let t = '';
  let ms = now;
  for (let i = 0; i < 10; i++) {
    t = CROCKFORD[ms % 32] + t;
    ms = Math.floor(ms / 32);
  }
  const rnd = randomBytes(16);
  let r = '';
  for (let i = 0; i < 16; i++) r += CROCKFORD[(rnd[i] ?? 0) % 32];
  return t + r;
}

function inboxReply(r: InboxRecord): TurnInboxReply {
  return { requestId: r.requestId, turnId: r.turnId, outcome: r.outcome, ...(r.startedTurn ? { startedTurn: r.startedTurn } : {}), ...(r.reason ? { reason: r.reason } : {}) };
}

/** Drains a turn's events nobody journals. */
async function collectQuietly(events: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of events);
}

/** Distinguishes "never had a session" (no file) from a record that exists but cannot be trusted. */
export function loadSessionRecord(path: string): { record: SessionRecord | null; damaged: string | null } {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { record: null, damaged: null };
    return { record: null, damaged: `session record unreadable: ${(err as Error).message}` };
  }
  try {
    const r = JSON.parse(text) as Partial<SessionRecord>;
    const ok =
      typeof r === 'object' && r !== null && typeof r.sessionId === 'string' && r.sessionId !== '' &&
      (r.harness === 'claude-code' || r.harness === 'codex') && typeof r.cwd === 'string' && r.cwd.startsWith('/');
    if (ok) return { record: { sessionId: r.sessionId!, harness: r.harness!, cwd: r.cwd! }, damaged: null };
  } catch {
    // fall through
  }
  return { record: null, damaged: 'session record is damaged (expected {sessionId, harness, cwd})' };
}

/** The harness's own usage as {input, output, cacheRead, cacheWrite}; input excludes cached input in both. */
export function tokensOf(usage: Record<string, unknown> | null): Record<string, number> | null {
  if (!usage) return null;
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  if ('inputTokens' in usage || 'outputTokens' in usage) {
    return { input: n(usage.inputTokens), output: n(usage.outputTokens), cacheRead: n(usage.cacheReadInputTokens), cacheWrite: n(usage.cacheCreationInputTokens) };
  }
  const last = usage.last;
  if (last && typeof last === 'object') {
    const l = last as Record<string, unknown>;
    return { input: Math.max(0, n(l.inputTokens) - n(l.cachedInputTokens)), output: n(l.outputTokens), cacheRead: n(l.cachedInputTokens), cacheWrite: 0 };
  }
  return null;
}
