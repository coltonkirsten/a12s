import { randomUUID } from 'node:crypto';
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { BASE_INSTRUCTIONS } from '../instructions.js';
import { query, type Options, type Query, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  EventQueue,
  ResumeError,
  Tail,
  type Adapter,
  type AdapterEvent,
  type Refusal,
  type RunningTurn,
  type SessionListener,
  type TaskData,
  type TaskEvent,
  type TaskStatus,
  type TaskUsage,
  type ToolEvent,
  type TurnInput,
} from './adapter.js';
import { harnessEnv, spawnAsAgent, type HarnessDeps } from './spawn.js';

const LEVEL_GRACE_MS = 2_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface StopTiming {
  termAfterMs: number;
  killAfterMs: number;
}

/** One CLI turn: started by a prompt computerd pushed (`uuid`), or by the CLI itself when background work ended. */
interface CliTurn {
  uuid: string | null;
  out: EventQueue<AdapterEvent>;
  mapper: ClaudeMapper | null;
  /** A turn the CLI started by itself becomes a Turn once it calls the model. */
  announced: boolean;
}

type Task = Omit<TaskData, 'id'>;

/** One long-lived Claude Code process for one session. */
interface Live {
  query: Query;
  child: ChildProcessWithoutNullStreams | null;
  input: EventQueue<SDKUserMessage>;
  sessionId: string;
  cwd: string;
  /** The configured model, which a session-wide refusal fallback replaces until it is set again. */
  model: string | null;
  /** A refusal fallback swapped the session's model; set back when the turn ends. */
  fellBack: boolean;
  /** Setting the model back failed; reported in the next turn. */
  modelError: string | null;
  resuming: boolean;
  stderr: Tail;
  /** The first init passed the session check; later turns' inits are not re-checked. */
  initSeen: boolean;
  /** The CLI announces queued prompts with command_lifecycle frames; older CLIs do not. */
  lifecycle: boolean;
  /** Pushed, not yet started by the CLI. */
  pending: CliTurn | null;
  /** Prompts pushed into a running turn, by uuid, until the CLI takes them in or runs them as a turn. */
  steers: Map<string, { turn: CliTurn; resolve: (r: 'joined' | RunningTurn) => void; reject: (err: Error) => void }>;
  current: CliTurn | null;
  /** Background tasks journaled as started and not yet as finished. */
  tasks: Map<string, Task>;
  /** Foreground tasks of the running turn, which may still move to the background. */
  foreground: Map<string, Task>;
  /** The CLI's full set of live background tasks (background_tasks_changed), once it sent one. */
  level: Set<string> | null;
  /** The last status task_updated reported, for a task whose notification never comes. */
  lastStatus: Map<string, TaskStatus>;
  levelTimer: NodeJS.Timeout | null;
  /** Tool names by call id, across turns: a sub-agent's call can start in one turn and finish between turns. */
  toolNames: Map<string, string>;
  /** A sub-agent's last assistant text, by the tool call that started it: a background task's result. */
  subagentText: Map<string, string>;
  /** Being ended on purpose: stop, restart, close or a switch to another session. */
  ending: boolean;
  resumeFailed: string | null;
  timers: NodeJS.Timeout[];
  exited: Promise<void>;
}

/**
 * Claude Code through the Agent SDK in streaming-input mode, pinned to the bundle's binary. One process per session,
 * kept across turns so background sub-agents and shells outlive the turn that started them.
 */
export class ClaudeAdapter implements Adapter {
  readonly kind = 'claude-code' as const;
  private live: Live | null = null;
  private starting: { cancelled: boolean } | null = null;
  private listener: SessionListener | null = null;

  constructor(
    private readonly deps: HarnessDeps,
    private readonly executable = join(deps.cfg.bundle, 'bin', 'claude'),
    private readonly timing: StopTiming = { termAfterMs: 10_000, killAfterMs: 5_000 },
  ) {}

  listen(listener: SessionListener): void {
    this.listener = listener;
  }

  backgroundTasks(): number {
    const live = this.live;
    if (!live) return 0;
    // The level signal, not start/end pairing: a missed end event must not keep the computer awake forever.
    return live.level ? live.level.size : live.tasks.size;
  }

  async stopTask(id: string): Promise<boolean> {
    const live = this.live;
    if (!live || !live.tasks.has(id)) return false;
    await live.query.stopTask(id);
    return true;
  }

