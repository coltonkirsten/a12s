// JSON types of the a12s Controller API. They mirror internal/api in the a12s repo; the JSON is the stable contract.

export type Phase =
  | "Provisioning"
  | "Starting"
  | "Ready"
  | "Busy"
  | "Stopping"
  | "Asleep"
  | "Error"
  | "Unhealthy";

export interface Failure {
  reason: string;
  retryable: boolean;
}

/** Credentials an agent computer or Service waits for, in Provisioning; it starts by itself once they are set. */
export interface Waiting {
  credentials: string[];
  /** The commands that set them, e.g. "a12s creds set dbname". */
  fix: string;
}

export interface Harness {
  kind: string;
  version: string;
  model?: string;
}

export interface AgentComputerSpec {
  harness?: { kind: "claude-code" | "codex" | (string & {}); version?: string; model?: string };
  image?: string;
  instructions?: string;
  /** File contents by path, written into the agent computer's home. */
  files?: Record<string, string>;
  /** Harness skills by name, each its files by path inside the skill folder (SKILL.md required). */
  skills?: Record<string, Record<string, string>>;
  /** `disk`: the home drive's size where the driver has one (GCE); it only ever grows. */
  resources?: { cpu?: string | number; memory?: string | number; disk?: string | number };
  /** Credential names, added to the defaults' list; their values come from `a12s creds set` or the credentials API. */
  credentials?: string[];
  egress?: { allow?: string[] };
  /** `seccomp` is the profile JSON itself. */
  security?: { seccomp?: Record<string, unknown> };
  /**
   * Host folders mounted at /home/agent/<name>, by name; owner only. `host` is an absolute path on the machine
   * running a12s; `keep` paths (like node_modules) stay inside a12s, on a drive each, never in the host folder.
   */
  attach?: Record<string, { host: string; readOnly?: boolean; keep?: string[] }>;
  inbox?: { maxMessages?: number; maxBytes?: string };
  power?: { sleepAfterIdle?: string; wakeOnMessage?: { from: string[]; maxWakesPerHour?: number }; compactBeforeSleep?: { minTokens: number } };
  uses?: Array<string | { name: string; mcp?: boolean }>;
  grants?: { send?: string[] };
}

/** A JSON merge patch of T: a key set to null is deleted. */
export type MergePatch<T> = { [K in keyof T]?: T[K] | null };

/** A Fleet as written: the defaults and each agent computer before the defaults are merged in. */
export interface FleetSpec {
  apiVersion: string;
  kind: string;
  metadata: { name: string };
  defaults?: AgentComputerSpec;
  agent_computers: Record<string, AgentComputerSpec>;
  services?: Record<string, Record<string, unknown>>;
  /** Where the Controller reads a credential's value itself, by credential name. */
  credentials?: Record<string, CredentialSource>;
}

/** Where the Controller reads a credential's value. Exactly one field is set. */
export interface CredentialSource {
  /** A Secret Manager secret, `projects/<project>/secrets/<name>`: its latest version, read with the Controller VM's service account. */
  gcpSecret?: string;
}

export interface Change {
  op: "create" | "update" | "remove" | (string & {});
  kind: "agentComputer" | "service" | (string & {});
  name: string;
  /** "idle" for an update that waits for a busy agent computer's next idle boundary. */
  when: "now" | "idle" | (string & {});
  /** The top-level spec fields that differ, for an update. */
  fields?: string[];
  /** Every leaf that differs, for an update, with its value before and after (absent where the field is). */
  diff?: FieldDiff[];
}

/** One leaf of a spec that differs: `path` is dotted field names ("grants.send"); lists and values are leaves. */
export interface FieldDiff {
  path: string;
  before?: unknown;
  after?: unknown;
}

export interface FleetResponse {
  version: number;
  fleet: FleetSpec | null;
}

export interface AgentComputerData {
  name: string;
  /** As written. */
  spec: AgentComputerSpec;
  /** With the Fleet's defaults merged in. */
  effective: AgentComputerSpec;
  status: ComputerStatus;
}

export interface AgentComputersResponse {
  agentComputers: AgentComputerData[];
}

export interface PutFleetRequest {
  fleet: FleetSpec;
  /** Credential values by name, base64-encoded (Go []byte). */
  credentials?: Record<string, string>;
}

export interface ServiceChanges {
  created: string[] | null;
  updated: string[] | null;
  removed: string[] | null;
}

