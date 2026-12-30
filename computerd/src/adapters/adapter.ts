import type { HarnessKind } from '../config.js';

export interface McpServer {
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** Codex honours this; Claude starts MCP servers in the turn's cwd (/home/agent by default). */
  cwd?: string;
  /** Claude Code: list its tools up front instead of behind tool search, so the agent never has to look them up. */
  alwaysLoad?: boolean;
}

export interface TurnInput {
  prompt: string;
  /** Existing harness session to resume, or null for a new one. */
  sessionId: string | null;
  cwd: string;
  model: string | null;
  mcpServers: Record<string, McpServer>;
}

export type TurnStatus = 'completed' | 'failed' | 'interrupted';

/** `killed`: the session ended (stop, sleep, restart, a new session) while the task ran. */
export type TaskStatus = 'completed' | 'failed' | 'stopped' | 'killed';

/** Background work (a sub-agent, a shell) the harness keeps running after the turn that started it. */
export type TaskEvent =
  | { type: 'task.started'; data: TaskData }
  | { type: 'task.finished'; data: TaskData & { status: TaskStatus; summary?: string; result?: string; lost?: true; usage?: TaskUsage } };

/** What a sub-agent used, as Claude reports it. */
export interface TaskUsage {
  tokens: number;
  toolUses: number;
  durationMs: number;
}

/**
 * `toolUseId`: the tool call that started the task, when the harness reports it (Claude does, Codex does not).
 * On task.finished, Claude's `summary` and, for a sub-agent, `result`: its last text, and `usage`. `lost`: the harness
 * or the agent computer went down while the task ran, and nobody asked for that.
 */
export type TaskData = { id: string; kind: string; description: string; toolUseId?: string };

/** `parent`: the tool call that started the sub-agent which made this call (Claude only); absent for the agent's own calls. */
export type ToolEvent =
  | { type: 'tool.started'; data: { id: string; name: string; input?: unknown; parent?: string } }
  | { type: 'tool.finished'; data: { id: string; name: string; isError: boolean; output?: unknown; parent?: string } };

/** What an adapter yields; computerd journals each one under the turn. */
/** A model ended a response with a refusal; `fallbackModel` re-ran it, for the session or (`local`) one sub-agent. */
export interface Refusal {
  model: string;
  category: string | null;
  fallbackModel?: string;
  scope?: 'session' | 'local';
}

/**
 * Claude Code only, the agent's own model output: `tool.composing` when the model starts writing a tool call, before
 * its input is complete; `thinking` when it starts a thinking block.
 */
type StreamEvent = { type: 'tool.composing'; data: { id: string; name: string } } | { type: 'thinking'; data: Record<string, never> };

export type AdapterEvent =
  | { type: 'text.delta'; data: { text: string } }
  | StreamEvent
  | ToolEvent
  | { type: 'permission'; data: { decision: 'allow' | 'deny'; kind: string; tool?: string; detail?: unknown } }
  | { type: 'diagnostic'; data: { message: string; [k: string]: unknown } }
  | { type: 'session.changed'; data: { from: string | null; to: string } }
  | { type: 'resume.failed'; data: { sessionId: string; reason: string } }
  | { type: 'turn.finished'; data: { status: TurnStatus; usage: Record<string, unknown> | null; fastMode?: { state: string; disabledReason?: string }; models?: string[]; refusals?: Refusal[]; error?: string } }
  /**
   * Evidence the harness received the prompt: Claude's echo of the user message after the init
   * record passed the session check, Codex's turn/start response. Emitted at most once, before any model output.
   */
  | { type: 'turn.dispatched'; data: Record<string, never> }
  | TaskEvent;

export interface RunningTurn {
  sessionId: string;
  /** A background turn's prompt, when the adapter wrote one (Codex reports finished background work in it). */
  prompt?: string;
  /** Ends after exactly one turn.finished. */
  events: AsyncIterable<AdapterEvent>;
}

export interface SessionListener {
  /** A turn the harness started by itself, when background work finished. */
  backgroundTurn(run: RunningTurn): void;
  /** A task event, or a background sub-agent's tool event, while no turn runs. */
  taskEvent(ev: TaskEvent | ToolEvent): void;
}

export interface Adapter {
  readonly kind: HarnessKind;
  listen(listener: SessionListener): void;
  /**
   * Starts a turn in the live session, opening one (or resuming the session in a new process) when needed.
   * Rejects with ResumeError if an existing session cannot be reopened.
   */
  startTurn(input: TurnInput): Promise<RunningTurn>;
  /** The harness can take a prompt into a running turn. */
  readonly steers: boolean;
  /**
   * Hands a prompt to the running turn. Resolves `joined` once the harness took it into the turn running then (the
   * one it was handed to, or a turn the harness started by itself after that one ended), or a RunningTurn when the
   * harness ran the prompt as a turn of its own. Rejects when no turn runs or the session ends before either.
   */
  steer(prompt: string): Promise<'joined' | RunningTurn>;
  /**
   * Interrupts the running turn, whose stream then ends with turn.finished `interrupted`, and ends the live
   * session with its background work. Idempotent.
   */
  stop(): Promise<void>;
  /** Live background tasks in the session. */
  backgroundTasks(): number;
  /**
   * Stops one background task; its task.finished follows with status `stopped`. Resolves false when the session has
   * no such task (it already ended); rejects when the harness cannot stop that task on its own.
   */
  stopTask(id: string): Promise<boolean>;
  /** Checks a session can be resumed without running a model turn. Resolves null if fine, else a reason. */
  precheck(sessionId: string): Promise<string | null>;
  /** Ends the live session and its background work; the next turn resumes it in a new process. */
  restart(): Promise<void>;
  close(): Promise<void>;
}

export class ResumeError extends Error {}

/** A minimal single-consumer async queue. */
export class EventQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private waiter: (() => void) | null = null;
  private ended = false;

  push(item: T): void {
    if (this.ended) return;
    this.items.push(item);
    this.wake();
  }

  end(): void {
    this.ended = true;
    this.wake();
  }

  get isEnded(): boolean {
    return this.ended;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    for (;;) {
      const item = this.items.shift();
      if (item !== undefined) {
        yield item;
        continue;
      }
      if (this.ended) return;
      await new Promise<void>((resolve) => (this.waiter = resolve));
    }
  }

  private wake(): void {
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }
}

/** Keeps the last `max` characters of a stream for diagnostics. */
export class Tail {
  private text = '';
  constructor(private readonly max = 4000) {}
  add(chunk: string): void {
    this.text = (this.text + chunk).slice(-this.max);
  }
  toString(): string {
    return this.text;
  }
}