  readonly steers = true;

  /**
   * Without a priority the CLI reads the prompt as soon as the running turn's tool calls finish, echoing it and
   * announcing it `started` before that turn's result; when the turn ends first, `started` follows the result and
   * the prompt opens a turn of its own.
   */
  steer(prompt: string): Promise<'joined' | RunningTurn> {
    const live = this.live;
    if (!live || live.ending || !live.lifecycle || live.pending || !live.current?.announced) return Promise.reject(new Error('no turn is running'));
    const uuid = randomUUID();
    const turn = live.current;
    return new Promise((resolve, reject) => {
      live.steers.set(uuid, { turn, resolve, reject });
      live.input.push({ type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null, uuid });
    });
  }

  private steered(live: Live, uuid: string): void {
    const steer = live.steers.get(uuid);
    if (!steer) return;
    live.steers.delete(uuid);
    const current = live.current;
    if (current === steer.turn || current?.announced) return steer.resolve('joined');
    if (current) {
      // A turn the CLI started by itself after the steered one ended, not yet a Turn: the prompt makes it one.
      current.announced = true;
      current.out.push({ type: 'turn.dispatched', data: {} });
      return steer.resolve({ sessionId: live.sessionId, events: current.out });
    }
    const turn: CliTurn = { uuid, out: new EventQueue(), mapper: null, announced: true };
    this.open(live, turn);
    steer.resolve({ sessionId: live.sessionId, events: turn.out });
  }

  async startTurn(input: TurnInput): Promise<RunningTurn> {
    const busy = this.live && (this.live.pending || this.live.current?.uuid || this.live.steers.size);
    if (this.starting || busy) throw new Error('a turn is already running');
    const start = { cancelled: false };
    this.starting = start;
    let live = this.live;
    try {
      if (live && (live.ending || live.sessionId !== input.sessionId || live.cwd !== input.cwd)) {
        this.end(live);
        await live.exited;
        live = null;
      }
      if (!live && input.sessionId) {
        const reason = await this.precheck(input.sessionId);
        if (reason) throw new ResumeError(reason);
      }
    } finally {
      this.starting = null;
    }
    if (start.cancelled) throw new Error('stopped before the turn started');
    live ??= this.spawn(input);
    const uuid = randomUUID();
    const turn: CliTurn = { uuid, out: new EventQueue(), mapper: null, announced: true };
    live.pending = turn;
    // `later` keeps the prompt queued until a running turn's result instead of folding it into that turn.
    live.input.push({ type: 'user', message: { role: 'user', content: input.prompt }, parent_tool_use_id: null, uuid, priority: 'later' });
    return { sessionId: live.sessionId, events: turn.out };
  }

  private spawn(input: TurnInput): Live {
    const sessionId = input.sessionId ?? randomUUID();
    let exited!: () => void;
    const live: Live = {
      query: null as unknown as Query,
      child: null,
      input: new EventQueue(),
      sessionId,
      cwd: input.cwd,
      model: input.model,
      fellBack: false,
      modelError: null,
      resuming: input.sessionId !== null,
      stderr: new Tail(),
      initSeen: false,
      lifecycle: false,
      pending: null,
      steers: new Map(),
      current: null,
      tasks: new Map(),
      foreground: new Map(),
      level: null,
      lastStatus: new Map(),
      levelTimer: null,
      toolNames: new Map(),
      subagentText: new Map(),
      ending: false,
      resumeFailed: null,
      timers: [],
      exited: new Promise((resolve) => (exited = resolve)),
    };
    const options: Options = {
      pathToClaudeCodeExecutable: this.executable,
      spawnClaudeCodeProcess: (o) => {
        const child = spawnAsAgent(this.deps.cfg, o.command, o.args, { cwd: o.cwd ?? input.cwd, env: o.env });
        child.stderr.setEncoding('utf8').on('data', (d: string) => live.stderr.add(d));
        o.signal.addEventListener('abort', () => child.kill('SIGTERM'), { once: true });
        live.child = child;
        return child;
      },
      cwd: input.cwd,
      systemPrompt: BASE_INSTRUCTIONS,
      env: { ...harnessEnv(this.deps), CLAUDE_AGENT_SDK_CLIENT_APP: 'a12s-computerd/0.1.0' },
      ...(input.model ? { model: input.model } : {}),
      ...(Object.keys(this.deps.cfg.harnessSettings).length ? { settings: this.deps.cfg.harnessSettings } : {}),
      ...(input.sessionId ? { resume: input.sessionId } : { sessionId }),
      settingSources: ['user', 'project', 'local'],
      mcpServers: Object.fromEntries(
        Object.entries(input.mcpServers).map(([name, s]) => [name, { type: 'stdio' as const, command: s.command, args: s.args, env: s.env ?? {}, ...(s.alwaysLoad ? { alwaysLoad: true } : {}) }]),
      ),
      strictMcpConfig: false, // agent-written MCP configs on the home drive must load after restart_harness
      // The CLI echoes each user message it took in: the evidence of receipt behind turn.dispatched.
      extraArgs: { 'replay-user-messages': null },
      includePartialMessages: true,
      permissionMode: 'bypassPermissions' as const,
      allowDangerouslySkipPermissions: true,
    };
    // An open input stream keeps the process, and the background work it runs, alive between turns.
    live.query = query({ prompt: live.input, options });
    this.live = live;
    void this.pump(live, exited);
    return live;
  }