export interface PutFleetResponse {
  /** The Fleet's version after the write; unchanged by a dry run or a write that changed nothing. */
  version: number;
  dryRun?: boolean;
  changes: Change[];
  created: string[] | null;
  updated: string[] | null;
  staged: string[] | null;
  removed: string[] | null;
  errors?: Record<string, string>;
  warnings?: string[];
  services: ServiceChanges;
  /** The written agent computer, after a PUT or PATCH of one. */
  agentComputer?: AgentComputerData;
  /** The written Service, after a PUT or PATCH of one. */
  service?: ServiceStatus;
}

export interface LimitValue {
  value: number;
  source: string;
}

export interface InboxSummary {
  computer: string;
  held: boolean;
  holdReason?: string;
  diagnostic?: string;
  pending: number;
  claimed: number;
  limits: { maxMessages: LimitValue; maxBytes: LimitValue };
  usage: { messages: number; bytes: number };
  overLimit: boolean;
  ended24h: { expired: number; replaced: number; withdrawn: number; discarded: number };
  orphaned?: boolean;
  sessionOverride?: string;
}

export interface PowerStatus {
  sleepAfterIdle?: string;
  wakeOnMessage?: string[];
  maxWakesPerHour?: number;
  autoWake: string;
  reason?: string;
  fix?: string;
  wakesLastHour: number;
  nextWakeAt?: string;
  idleSince?: string;
  sleptBy?: string;
  sleptAt?: string;
}

export interface ComputerStatus {
  name: string;
  phase: Phase;
  error?: Failure;
  waiting?: Waiting;
  resumePending?: boolean;
  session?: string;
  activeTurn?: string;
  harness: Harness;
  image: string;
  /** The Fleet's security.seccomp path, when the Computer runs with a custom seccomp profile. */
  seccomp?: string;
  /** The cloud principal it acts as (a GCE service account with per-computer identity), for your app to grant access to. */
  identity?: string;
  generation: number;
  stagedGeneration?: number;
  credentialGeneration?: number;
  egressMode?: string;
  warnings?: string[];
  inbox?: InboxSummary;
  power?: PowerStatus;
  /** Set while the harness session runs background work (sub-agents, shells) between Turns; it is not idle then. */
  background?: { tasks: number; items?: BackgroundTask[] };
}

/** A running background task and when a12s stops it: 2 hours after it started unless the agent asked for more. */
export interface BackgroundTask {
  id: string;
  kind: string;
  description: string;
  startedAt: string;
  deadline: string;
  /** The tool call that started the task, as on its `task.started`; a detached process has none. */
  toolUseId?: string;
}

export interface DriveRow {
  name: string;
  kind: "home" | "state" | "keep";
  computer?: string;
  /** Where a keep drive is mounted, e.g. /home/agent/project/node_modules. */
  path?: string;
  service?: string;
  /** A quantity such as "10Gi". */
  size?: string;
  attachedTo?: string[];
  orphaned?: boolean;
}

export interface ServiceStatus {
  name: string;
  phase: Phase;
  error?: Failure;
  waiting?: Waiting;
  image: string;
  pin?: string;
  /** The host the proxy dials an external Service at; it has no image or pin then. */
  external?: string;
  generation: number;
  restarts: number;
  health?: string;
  healthSince?: string;
  send?: string[];
  uses?: string[];
  usedBy?: string[];
  ports?: string[];
  stateDrive?: string;
  egressMode?: string;
  warnings?: string[];
  /** The Service as written in the Fleet. */
  spec?: Record<string, unknown>;
}

export interface StatusResponse {
  fleet: string;
  agentComputers: ComputerStatus[];
  orphanedDrives?: DriveRow[];
  warnings?: string[];
  orphanedInboxes?: InboxSummary[];
  services?: ServiceStatus[];
}

export type MessageState =
  | "pending"
  | "claimed"
  | "delivered"
  | "discarded"
  | "withdrawn"
  | "expired"
  | "replaced";

export interface EnqueueRequest {
  body: string;
  /** Free-form sender label; the authenticated principal is recorded separately as `via`. */
  sender?: string;
  metadata?: Record<string, string>;
  fresh?: boolean;
  /** Set by the client on every send: a request repeated with the same key returns the original Message. */
  idempotencyKey?: string;
  /** Seconds; 0 means now or never. */
  expires?: number;
  replaceKey?: string;
}

/** What send() takes: the client sets the idempotencyKey itself. */
export type SendRequest = Omit<EnqueueRequest, "idempotencyKey">;

export interface EnqueueResponse {
  id: string;
  seq: number;
  createdAt: string;
  expiresAt: string | null;
  state: MessageState;
  position: number;
  phase?: Phase;
  replaced?: string;
  batch?: string;
  turn?: string;
  outcome?: string;
}

