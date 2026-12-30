import { join } from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventQueue, ResumeError, Tail, type Adapter, type AdapterEvent, type McpServer, type RunningTurn, type SessionListener, type TaskEvent, type TaskStatus, type TurnInput, type TurnStatus } from './adapter.js';
import { harnessEnv, spawnAsAgent, terminate, type HarnessDeps } from './spawn.js';
import type { StopTiming } from './claude.js';
import { BASE_INSTRUCTIONS } from '../instructions.js';

// Codex protocol payloads are large and evolving; the adapter reads only a few fields from them.
type Json = Record<string, any>;

interface ActiveTurn {
  threadId: string;
  turnId: string | null;
  out: EventQueue<AdapterEvent>;
  usage: Record<string, unknown> | null;
  stopping: boolean;
  timer: NodeJS.Timeout | null;
  /** turn.dispatched was emitted: the turn/start response or the first turn notification came in. */
  dispatched: boolean;
  /** started by the adapter to report finished background work, not by a request */
  background: boolean;
  ended: Promise<void>;
  end: () => void;
}

/** Background work that ended after the turn that started it; reported in the next background turn. */
interface Result {
  threadId: string;
  kind: 'agent' | 'shell';
  description: string;
  status: TaskStatus;
  text: string;
}

/** A sub-agent the agent's thread spawned; it runs in a thread of its own. */
interface SubAgent {
  threadId: string;
  description: string;
  status: TaskStatus;
  text: string;
  /** The sub-agent's own running turn, which interrupting stops it. */
  turnId?: string;
}

function activeTurn(threadId: string, background: boolean): ActiveTurn {
  let end!: () => void;
  const ended = new Promise<void>((r) => (end = r));
  return { threadId, turnId: null, out: new EventQueue(), usage: null, stopping: false, timer: null, dispatched: false, background, ended, end };
}