  private async pump(live: Live, exited: () => void): Promise<void> {
    let error: Error | null = null;
    try {
      for await (const message of live.query) this.onMessage(live, message);
    } catch (err) {
      error = err as Error;
    }
    for (const t of live.timers) clearTimeout(t);
    if (live.levelTimer) clearTimeout(live.levelTimer);
    if (this.live === live) this.live = null;
    for (const [id, task] of live.tasks) this.finished(live, id, task, 'killed', live.ending ? {} : { lost: true });
    live.tasks.clear();
    for (const turn of [live.current, live.pending]) {
      if (!turn?.announced) continue;
      if (live.resumeFailed && turn.uuid) {
        turn.out.push({ type: 'turn.finished', data: { status: 'failed', usage: null, error: live.resumeFailed } });
      } else {
        // The SDK also throws after an interrupt; only an unexpected exit is worth a diagnostic.
        if (!live.ending) {
          const message = error ? `claude: ${error.message}` : 'claude: exited without a result';
          turn.out.push({ type: 'diagnostic', data: { message, stderr: live.stderr.toString() } });
        }
        turn.out.push({ type: 'turn.finished', data: { status: live.ending ? 'interrupted' : 'failed', usage: null, error: 'no result' } });
      }
      turn.out.end();
    }
    live.current = live.pending = null;
    for (const steer of live.steers.values()) steer.reject(new Error('the session ended before the harness took the prompt in'));
    live.steers.clear();
    exited();
  }