export interface Message {
  id: string;
  computer: string;
  seq: number;
  sender: string;
  via: string;
  createdAt: string;
  body?: string;
  metadata?: Record<string, string>;
  fresh: boolean;
  expiresAt: string | null;
  replaceKey?: string;
  superseded: number;
  replacedBy?: string;
  state: MessageState;
  batch?: string;
  turn?: string;
  attempts: number;
  bytes: number;
  endedAt?: string;
}

export interface InboxListResponse extends InboxSummary {
  messages: Message[];
}

export interface InboxListOptions {
  /** A Message state, or "all". Default: pending and claimed. */
  state?: MessageState | "all";
  bodies?: boolean;
  after?: number;
}

/** The fields every event has. `seq` is the agent computer's journal position (0 for the Controller's own events). */
export interface EventEnvelope {
  v: number;
  /** The agent computer it is about; absent on `fleet.changed` and `service.phase`. */
  agentComputer?: string;
  session: string;
  /** The Turn it belongs to; "" for events outside a Turn. */
  turn: string;
  seq: number;
  ts: string;
  type: string;
  data?: unknown;
}

type Ev<T extends string, D> = Omit<EventEnvelope, "type" | "data"> & { type: T; data: D };

/** One Message a Turn carries, as listed in its `turn.started` or `turn.steered` event. */
export interface TurnInboxMessage {
  id: string;
  seq: number;
  /** The sender's own label (unverified). */
  sender: string;
  /** Who really sent it: `local`, `token:<name>`, `service:<name>` or `computer:<name>`. */
  via: string;
  createdAt: string;
  bytes: number;
  key?: string;
  superseded?: number;
  /** In a finished Turn: the Message joined the Turn while it ran (`inbox.duringTurn: steer`). */
  steered?: boolean;
}

export interface TurnInbox {
  batch: string;
  pendingAfter: number;
  messages: TurnInboxMessage[];
}

export interface TurnSteeredData {
  requestId: string;
  /** The Messages that joined the Turn. */
  inbox: TurnInbox;
}

export interface TurnStartedData {
  harness: Harness;
  model?: string;
  resumed: boolean;
  /** The prompt as the harness received it (an inbox Batch is rendered with its frame). */
  prompt: string;
  cwd: string;
  requestId?: string;
  /** The Messages this Turn delivers. Absent for a continuation after `restart_harness` and a background Turn. */
  inbox?: TurnInbox;
  continuation?: string;
  /** "background": the harness started this Turn by itself when background work ended. */
  reason?: string;
}

/** Background work (a sub-agent, a shell) the harness keeps running after the Turn that started it. */
export interface TaskData {
  id: string;
  /** The harness's own kind: local_agent, local_bash, shell, … */
  kind: string;
  description: string;
  /** The tool call that started it (Claude Code only): the `id` of its tool.started. */
  toolUseId?: string;
  /** On task.finished. "killed": the session ended (stop, sleep, restart, a new session) while it ran. */
  status?: "completed" | "failed" | "stopped" | "killed";
  /** On task.finished, when the harness reported one (Claude Code only). */
  summary?: string;
  /** On task.finished of a sub-agent: its last text, truncated to 2000 characters (Claude Code only). */
  result?: string;
  /** On task.finished when a12s stopped the task at its time limit: the limit, in seconds. */
  timeLimit?: number;
  /** On task.finished when the harness or the agent computer went down while the task ran, unasked. */
  lost?: boolean;
  /** On task.finished of a sub-agent when the harness reported it (Claude Code only). */
  usage?: { tokens: number; toolUses: number; durationMs: number };
}

/** POST /v1/agent-computers/{name}/stop: the Turns it stopped and how many background tasks it ended. */
export interface StopResponse {
  turns: string[];
  background: number;
}

export interface TurnFinishedData {
  status: "completed" | "failed" | "interrupted";
  /** The harness's own usage object (tokens, cost), or null. */
  usage: unknown;
  /** The same usage, normalized across harnesses, when the harness reported it. */
  tokens?: TokenUsage;
  /** Claude Code's fast mode for the Turn, when the CLI reported it. `usage.speed` says how the Turn ran. */
  fastMode?: FastMode;
  /** Claude Code: the model ids that answered the agent's own calls in the Turn, in order. */
  models?: string[];
  /** Claude Code: each response a model refused, and the model that re-ran it when there was a fallback. */
  refusals?: Refusal[];
  error?: string;
}

/**
 * `scope` "session": the agent's own response fell back, and a12s sets the configured model back when the Turn ends.
 * "local": one sub-agent's response did.
 */