const attr = (s: string) => s.replace(/[\r\n]+/g, ' ').replace(/[&"<>]/g, (c) => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[c]!);

/** The prompt of a background turn: Codex never tells the thread that spawned it what a sub-agent or background terminal produced. */
export function backgroundPrompt(results: Result[]): string {
  const body = results.map((r) => {
    const name = r.kind === 'agent' ? `agent="${attr(r.description)}"` : `command="${attr(r.description)}"`;
    return `<background-result kind="${r.kind}" ${name} status="${r.status}">\n${r.text.trim()}\n</background-result>`;
  });
  return `Background work you started has finished.\n${body.join('\n')}`;
}

/** `codex app-server -c mcp_servers.<name>.…` overrides; values are TOML, and JSON strings/arrays are valid TOML. */
export function mcpConfigArgs(servers: Record<string, McpServer>): string[] {
  const args: string[] = [];
  for (const [name, s] of Object.entries(servers)) {
    args.push('-c', `mcp_servers.${name}.command=${JSON.stringify(s.command)}`);
    args.push('-c', `mcp_servers.${name}.args=${JSON.stringify(s.args)}`);
    if (s.cwd) args.push('-c', `mcp_servers.${name}.cwd=${JSON.stringify(s.cwd)}`);
    for (const [k, v] of Object.entries(s.env ?? {})) args.push('-c', `mcp_servers.${name}.env.${k}=${JSON.stringify(v)}`);
  }
  return args;
}

/** Any turn notification from the harness is evidence it received the prompt; the first one, or the turn/start
 * response, emits turn.dispatched ahead of the events. */
function received(t: ActiveTurn): void {
  if (t.dispatched) return;
  t.dispatched = true;
  t.out.push({ type: 'turn.dispatched', data: {} });
}

/** Codex through one long-lived `codex app-server` child speaking newline-delimited JSON-RPC on stdio. */
export class CodexAdapter implements Adapter {
  readonly kind = 'codex' as const;
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<void> | null = null;
  private mcpServers: Record<string, McpServer>;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  private readonly loaded = new Set<string>();
  private turn: ActiveTurn | null = null;
  private starting: { cancelled: boolean } | null = null;
  private stderr = new Tail();
  private listener: SessionListener | null = null;
  /** Commands of the running turn that have not completed, by item id. */
  private readonly commands = new Map<string, { description: string; processId?: string }>();
  /** Background work: commands still running when their turn ended (Codex keeps them as background terminals until
   * they exit) and sub-agents that outlived the turn that spawned them. */
  private readonly tasks = new Map<string, { threadId: string; kind: 'agent' | 'shell'; description: string; processId?: string }>();
  /** Background tasks stopTask ended: their end is journaled `stopped` and not reported in a background turn. */
  private readonly stopped = new Set<string>();
  /** Sub-agents of the running turn that have not finished; at the turn's end they become background tasks. */
  private readonly agents = new Map<string, SubAgent>();
  private readonly bgAgents = new Map<string, SubAgent>();
  /** Finished background work waiting for a background turn. */
  private results: Result[] = [];
  /** cwd and model of the last requested turn, for the background turns that follow it. */
  private last: { cwd: string; model: string | null } | null = null;

  constructor(
    private readonly deps: HarnessDeps,
    private readonly executable = join(deps.cfg.bundle, 'bin', 'codex'),
    private readonly timing: StopTiming = { termAfterMs: 10_000, killAfterMs: 5_000 },
    private readonly requestTimeoutMs = 60_000,
  ) {
    this.mcpServers = deps.mcpServers;
  }

  listen(listener: SessionListener): void {
    this.listener = listener;
  }

  backgroundTasks(): number {
    return this.tasks.size;
  }

  async stopTask(id: string): Promise<boolean> {
    const task = this.tasks.get(id);
    if (!task) return false;
    if (task.kind === 'shell') {
      if (!task.processId) throw new Error(`background terminal ${id} has no process id`);
      this.stopped.add(id);
      await this.request('thread/backgroundTerminals/terminate', { threadId: task.threadId, processId: task.processId }).catch((err) => {
        this.stopped.delete(id);
        throw err;
      });
      return true;
    }
    const agent = this.bgAgents.get(id);
    if (!agent?.turnId) throw new Error(`sub-agent ${id} has no running turn`);
    this.stopped.add(id);
    await this.request('turn/interrupt', { threadId: id, turnId: agent.turnId }).catch((err) => {
      this.stopped.delete(id);
      throw err;
    });
    return true;
  }

  async startTurn(input: TurnInput): Promise<RunningTurn> {
    if ((this.turn && !this.turn.background) || this.starting) throw new Error('a turn is already running');
    const start = { cancelled: false };
    this.starting = start;
    try {
      // A request that raced a background turn runs after it, as Claude Code queues a prompt behind its own turn.
      while (this.turn?.background) await this.turn.ended;
      if (start.cancelled) throw new Error('stopped before the turn started');
      const run = await this.dispatch(input, start);
      if (start.cancelled) throw new Error('stopped before the turn started');
      return run;
    } catch (err) {
      throw start.cancelled ? new Error('stopped before the turn started') : err;
    } finally {
      this.starting = null;
      this.reportBackground();
    }
  }

  readonly steers = true;

  /** turn/steer appends to the turn named by expectedTurnId and fails once it ended: Codex never queues the input. */
  async steer(prompt: string): Promise<'joined'> {
    const t = this.turn;
    if (!t?.turnId || t.stopping) throw new Error('no turn is running');
    await this.request('turn/steer', { threadId: t.threadId, input: [{ type: 'text', text: prompt, text_elements: [] }], expectedTurnId: t.turnId });
    return 'joined';
  }

  private async dispatch(input: TurnInput, start: { cancelled: boolean }): Promise<RunningTurn> {
    const otherThread = [...this.tasks.values()].some((t) => t.threadId !== input.sessionId);
    if (JSON.stringify(input.mcpServers) !== JSON.stringify(this.mcpServers) || otherThread) {
      // Leaving a session ends its background terminals, as for Claude Code.
      this.mcpServers = input.mcpServers;
      await this.restart();
    }
    await this.ensure();
    this.last = { cwd: input.cwd, model: input.model };
    const policy = this.policy();
    let threadId: string;
    if (input.sessionId === null) {
      const r = await this.request('thread/start', { cwd: input.cwd, ...(input.model ? { model: input.model } : {}), developerInstructions: BASE_INSTRUCTIONS, ...policy });
      threadId = String(r.thread.id);
      this.loaded.add(threadId);
    } else {
      threadId = input.sessionId;
      if (!this.loaded.has(threadId)) {
        const reason = await this.resume(threadId, input.cwd, input.model);
        if (reason) throw new ResumeError(reason);
      }
    }
    const turn = activeTurn(threadId, false);
    this.turn = turn;
    try {
      // The model goes on every turn: a thread loaded by the wake precheck was resumed without it.
      const r = await this.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: input.prompt, text_elements: [] }],
        cwd: input.cwd,
        ...(input.model ? { model: input.model } : {}),
      });
      turn.turnId = String(r.turn.id);
      // The turn/start response carrying the harness's turn id is Codex's evidence of receipt.
      received(turn);
    } catch (err) {
      this.turn = null;
      turn.end();
      throw err;
    }
    if (start.cancelled) {
      turn.stopping = true;
      void this.interrupt(turn);
    }
    return { sessionId: threadId, events: turn.out };
  }

  async stop(): Promise<void> {
    if (this.starting) {
      // Mid-startup there is no turn to interrupt; kill the app-server so a stalled request cannot hold the Computer.
      this.starting.cancelled = true;
      if (this.child) void terminate(this.child, this.timing.killAfterMs);
      return;
    }
    const t = this.turn;
    if (!t) {
      if (this.tasks.size && this.child) void terminate(this.child, this.timing.killAfterMs);
      return;
    }
    if (t.stopping) return;
    t.stopping = true;
    if (t.turnId) void this.interrupt(t);
  }

  private async interrupt(t: ActiveTurn): Promise<void> {
    // If the interrupt is not honoured in time, kill the app-server; its exit finishes the turn as interrupted.
    t.timer = setTimeout(() => {
      if (this.child) void terminate(this.child, this.timing.killAfterMs);
    }, this.timing.termAfterMs);
    await this.request('turn/interrupt', { threadId: t.threadId, turnId: t.turnId }).catch(() => {});
  }

  async precheck(sessionId: string): Promise<string | null> {
    await this.ensure();
    return this.resume(sessionId, null, null);
  }

  async restart(): Promise<void> {
    if (this.child) await terminate(this.child, this.timing.killAfterMs);
    this.child = null;
    this.ready = null;
    await this.ensure();
  }

  async close(): Promise<void> {
    await this.stop();
    if (this.child) await terminate(this.child, this.timing.killAfterMs);
  }

  private async resume(threadId: string, cwd: string | null, model: string | null): Promise<string | null> {
    try {
      await this.request('thread/resume', { threadId, ...(cwd ? { cwd } : {}), ...(model ? { model } : {}), developerInstructions: BASE_INSTRUCTIONS, ...this.policy() });
      this.loaded.add(threadId);
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  }

  private policy(): Json {
    return { approvalPolicy: 'never', sandbox: 'danger-full-access' };
  }

  private ensure(): Promise<void> {
    if (!this.ready) this.ready = this.spawn().catch((err) => {
      this.ready = null;
      throw err;
    });
    return this.ready;
  }

  private async spawn(): Promise<void> {
    this.stderr = new Tail();
    const child = spawnAsAgent(this.deps.cfg, this.executable, [...mcpConfigArgs(this.mcpServers), 'app-server'], {
      cwd: this.deps.cfg.agentHome,
      env: harnessEnv(this.deps),
    });
    this.child = child;
    child.stderr.setEncoding('utf8').on('data', (d: string) => this.stderr.add(d));
    child.stdin.on('error', () => {});
    createInterface({ input: child.stdout }).on('line', (line) => this.onLine(line));
    child.once('error', (err) => this.onExit(child, `spawn failed: ${err.message}`));
    child.once('exit', (code, signal) => this.onExit(child, `exited (code ${code}, signal ${signal})`));
    // experimentalApi: thread/backgroundTerminals/terminate, which stops one background terminal.
    await this.request('initialize', { clientInfo: { name: 'a12s', title: 'a12s computerd', version: '0.1.0' }, capabilities: { experimentalApi: true } });
    this.send({ method: 'initialized' });
  }

  private onExit(child: ChildProcessWithoutNullStreams, why: string): void {
    if (this.child !== child) return;
    this.child = null;
    this.ready = null;
    this.loaded.clear();
    for (const p of this.pending.values()) p.reject(new Error(`codex app-server ${why}`));
    this.pending.clear();
    this.commands.clear();
    for (const [id, task] of this.tasks) this.emit({ type: 'task.finished', data: { id, kind: task.kind, description: task.description, status: 'killed', ...(child.killed ? {} : { lost: true as const }) } });
    this.tasks.clear();
    this.stopped.clear();
    this.agents.clear();
    this.bgAgents.clear();
    this.results = [];
    const t = this.turn;
    if (t) {
      if (!t.stopping) t.out.push({ type: 'diagnostic', data: { message: `codex app-server ${why}`, stderr: this.stderr.toString() } });
      this.finish(t, t.stopping ? 'interrupted' : 'failed', t.stopping ? undefined : `codex app-server ${why}`);
    }
  }

  private finish(t: ActiveTurn, status: TurnStatus, error?: string): void {
    if (t.timer) clearTimeout(t.timer);
    // Only a completed turn leaves background terminals: after a failed or interrupted one nothing guarantees a late
    // item/completed, and a task that never ends would keep the computer awake forever.
    if (status === 'completed') {
      for (const [id, { description, processId }] of this.commands) {
        this.tasks.set(id, { threadId: t.threadId, kind: 'shell', description, ...(processId ? { processId } : {}) });
        t.out.push({ type: 'task.started', data: { id, kind: 'shell', description } });
      }
      for (const [id, agent] of this.agents) {
        this.tasks.set(id, { threadId: t.threadId, kind: 'agent', description: agent.description });
        this.bgAgents.set(id, agent);
        t.out.push({ type: 'task.started', data: { id, kind: 'agent', description: agent.description } });
      }
    }
    this.commands.clear();
    this.agents.clear();
    t.out.push({ type: 'turn.finished', data: { status, usage: t.usage, ...(error ? { error } : {}) } });
    t.out.end();
    if (this.turn === t) this.turn = null;
    t.end();
    // A stop ends the session's background work too.
    if (t.stopping && this.tasks.size && this.child) void terminate(this.child, this.timing.killAfterMs);
    else this.reportBackground();
  }

  /** Background work ended: unlike Claude Code, Codex does not start a turn to report it, so the adapter does. */
  private backgroundEnded(id: string, status: TaskStatus, text: string): void {
    const task = this.tasks.get(id);
    if (!task) return;
    this.tasks.delete(id);
    this.bgAgents.delete(id);
    if (this.stopped.delete(id)) {
      this.emit({ type: 'task.finished', data: { id, kind: task.kind, description: task.description, status: 'stopped' } });
      return;
    }
    this.emit({ type: 'task.finished', data: { id, kind: task.kind, description: task.description, status } });
    this.results.push({ threadId: task.threadId, kind: task.kind, description: task.description, status, text });
    this.reportBackground();
  }

  private reportBackground(): void {
    if (this.turn || this.starting || !this.child || !this.results.length) return;
    const threadId = this.results[0]!.threadId;
    const batch = this.results.filter((r) => r.threadId === threadId);
    this.results = this.results.filter((r) => r.threadId !== threadId);
    const turn = activeTurn(threadId, true);
    this.turn = turn;
    const prompt = backgroundPrompt(batch);
    this.listener?.backgroundTurn({ sessionId: threadId, events: turn.out, prompt });
    const model = this.last?.model ?? null;
    this.request('turn/start', {
      threadId,
      input: [{ type: 'text', text: prompt, text_elements: [] }],
      ...(this.last ? { cwd: this.last.cwd } : {}),
      ...(model ? { model } : {}),
    }).then(
      (r) => {
        if (this.turn !== turn) return;
        turn.turnId = String(r.turn.id);
        received(turn);
        if (turn.stopping) void this.interrupt(turn);
      },
      (err: Error) => {
        if (this.turn === turn) this.finish(turn, 'failed', err.message);
      },
    );
  }

  private emit(ev: TaskEvent): void {
    if (this.turn) this.turn.out.push(ev);
    else this.listener?.taskEvent(ev);
  }

  private request(method: string, params: Json): Promise<Json> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (!this.child) return reject(new Error('codex app-server is not running'));
      const child = this.child;
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`codex app-server did not answer ${method} within ${this.requestTimeoutMs}ms`));
        void terminate(child, this.timing.killAfterMs);
      }, this.requestTimeoutMs);
      const done = <T>(fn: (v: T) => void) => (v: T) => (clearTimeout(timer), fn(v));
      this.pending.set(id, { resolve: done(resolve), reject: done(reject) });
      this.send({ id, method, params });
    });
  }

  private send(msg: Json): void {
    this.child?.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  private onLine(line: string): void {
    let msg: Json;
    try {
      msg = JSON.parse(line) as Json;
    } catch {
      return;
    }
    if (typeof msg.method === 'string' && msg.id !== undefined) return this.answer(msg);
    if (typeof msg.method === 'string') return this.notify(msg.method, msg.params ?? {});
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) p.reject(new Error(String(msg.error.message ?? JSON.stringify(msg.error))));
    else p.resolve(msg.result ?? {});
  }

  /** Every server request gets an answer, or the turn hangs. Nobody is there to approve: approvals are granted, questions declined. */
  private answer(msg: Json): void {
    const p: Json = msg.params ?? {};
    let result: Json | null = null;
    let kind = '';
    switch (msg.method) {
      case 'item/commandExecution/requestApproval':
        result = { decision: 'accept' };
        kind = 'commandExecution';
        break;
      case 'item/fileChange/requestApproval':
        result = { decision: 'accept' };
        kind = 'fileChange';
        break;
      case 'item/permissions/requestApproval':
        result = { permissions: p.permissions ?? {}, scope: 'turn' };
        kind = 'permissions';
        break;
      case 'execCommandApproval':
      case 'applyPatchApproval':
        result = { decision: 'approved' };
        kind = msg.method;
        break;
      case 'item/tool/requestUserInput':
        result = { answers: {} };
        kind = 'userInput';
        break;
      case 'mcpServer/elicitation/request':
        result = { action: 'decline' };
        kind = 'elicitation';
        break;
    }
    if (result) {
      this.send({ id: msg.id, result });
      const decision = 'decision' in result ? (['accept', 'approved'].includes(result.decision) ? 'allow' : 'deny') : kind === 'permissions' ? 'allow' : 'deny';
      const fields = ['command', 'cwd', 'reason', 'serverName', 'questions', 'permissions'] as const;
      const detail = Object.fromEntries(fields.filter((k) => p[k] !== undefined && p[k] !== null).map((k) => [k, p[k]]));
      if (this.turn) received(this.turn);
      this.turn?.out.push({ type: 'permission', data: { decision, kind, detail } });
    } else {
      this.send({ id: msg.id, error: { code: -32601, message: `a12s computerd does not handle ${msg.method}` } });
      this.turn?.out.push({ type: 'diagnostic', data: { message: `codex: declined server request ${msg.method}` } });
    }
  }

  /**
   * Sub-agents run in threads of their own. The spawning thread gets subAgentActivity items (started, completed,
   * interrupted); the sub-agent's own thread carries its final message. Returns true for a sub-agent's own event.
   */
  private subAgentEvent(method: string, p: Json): boolean {
    const own = this.agents.get(String(p.threadId)) ?? this.bgAgents.get(String(p.threadId));
    if (own) {
      if (method === 'turn/started' && p.turn?.id) own.turnId = String(p.turn.id);
      if (method === 'item/completed' && p.item?.type === 'agentMessage' && typeof p.item.text === 'string') own.text = p.item.text;
      if (method === 'turn/completed') own.status = p.turn?.status === 'completed' ? 'completed' : p.turn?.status === 'interrupted' ? 'stopped' : 'failed';
      return true;
    }
    const item = p.item;
    if (method !== 'item/completed' || item?.type !== 'subAgentActivity' || !item.agentThreadId) return false;
    const id = String(item.agentThreadId);
    if (item.kind === 'started') {
      if (this.turn && p.threadId === this.turn.threadId && !this.tasks.has(id)) {
        this.agents.set(id, { threadId: String(p.threadId), description: String(item.agentPath ?? id).replace(/^\/root\//, ''), status: 'completed', text: '' });
      }
      return false;
    }
    if (item.kind === 'completed' || item.kind === 'interrupted') {
      // Finished within the turn that spawned it: that turn saw it (or waited for it); nothing to report.
      const agent = this.agents.get(id);
      if (agent) return (this.agents.delete(id), false);
      const bg = this.bgAgents.get(id);
      if (bg) this.backgroundEnded(id, item.kind === 'interrupted' ? 'stopped' : bg.status, bg.text);
      return !!bg;
    }
    return false;
  }

  private notify(method: string, p: Json): void {
    const task = method === 'item/completed' ? this.tasks.get(String(p.item?.id)) : undefined;
    if (task?.kind === 'shell') {
      // A background terminal's completion carries the id of the turn that started it: it belongs to no other turn.
      const status = p.item.status === 'completed' && (p.item.exitCode ?? 0) === 0 ? 'completed' : 'failed';
      const exit = p.item.exitCode === undefined || p.item.exitCode === null ? '' : `exit code ${p.item.exitCode}\n`;
      return this.backgroundEnded(String(p.item.id), status, exit + tail(p.item.aggregatedOutput));
    }
    if (this.subAgentEvent(method, p)) return;
    const t = this.turn;
    if (!t || (p.threadId !== undefined && p.threadId !== t.threadId)) return;
    switch (method) {
      case 'item/agentMessage/delta':
        received(t);
        if (p.delta) t.out.push({ type: 'text.delta', data: { text: String(p.delta) } });
        break;
      case 'item/started': {
        const tool = toolOf(p.item);
        received(t);
        if (p.item?.type === 'commandExecution') {
          this.commands.set(String(p.item.id), { description: String(p.item.command ?? '').slice(0, 200), ...(p.item.processId ? { processId: String(p.item.processId) } : {}) });
        }
        if (tool) t.out.push({ type: 'tool.started', data: { id: String(p.item.id), name: tool.name, input: tool.input } });
        break;
      }
      case 'item/completed': {
        const tool = toolOf(p.item);
        received(t);
        this.commands.delete(String(p.item?.id));
        if (tool) t.out.push({ type: 'tool.finished', data: { id: String(p.item.id), name: tool.name, isError: tool.isError, output: tool.output } });
        break;
      }
      case 'thread/tokenUsage/updated':
        t.usage = { thread: p.tokenUsage?.total ?? null, last: p.tokenUsage?.last ?? null };
        break;
      case 'error':
        t.out.push({ type: 'diagnostic', data: { message: `codex: ${p.error?.message ?? 'error'}`, willRetry: p.willRetry === true } });
        break;
      case 'turn/completed': {
        if (t.turnId && p.turn?.id !== t.turnId) break;
        const s = String(p.turn?.status);
        const status: TurnStatus = t.stopping || s === 'interrupted' ? 'interrupted' : s === 'completed' ? 'completed' : 'failed';
        this.finish(t, status, p.turn?.error?.message);
        break;
      }
    }
  }
}

function tail(s: unknown, max = 2000): string {
  return typeof s === 'string' ? (s.length > max ? `…${s.slice(-max)}` : s) : '';
}

function toolOf(item: Json | undefined): { name: string; input: unknown; isError: boolean; output: unknown } | null {
  if (!item) return null;
  const failed = item.status === 'failed' || item.status === 'declined';
  switch (item.type) {
    case 'commandExecution':
      return { name: 'shell', input: { command: item.command, cwd: item.cwd }, isError: failed || (item.exitCode ?? 0) !== 0, output: { exitCode: item.exitCode, output: clip(item.aggregatedOutput) } };
    case 'fileChange':
      return { name: 'apply_patch', input: { paths: (item.changes ?? []).map((c: Json) => c.path) }, isError: failed, output: { status: item.status } };
    case 'mcpToolCall':
      return { name: `mcp__${item.server}__${item.tool}`, input: item.arguments, isError: failed || !!item.error, output: clip(JSON.stringify(item.error ?? item.result ?? null)) };
    case 'dynamicToolCall':
      return { name: String(item.tool), input: item.arguments, isError: failed || item.success === false, output: { status: item.status } };
    case 'webSearch':
      return { name: 'web_search', input: { query: item.query }, isError: false, output: null };
    case 'subAgentActivity':
      return item.kind === 'started' ? { name: 'spawn_agent', input: { agent: item.agentPath, model: item.model }, isError: false, output: null } : null;
    default:
      return null;
  }
}

function clip(s: unknown, max = 2000): unknown {
  return typeof s === 'string' && s.length > max ? `${s.slice(0, max)}…` : s;
}