  private onMessage(live: Live, m: SDKMessage): void {
    const frame = m as unknown as { type: string; subtype?: string; command_uuid?: string; state?: string };
    if (frame.type === 'command_lifecycle') {
      live.lifecycle = true;
      if (frame.state === 'started' && frame.command_uuid && live.steers.has(frame.command_uuid)) return this.steered(live, frame.command_uuid);
      const cancelled = frame.state === 'cancelled' && frame.command_uuid ? live.steers.get(frame.command_uuid) : undefined;
      if (cancelled) {
        live.steers.delete(frame.command_uuid!);
        cancelled.reject(new Error('the harness cancelled the prompt'));
      }
      if (frame.state === 'started' && live.pending && live.pending.uuid === frame.command_uuid) this.open(live, live.pending);
      return;
    }
    if (m.type === 'system') {
      if (m.subtype === 'task_started' || m.subtype === 'task_updated' || m.subtype === 'task_notification') return this.task(live, m);
      if (m.subtype === 'background_tasks_changed') return this.level(live, m);
      if (m.subtype === 'model_refusal_fallback' && m.scope !== 'local') {
        live.fellBack = true;
        if (!live.current) this.restoreModel(live);
      }
      if (m.subtype === 'init' && !live.current) {
        // A CLI without lifecycle frames starts a pushed prompt at the next init; one with them announced it already.
        if (live.pending && !live.lifecycle) this.open(live, live.pending);
        else this.open(live, { uuid: null, out: new EventQueue(), mapper: null, announced: false });
      }
    }
    // The echo of a steered prompt arrives just before its `started` frame.
    if (m.type === 'user' && (m as { isReplay?: boolean }).isReplay === true && m.uuid && live.current && live.steers.has(m.uuid)) this.steered(live, m.uuid);
    this.subagent(live, m);
    const turn = live.current;
    if (!turn?.mapper) {
      // Between turns the CLI streams sub-agent work and status frames that belong to no turn; a background
      // sub-agent's tool calls are journaled without a turn, like task events.
      if ((m.type === 'assistant' || m.type === 'user') && m.parent_tool_use_id) for (const ev of toolEvents(m, live.toolNames)) this.listener?.taskEvent(ev);
      return;
    }
    if (m.type === 'system' && m.subtype === 'init') live.initSeen = true;
    const events = turn.mapper.map(m);
    if (!turn.announced && !live.ending && ((m.type === 'system' && m.subtype === 'status') || events.some((ev) => ev.type !== 'turn.finished'))) {
      turn.announced = true;
      this.listener?.backgroundTurn({ sessionId: live.sessionId, events: turn.out });
    }
    if (!turn.announced) {
      // On resume the CLI reports tasks the previous process left behind and closes that turn without a model call.
      if (!events.some((ev) => ev.type === 'turn.finished')) return;
      live.current = null;
      if (live.ending && !live.pending && !live.steers.size) this.closeInput(live);
      return;
    }
    for (const ev of events) {
      if (ev.type === 'resume.failed' && !live.resumeFailed) {
        live.resumeFailed = ev.data.reason;
        turn.out.push(ev);
        this.end(live);
        continue;
      }
      if (ev.type !== 'turn.finished') {
        turn.out.push(ev);
        continue;
      }
      this.restoreModel(live);
      if (live.resumeFailed && turn.uuid) Object.assign(ev.data, { status: 'failed', error: live.resumeFailed });
      else if (live.ending) ev.data.status = 'interrupted';
      else if (ev.data.status === 'failed') turn.out.push({ type: 'diagnostic', data: { message: 'claude: turn failed', stderr: live.stderr.toString() } });
      turn.out.push(ev);
      turn.out.end();
      live.current = null;
      // A foreground task that has not moved to the background by the turn's end never will.
      live.foreground.clear();
      if (live.ending && !live.pending && !live.steers.size) this.closeInput(live);
    }
  }

  /**
   * The CLI keeps a session on the fallback model after one refusal; every later Turn would run there too. The
   * control request is written before any later prompt, so the next Turn starts on the configured model.
   */
  private restoreModel(live: Live): void {
    if (!live.fellBack || live.ending) return;
    live.fellBack = false;
    live.query.setModel(live.model ?? undefined).catch((err: Error) => {
      live.modelError = `claude: setting the model back after a refusal fallback failed: ${err.message}`;
    });
  }

  /**
   * A task the CLI dropped from its live set without a notification is finished after a grace period: the set
   * usually arrives just before the notification that carries the status.
   */
  private level(live: Live, m: SDKMessage & { type: 'system' }): void {
    const tasks = (m as unknown as { tasks?: { task_id: string; ambient?: boolean }[] }).tasks ?? [];
    live.level = new Set(tasks.filter((t) => !t.ambient).map((t) => t.task_id));
    if (live.levelTimer) clearTimeout(live.levelTimer);
    live.levelTimer = setTimeout(() => {
      live.levelTimer = null;
      for (const [id, task] of live.tasks) {
        if (live.level?.has(id)) continue;
        live.tasks.delete(id);
        this.finished(live, id, task, live.lastStatus.get(id) ?? 'completed');
        live.lastStatus.delete(id);
      }
    }, LEVEL_GRACE_MS);
  }

  private open(live: Live, turn: CliTurn): void {
    if (live.current && !live.current.uuid) {
      // A CLI that folds a pushed prompt into a turn it started itself: the rest of that turn answers the prompt.
      live.current.out.push({ type: 'turn.finished', data: { status: 'completed', usage: null } });
      live.current.out.end();
    }
    if (live.pending === turn) live.pending = null;
    turn.mapper = new ClaudeMapper(live.sessionId, live.resuming && !live.initSeen, turn.uuid, live.toolNames);
    live.current = turn;
    if (live.modelError) {
      turn.out.push({ type: 'diagnostic', data: { message: live.modelError } });
      live.modelError = null;
    }
    // A queued prompt survives the interrupt of the turn before it.
    if (live.ending) live.query.interrupt().catch(() => {});
  }