export interface Refusal {
  model: string;
  category: string | null;
  fallbackModel?: string;
  scope?: "session" | "local";
}

/** `state` is "on", "off" or "cooldown"; `disabledReason` (e.g. "extra_usage_disabled") says why it is not on. */
export interface FastMode {
  state: string;
  disabledReason?: string;
}

/** A Turn's token usage, the same for every harness. `input` excludes cached input. */
export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** The egress proxy refused a connection. */
export interface EgressDeniedData {
  host: string;
  port: number;
  reason?: string;
}

/** The Fleet's version moved; `names` are the agent computers and Services the write changed. */
export interface FleetChangedData {
  version: number;
  /** Who wrote it. */
  by: string;
  names: string[];
}

export interface PhaseData {
  phase: Phase;
  error?: Failure;
  waiting?: Waiting;
}

/** A Service's phase, health or restart count changed. */
export interface ServicePhaseData {
  service: string;
  phase: Phase;
  /** "ok", or why the last health check failed. */
  health?: string;
  restarts: number;
  error?: Failure;
  waiting?: Waiting;
}

export interface ToolStartedData {
  id: string;
  /** MCP tools are named `mcp__<server>__<tool>`, e.g. `mcp__a12s__send`. */
  name: string;
  input?: unknown;
  /** A sub-agent's call (Claude Code only): the id of the tool call that started the sub-agent. Absent for the agent's own calls. */
  parent?: string;
}

export interface ToolFinishedData {
  id: string;
  name: string;
  isError: boolean;
  output?: unknown;
  /** As on tool.started. */
  parent?: string;
}

export interface DiagnosticData {
  message: string;
  data?: unknown;
  source?: string;
}

export interface ResumeFailedData {
  sessionId: string;
  reason: string;
  at: string;
}

/** The data of a `gap` event: the events after `after` were lost. */
export interface GapData {
  /** The cursor the stream asked to resume after, if any. */
  after?: number;
  /** The Controller's last journal seq when it answered, if it said. */
  head?: number;
  lastEventId?: string;
}

export type TurnStartedEvent = Ev<"turn.started", TurnStartedData>;
export type TurnDispatchedEvent = Ev<"turn.dispatched", Record<string, never>>;
/** The harness took a Batch into the running Turn (`inbox.duringTurn: steer`). */
export type TurnSteeredEvent = Ev<"turn.steered", TurnSteeredData>;
export type TextDeltaEvent = Ev<"text.delta", { text: string }>;
/** Claude Code only: the model started writing a tool call of the agent's own; its tool.started, with the same `id`, follows once the input is complete. */
export type ToolComposingEvent = Ev<"tool.composing", { id: string; name: string }>;
/** Claude Code only: the model started a thinking block of the agent's own. */
export type ThinkingEvent = Ev<"thinking", Record<string, never>>;
export type ToolStartedEvent = Ev<"tool.started", ToolStartedData>;
export type ToolFinishedEvent = Ev<"tool.finished", ToolFinishedData>;
export type PermissionEvent = Ev<"permission", { decision: "allow" | "deny"; kind: string; tool?: string; detail?: unknown }>;
export type DiagnosticEvent = Ev<"diagnostic", DiagnosticData>;
export type TurnFinishedEvent = Ev<"turn.finished", TurnFinishedData>;
/** `to` is null when the session ended with no successor: its harness was switched, so the next Turn starts a new one. */
export type SessionChangedEvent = Ev<"session.changed", { from: string | null; to: string | null; reason?: string }>;
export type ResumeFailedEvent = Ev<"resume.failed", ResumeFailedData>;
export type LifecycleEvent = Ev<"lifecycle", { phase: string; [k: string]: unknown }>;
export type HarnessRestartedEvent = Ev<"harness.restarted", Record<string, unknown>>;
export type ContinuationAbandonedEvent = Ev<"continuation.abandoned", { continuation: string; reason: string; cancelled?: boolean }>;
export type TurnRefusedEvent = Ev<"turn.refused", { requestId: string }>;
/** A Message that ended without delivery (cleared, withdrawn, expired, replaced), body included. */
export type InboxDiscardedEvent = Ev<"inbox.discarded", Record<string, unknown>>;
export type EgressDeniedEvent = Ev<"egress.denied", EgressDeniedData>;
/** Home drive use crossed 90% (`high`) or fell back under 80% (`normal`); a12s tells the agent at `high`. */
export type DiskUsageEvent = Ev<"disk.usage", { level: "high" | "normal"; usedBytes: number; totalBytes: number }>;
export type TaskStartedEvent = Ev<"task.started", TaskData>;
export type TaskFinishedEvent = Ev<"task.finished", TaskData>;
/** Made by the Controller, on the fleet-wide stream only. */
export type FleetChangedEvent = Ev<"fleet.changed", FleetChangedData>;
/** Made by the Controller, on the fleet-wide stream only. */
export type PhaseEvent = Ev<"agent_computer.phase", PhaseData>;
/** Made by the Controller, on the fleet-wide stream only, after any change to the agent computer's inbox (a burst is one event). */
export type InboxChangedEvent = Ev<"inbox.changed", InboxSummary>;
/** Made by the Controller, on the fleet-wide stream only; `agentComputer` is empty, the Service is in `data`. */
export type ServicePhaseEvent = Ev<"service.phase", ServicePhaseData>;
/** Made by the SDK, never journaled: the stream could not resume from its cursor and events were lost. */
export type GapEvent = Ev<"gap", GapData>;