  private task(live: Live, m: SDKMessage & { type: 'system' }): void {
    const t = m as unknown as {
      subtype: string;
      task_id: string;
      task_type?: string;
      description?: string;
      tool_use_id?: string;
      summary?: string;
      is_backgrounded?: boolean;
      ambient?: boolean;
      skip_transcript?: boolean;
      status?: TaskStatus;
      usage?: { total_tokens: number; tool_uses: number; duration_ms: number };
      patch?: { is_backgrounded?: boolean; status?: string };
    };
    const id = t.task_id;
    const started = (task: Task) => {
      live.foreground.delete(id);
      live.tasks.set(id, task);
      this.emit(live, { type: 'task.started', data: { id, ...task } });
    };
    switch (t.subtype) {
      case 'task_started': {
        if (t.ambient || t.skip_transcript || live.tasks.has(id)) return;
        const task: Task = { kind: t.task_type ?? 'task', description: t.description ?? '', ...(t.tool_use_id ? { toolUseId: t.tool_use_id } : {}) };
        if (t.is_backgrounded) started(task);
        else live.foreground.set(id, task);
        return;
      }
      case 'task_updated': {
        const fg = live.foreground.get(id);
        if (fg && t.patch?.is_backgrounded) started(fg);
        const status = t.patch?.status;
        if (live.tasks.has(id) && (status === 'completed' || status === 'failed' || status === 'killed')) live.lastStatus.set(id, status);
        return;
      }
      case 'task_notification': {
        live.foreground.delete(id);
        live.lastStatus.delete(id);
        const task = live.tasks.get(id);
        if (!task) return;
        live.tasks.delete(id);
        const u = t.usage;
        this.finished(live, id, task, t.status ?? 'completed', {
          ...(t.summary ? { summary: t.summary } : {}),
          ...(u ? { usage: { tokens: u.total_tokens, toolUses: u.tool_uses, durationMs: u.duration_ms } } : {}),
        });
      }
    }
  }

  private finished(live: Live, id: string, task: Task, status: TaskStatus, more: { summary?: string; usage?: TaskUsage; lost?: true } = {}): void {
    const said = task.toolUseId ? live.subagentText.get(task.toolUseId) : undefined;
    if (task.toolUseId) live.subagentText.delete(task.toolUseId);
    const extra = { ...more, ...(said ? { result: truncate(said) as string } : {}) };
    this.emit(live, { type: 'task.finished', data: { id, ...task, status, ...extra } });
  }

  /** Keeps each sub-agent's last text until its task ends, or until its Agent call returns when it is no task. */
  private subagent(live: Live, m: SDKMessage): void {
    if (m.type === 'assistant' && m.parent_tool_use_id) {
      const said = blocks(m.message.content).flatMap((b) => (b.type === 'text' && typeof b.text === 'string' ? [b.text] : [])).join('');
      if (said) live.subagentText.set(m.parent_tool_use_id, said);
    } else if (m.type === 'user' && !m.parent_tool_use_id && live.subagentText.size) {
      const owned = new Set([...live.tasks.values()].map((t) => t.toolUseId));
      for (const b of blocks(m.message.content)) {
        // A background sub-agent's call returns at launch; its text belongs to the task's end.
        if (b.type === 'tool_result' && !owned.has(String(b.tool_use_id))) live.subagentText.delete(String(b.tool_use_id));
      }
    }
  }

  private emit(live: Live, ev: TaskEvent): void {
    if (live.current?.announced) live.current.out.push(ev);
    else this.listener?.taskEvent(ev);
  }

  /** Interrupts a running turn first: SIGTERM would leave it half-recorded in the transcript. */
  private end(live: Live): void {
    if (live.ending) return;
    live.ending = true;
    if (!live.current && !live.pending && !live.steers.size) return this.closeInput(live);
    live.query.interrupt().catch(() => {});
    live.timers.push(
      setTimeout(() => {
        live.child?.kill('SIGTERM');
        live.timers.push(setTimeout(() => live.child?.kill('SIGKILL'), this.timing.killAfterMs));
      }, this.timing.termAfterMs),
    );
  }

  /**
   * End of input makes the CLI stop its background tasks and exit, but only after running the prompts it has queued,
   * and interrupting those needs stdin: callers wait until none is pending.
   */
  private closeInput(live: Live): void {
    live.input.end();
    live.timers.push(
      setTimeout(() => {
        live.child?.kill('SIGTERM');
        live.timers.push(setTimeout(() => live.child?.kill('SIGKILL'), this.timing.killAfterMs));
      }, this.timing.killAfterMs),
    );
  }

  async stop(): Promise<void> {
    if (this.starting) this.starting.cancelled = true;
    if (this.live) this.end(this.live);
  }

  /** The session transcript must exist under $CLAUDE_CONFIG_DIR/projects/ and start with a JSON line. */
  async precheck(sessionId: string): Promise<string | null> {
    if (!UUID.test(sessionId)) return `not a Claude session id: ${sessionId}`;
    const root = join(this.deps.cfg.claudeConfigDir, 'projects');
    let dirs: string[];
    try {
      dirs = await readdir(root);
    } catch {
      return `no session transcripts under ${root}`;
    }
    for (const dir of dirs) {
      const file = join(root, dir, `${sessionId}.jsonl`);
      let fh;
      try {
        fh = await open(file, 'r');
      } catch {
        continue;
      }
      try {
        const buf = Buffer.alloc(64 * 1024);
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        const first = buf.subarray(0, bytesRead).toString('utf8').split('\n')[0] ?? '';
        JSON.parse(first);
        return null;
      } catch {
        return `session transcript ${file} is not JSON lines`;
      } finally {
        await fh.close();
      }
    }
    return `session transcript ${sessionId}.jsonl not found under ${root}`;
  }

  /** The next turn starts a new process that resumes the session and reloads settings, skills and MCP. */
  async restart(): Promise<void> {
    const live = this.live;
    if (!live) return;
    this.end(live);
    await live.exited;
  }

  async close(): Promise<void> {
    if (this.starting) this.starting.cancelled = true;
    await this.restart();
  }
}

type Block = { type: string; [k: string]: unknown };

function blocks(content: unknown): Block[] {
  return Array.isArray(content) ? (content.filter((b) => b && typeof b === 'object' && typeof b.type === 'string') as Block[]) : [];
}

/** Maps SDK messages of one CLI turn onto a12s events. */
export class ClaudeMapper {
  private readonly denied = new Set<string>();
  private readonly models: string[] = [];
  private readonly refusals: Refusal[] = [];
  /** The init record passed the session check; the user-message echo seen; turn.dispatched emitted. */
  private initOk = false;
  private echoed = false;
  private dispatched = false;

  /** `prompt` is the uuid of the pushed prompt whose echo is the receipt; a turn the CLI started itself has none. */
  constructor(
    private sessionId: string,
    private readonly resuming = false,
    private readonly prompt: string | null = null,
    private readonly toolNames = new Map<string, string>(),
  ) {}