/** One event of an agent computer's journal, or the Controller's own on the fleet-wide stream. Narrow on `type` to get typed `data`. */
export type A12sEvent =
  | TurnStartedEvent
  | TurnDispatchedEvent
  | TurnSteeredEvent
  | TextDeltaEvent
  | ToolComposingEvent
  | ThinkingEvent
  | ToolStartedEvent
  | ToolFinishedEvent
  | PermissionEvent
  | DiagnosticEvent
  | TurnFinishedEvent
  | SessionChangedEvent
  | ResumeFailedEvent
  | LifecycleEvent
  | HarnessRestartedEvent
  | ContinuationAbandonedEvent
  | TurnRefusedEvent
  | InboxDiscardedEvent
  | EgressDeniedEvent
  | DiskUsageEvent
  | TaskStartedEvent
  | TaskFinishedEvent
  | FleetChangedEvent
  | PhaseEvent
  | InboxChangedEvent
  | ServicePhaseEvent
  | GapEvent;

export type EventType = A12sEvent["type"];

/** One tool call in a Turn. A `send` to another Computer is `mcp__a12s__send` with `input.body`. */
export interface ToolCall {
  id: string;
  name: string;
  input?: unknown;
  output?: unknown;
  isError: boolean;
}

/** A finished Turn: what `turns()` yields and `wait()` returns. */
export interface Turn {
  agentComputer: string;
  /** The Turn id. */
  id: string;
  session: string;
  status: TurnFinishedData["status"];
  /** "background": the harness started this Turn by itself when background work ended; it delivered no Messages. */
  reason?: string;
  /** Everything the agent said in the Turn, concatenated. */
  text: string;
  error?: string;
  /** The Messages it delivered (who sent what): empty for a continuation, or if the stream joined mid-Turn. */
  messages: TurnInboxMessage[];
  /** The tools it called, in order, with their input and output: what it `send`s to other Computers is here. */
  tools: ToolCall[];
  usage: unknown;
  tokens?: TokenUsage;
  startedAt?: string;
  finishedAt: string;
}

/** Past Turns, newest first, as GET /v1/agent-computers/{name}/turns sends them. */
export interface TurnsResponse {
  turns: Array<Omit<Turn, "computer" | "tools"> & { tools: Array<Omit<ToolCall, "isError"> & { isError?: boolean }> }>;
}

export interface ApiErrorBody {
  code: string;
  message: string;
  fix?: string;
  details?: Record<string, string>;
}

export type TokenAction = "send" | "inbox" | "status" | "events" | "power" | "stop" | "drives";

/** Either `prefix`, or `actions` on `computers` (agent computer names, or "*"). */
export interface TokenRequest {
  name: string;
  actions?: TokenAction[];
  computers?: string[];
  /**
   * Every power over agent computers, Services and credentials whose names start with it but seccomp and attach;
   * none outside.
   */
  prefix?: string;
}

/** A credential's name, whether it has a value, and who uses it. */
export interface CredentialInfo {
  name: string;
  set: boolean;
  usedBy?: string[];
  /** When the value last changed (RFC 3339); absent if unknown. */
  updatedAt?: string;
  /** Where the Controller reads the value, from the Fleet's `credentials`. */
  source?: CredentialSource;
  /** The source's version the value came from. */
  sourceVersion?: string;
  /** Why the last read of the source failed. The value in use stays, unless the source has none. */
  sourceError?: string;
}

export interface CredentialsResponse {
  credentials: CredentialInfo[];
}

export interface Token {
  name: string;
  actions: string[];
  computers: string[];
  prefix?: string;
  createdAt: string;
  /** When it last authenticated (RFC 3339, recorded at most once a minute); absent if never. */
  lastUsedAt?: string;
  secret?: string;
}