  map(m: SDKMessage): AdapterEvent[] {
    const out: AdapterEvent[] = [];
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init' && m.session_id && m.session_id !== this.sessionId && this.resuming) {
          // A resume must continue the stored session; anything else would run the prompt without its context.
          out.push({ type: 'resume.failed', data: { sessionId: this.sessionId, reason: `resume of ${this.sessionId} started session ${m.session_id}` } });
        } else if (m.subtype === 'init' && m.session_id && m.session_id !== this.sessionId) {
          out.push({ type: 'session.changed', data: { from: this.sessionId, to: m.session_id } });
          this.sessionId = m.session_id;
          this.initOk = true;
        } else if (m.subtype === 'init') {
          this.initOk = true;
        } else if (m.subtype === 'model_refusal_fallback') {
          this.refusals.push({ model: m.original_model, category: m.api_refusal_category ?? null, fallbackModel: m.fallback_model, scope: m.scope ?? 'session' });
        } else if (m.subtype === 'model_refusal_no_fallback') {
          this.refusals.push({ model: m.original_model, category: m.api_refusal_category ?? null });
        } else if (m.subtype === 'permission_denied') {
          this.denied.add(m.tool_use_id);
          out.push({ type: 'permission', data: { decision: 'deny', kind: 'tool', tool: m.tool_name, detail: { toolUseId: m.tool_use_id, reason: m.decision_reason_type } } });
        }
        break;
      case 'stream_event': {
        const e = m.event as { type: string; delta?: { type: string; text?: string }; content_block?: { type: string; id?: unknown; name?: unknown } };
        if (m.parent_tool_use_id !== null) break;
        if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta' && e.delta.text) {
          out.push({ type: 'text.delta', data: { text: e.delta.text } });
        }
        const block = e.type === 'content_block_start' ? e.content_block : undefined;
        if (block?.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
          out.push({ type: 'tool.composing', data: { id: block.id, name: block.name } });
        }
        if (block?.type === 'thinking' || block?.type === 'redacted_thinking') out.push({ type: 'thinking', data: {} });
        break;
      }
      case 'assistant': {
        const model = (m.message as { model?: unknown }).model;
        // The CLI labels messages it makes up itself, such as API error notices, with a non-model id.
        if (!m.parent_tool_use_id && typeof model === 'string' && !model.startsWith('<') && !this.models.includes(model)) this.models.push(model);
        out.push(...toolEvents(m, this.toolNames));
        break;
      }
      case 'user':
        if ((m as { isReplay?: boolean }).isReplay === true && m.parent_tool_use_id === null && this.prompt !== null && m.uuid === this.prompt) this.echoed = true;
        out.push(...toolEvents(m, this.toolNames));
        break;
      case 'result': {
        for (const d of m.permission_denials) {
          if (!this.denied.has(d.tool_use_id)) {
            out.push({ type: 'permission', data: { decision: 'deny', kind: 'tool', tool: d.tool_name, detail: { toolUseId: d.tool_use_id } } });
          }
        }
        const ok = m.subtype === 'success' && !m.is_error;
        const usage = {
          inputTokens: m.usage.input_tokens,
          outputTokens: m.usage.output_tokens,
          cacheReadInputTokens: m.usage.cache_read_input_tokens,
          cacheCreationInputTokens: m.usage.cache_creation_input_tokens,
          costUsd: m.total_cost_usd,
          durationMs: m.duration_ms,
          numTurns: m.num_turns,
          ...(m.usage.speed ? { speed: m.usage.speed } : {}),
          // The only count that includes sub-agents: by model, the session's running total (like costUsd), not this Turn's.
          ...(m.modelUsage && Object.keys(m.modelUsage).length ? { modelUsage: m.modelUsage } : {}),
        };
        const fastMode = m.fast_mode_state
          ? { state: m.fast_mode_state, ...(m.fast_mode_disabled_reason ? { disabledReason: m.fast_mode_disabled_reason } : {}) }
          : undefined;
        const error = ok ? undefined : m.subtype === 'success' ? m.result : m.errors.join('; ') || m.subtype;
        const served = { ...(this.models.length ? { models: [...this.models] } : {}), ...(this.refusals.length ? { refusals: [...this.refusals] } : {}) };
        out.push({ type: 'turn.finished', data: { status: ok ? 'completed' : 'failed', usage, ...(fastMode ? { fastMode } : {}), ...served, ...(error ? { error } : {}) } });
        break;
      }
    }
    // Receipt needs both the echo and an init that passed the identity check, in either order.
    if (this.initOk && this.echoed && !this.dispatched) {
      this.dispatched = true;
      out.unshift({ type: 'turn.dispatched', data: {} });
    }
    return out;
  }
}

/** `names` remembers a call's tool name from its start until its result. */
function toolEvents(m: SDKMessage & { type: 'assistant' | 'user' }, names: Map<string, string>): ToolEvent[] {
  const out: ToolEvent[] = [];
  const parent = m.parent_tool_use_id ? { parent: m.parent_tool_use_id } : {};
  for (const b of blocks(m.message.content)) {
    if (m.type === 'assistant' && (b.type === 'tool_use' || b.type === 'server_tool_use' || b.type === 'mcp_tool_use')) {
      const id = String(b.id);
      const name = String(b.name);
      names.set(id, name);
      out.push({ type: 'tool.started', data: { id, name, input: b.input, ...parent } });
    } else if (m.type === 'user' && b.type === 'tool_result') {
      const id = String(b.tool_use_id);
      const name = names.get(id) ?? 'unknown';
      names.delete(id);
      out.push({ type: 'tool.finished', data: { id, name, isError: b.is_error === true, output: truncate(b.content), ...parent } });
    }
  }
  return out;
}

function truncate(v: unknown, max = 2000): unknown {
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? null);
  return s.length > max ? `${s.slice(0, max)}…` : v;
}
