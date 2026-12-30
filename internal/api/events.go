package api

import (
	"encoding/json"
	"strings"
	"time"
)

const EventVersion = 1

// Event.Seq is the agent computer's journal sequence (0 for events the Controller makes); Session and Turn are
// empty for events outside a turn.
type Event struct {
	V int `json:"v"`
	// AgentComputer is empty on fleet.changed and service.phase.
	AgentComputer string          `json:"agentComputer,omitempty"`
	Session       string          `json:"session"`
	Turn          string          `json:"turn"`
	Seq           int64           `json:"seq"`
	TS            time.Time       `json:"ts"`
	Type          EventType       `json:"type"`
	Data          json.RawMessage `json:"data,omitempty"`
}

type EventType string

const (
	EventTurnStarted           EventType = "turn.started"
	EventTextDelta             EventType = "text.delta"
	EventToolStarted           EventType = "tool.started"
	EventToolFinished          EventType = "tool.finished"
	EventPermission            EventType = "permission"
	EventDiagnostic            EventType = "diagnostic"
	EventTurnFinished          EventType = "turn.finished"
	EventSessionChanged        EventType = "session.changed"
	EventResumeFailed          EventType = "resume.failed"
	EventLifecycle             EventType = "lifecycle"
	EventHarnessRestarted      EventType = "harness.restarted"
	EventTurnDispatched        EventType = "turn.dispatched"
	EventContinuationAbandoned EventType = "continuation.abandoned"
	EventTurnRefused           EventType = "turn.refused"
	EventInboxDiscarded        EventType = "inbox.discarded"
	EventEgressDenied          EventType = "egress.denied"
	EventTaskStarted           EventType = "task.started"
	EventTaskFinished          EventType = "task.finished"
	// EventTurnSteered: the harness took a Batch into the running Turn (inbox.duringTurn: steer).
	EventTurnSteered EventType = "turn.steered"
	// EventDiskUsage: home drive use crossed 90% upwards (level high) or fell back under 80% (level normal).
	EventDiskUsage EventType = "disk.usage"

	// Made by the Controller, on GET /v1/events only.
	EventFleetChanged EventType = "fleet.changed"
	EventPhase        EventType = "agent_computer.phase"
	// EventInboxChanged carries the inbox's InboxSummary.
	EventInboxChanged EventType = "inbox.changed"
	// EventServicePhase has no agentComputer: the Service is named in its data.
	EventServicePhase EventType = "service.phase"
)

const (
	DiskHigh   = "high"
	DiskNormal = "normal"
)

// DiskUsage is the home drive as the agent sees it; space reserved for root counts in neither.
type DiskUsage struct {
	UsedBytes  int64 `json:"usedBytes"`
	TotalBytes int64 `json:"totalBytes"`
}

type DiskUsageData struct {
	Level string `json:"level"`
	DiskUsage
}

// EgressDeniedData: the egress proxy refused a connection.
type EgressDeniedData struct {
	Host   string `json:"host"`
	Port   int    `json:"port"`
	Reason string `json:"reason,omitempty"`
}

// FleetChangedData: the Fleet's version moved; Names are what the write changed.
type FleetChangedData struct {
	Version int64    `json:"version"`
	By      string   `json:"by"`
	Names   []string `json:"names"`
}

// PhaseData: an agent computer's phase changed.
type PhaseData struct {
	Phase   Phase    `json:"phase"`
	Error   *Failure `json:"error,omitempty"`
	Waiting *Waiting `json:"waiting,omitempty"`
}

// ServicePhaseData: a Service's phase, health or restart count changed.
type ServicePhaseData struct {
	Service  string   `json:"service"`
	Phase    Phase    `json:"phase"`
	Health   string   `json:"health,omitempty"`
	Restarts int      `json:"restarts"`
	Error    *Failure `json:"error,omitempty"`
	Waiting  *Waiting `json:"waiting,omitempty"`
}

// SSEGap is sent instead of events when Last-Event-ID is unknown or ahead of
// the journal.
const SSEGap = "gap"

// SSEHead is sent once after the journal replay: everything up to
// HeadData.Seq has been sent, and what follows is live.
const SSEHead = "head"

// SSEStatus tells the reader computerd's status changed in a way no journal event records (a full disk): read it
// again.
const SSEStatus = "status"

type HeadData struct {
	Seq int64 `json:"seq"`
}

// The Data payloads below mirror computerd/src/computer.ts and its adapters;
// unknown fields are ignored.

type TurnStartedData struct {
	Harness Harness `json:"harness"` // kind and version
	Model   string  `json:"model,omitempty"`
	Resumed bool    `json:"resumed"`
	Prompt  string  `json:"prompt"`
	Cwd     string  `json:"cwd"`
	// RequestID is a Batch id, a continuation id or a client's id.
	RequestID    string     `json:"requestId,omitempty"`
	Inbox        *TurnInbox `json:"inbox,omitempty"`
	Continuation string     `json:"continuation,omitempty"`
	// Reason is TurnReasonBackground for a Turn the harness started by itself; such a Turn carries no Messages.
	Reason string `json:"reason,omitempty"`
}

// TurnReasonBackground: background work (a sub-agent, a shell) ended and the harness started a Turn by itself.
const TurnReasonBackground = "background"

// TaskData: background work the harness keeps running after the Turn that started it.
type TaskData struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"` // the harness's own: local_agent, local_bash, shell, …
	Description string `json:"description"`
	// ToolUseID is the tool call that started the task (Claude Code only), as in tool.started's id.
	ToolUseID string `json:"toolUseId,omitempty"`
	// Status is on task.finished: TaskCompleted, TaskFailed, TaskStopped or TaskKilled.
	Status string `json:"status,omitempty"`
	// Summary is on task.finished when the harness reported one (Claude Code only).
	Summary string `json:"summary,omitempty"`
	// Result is on task.finished of a sub-agent: its last text, truncated to 2000 characters (Claude Code only).
	Result string `json:"result,omitempty"`
	// TimeLimit is on task.finished when a12s stopped the task at its time limit: the limit, in seconds.
	TimeLimit int64 `json:"timeLimit,omitempty"`
	// Lost is on task.finished when the harness or the agent computer went down while the task ran, unasked.
	Lost bool `json:"lost,omitempty"`
	// Usage is on task.finished of a sub-agent when the harness reported it (Claude Code only).
	Usage *TaskUsage `json:"usage,omitempty"`
}

type TaskUsage struct {
	Tokens     int64 `json:"tokens"`
	ToolUses   int64 `json:"toolUses"`
	DurationMs int64 `json:"durationMs"`
}

const (
	TaskCompleted = "completed"
	TaskFailed    = "failed"
	TaskStopped   = "stopped"
	// TaskKilled: the session ended (stop, sleep, restart, a new session) while the task ran.
	TaskKilled = "killed"
)

// TurnInbox is copied by computerd into turn.started so a client can find
// the turn that carries its Message.
type TurnInbox struct {
	Batch        string         `json:"batch"`
	PendingAfter int            `json:"pendingAfter"`
	Messages     []TurnInboxMsg `json:"messages"`
}

// TurnSteeredData is the Batch a running Turn took in; Messages are listed as in turn.started.
type TurnSteeredData struct {
	RequestID string    `json:"requestId"`
	Inbox     TurnInbox `json:"inbox"`
}

type TurnInboxMsg struct {
	ID         string    `json:"id"`
	Seq        int64     `json:"seq"`
	Sender     string    `json:"sender"`
	Via        string    `json:"via"`
	CreatedAt  time.Time `json:"createdAt"`
	Bytes      int64     `json:"bytes"`
	Key        string    `json:"key,omitempty"`
	Superseded *int64    `json:"superseded,omitempty"`
	// Steered is set in a stored Turn on a Message that joined it while it ran.
	Steered bool `json:"steered,omitempty"`
}

type TurnSummary struct {
	TurnID       string `json:"turnId"`
	RequestID    string `json:"requestId"`
	Dispatched   bool   `json:"dispatched"`
	ResumeFailed bool   `json:"resumeFailed"`
	Finished     string `json:"finished,omitempty"` // "" while running
	Error        string `json:"error,omitempty"`
	Session      string `json:"session,omitempty"`
}

type TextDeltaData struct {
	Text string `json:"text"`
}

const (
	TurnCompleted   = "completed"
	TurnFailed      = "failed"
	TurnInterrupted = "interrupted"
)

// TurnFinishedData.Usage is the harness's own usage object, or null; Tokens is the same, normalized.
type TurnFinishedData struct {
	Status string          `json:"status"`
	Usage  json.RawMessage `json:"usage"`
	Tokens *Tokens         `json:"tokens,omitempty"`
	Error  string          `json:"error,omitempty"`
}

// Tokens is a Turn's token usage for every harness. Input excludes cached input.
type Tokens struct {
	Input      int64 `json:"input"`
	Output     int64 `json:"output"`
	CacheRead  int64 `json:"cacheRead"`
	CacheWrite int64 `json:"cacheWrite"`
}

// Turn is a finished Turn folded from its events: GET /v1/agent-computers/{c}/turns, and what the SDKs' turns()
// yields.
type Turn struct {
	AgentComputer string         `json:"agentComputer"`
	ID            string         `json:"id"`
	Session       string         `json:"session"`
	Status        string         `json:"status"`
	Reason        string         `json:"reason,omitempty"` // TurnReasonBackground for a Turn the harness started by itself
	Text          string         `json:"text"`
	Error         string         `json:"error,omitempty"`
	Messages      []TurnInboxMsg `json:"messages"`
	Tools         []ToolCall     `json:"tools"`
	// Usage is the harness's own, Tokens the normalized one.
	Usage      json.RawMessage `json:"usage"`
	Tokens     *Tokens         `json:"tokens,omitempty"`
	StartedAt  *time.Time      `json:"startedAt,omitempty"`
	FinishedAt time.Time       `json:"finishedAt"`
}

type ToolCall struct {
	ID      string          `json:"id"`
	Name    string          `json:"name"`
	Input   json.RawMessage `json:"input,omitempty"`
	Output  json.RawMessage `json:"output,omitempty"`
	IsError bool            `json:"isError,omitempty"`
}

type TurnsResponse struct {
	Turns []Turn `json:"turns"`
}

// DiagnosticData is also the body of computerd's POST /v1/diagnostics, which
// journals it with source "controller".
type DiagnosticData struct {
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
	Source  string          `json:"source,omitempty"`
}

const (
	ResumeAtWake    = "wake"
	ResumeAtPrompt  = "prompt"
	ResumeAtRestart = "restart"
)

type ResumeFailedData struct {
	SessionID string `json:"sessionId"`
	Reason    string `json:"reason"`
	At        string `json:"at"` // ResumeAtWake, ResumeAtPrompt or ResumeAtRestart
}

type ComputerdStatus struct {
	Phase                string  `json:"phase"`
	Session              string  `json:"session,omitempty"`
	ActiveTurn           string  `json:"activeTurn,omitempty"`
	Harness              Harness `json:"harness"`
	CredentialGeneration int64   `json:"credentialGeneration"`
	ResumePending        bool    `json:"resumePending,omitempty"`
	// Continuation is owed by computerd; the Controller runs it at the next
	// idle boundary.
	Continuation string      `json:"continuation,omitempty"`
	Background   *Background `json:"background,omitempty"`
	// SteerTurn is the running Turn that can take a Batch now; empty when none can, or the harness cannot.
	SteerTurn string `json:"steerTurn,omitempty"`
	// Disk is nil when computerd can't read it.
	Disk *DiskUsage `json:"disk,omitempty"`
}

// ComputerdDiskFull is computerd's phase while its journal can't be written for lack of space.
const ComputerdDiskFull = "disk-full"

// TurnInboxRequest is computerd's POST /v1/turns/{turn}/inbox: a Batch for the running Turn.
type TurnInboxRequest struct {
	RequestID string     `json:"requestId"`
	Prompt    string     `json:"prompt"`
	Inbox     *TurnInbox `json:"inbox"`
	// LookupOnly returns a known request's outcome or refuses the requestId, never handing anything over.
	LookupOnly bool `json:"lookupOnly,omitempty"`
}

// TurnInboxReply: Outcome is InboxPending until the harness took the Batch into TurnID (InboxJoined: the Turn the
// request named, or one the harness started by itself after it ended), ran it as StartedTurn (InboxStarted), or
// never received it (InboxMissed, with Reason).
type TurnInboxReply struct {
	RequestID   string `json:"requestId"`
	TurnID      string `json:"turnId"`
	Outcome     string `json:"outcome"`
	StartedTurn string `json:"startedTurn,omitempty"`
	Reason      string `json:"reason,omitempty"`
}

const (
	InboxPending = "pending"
	InboxJoined  = "joined"
	InboxStarted = "started"
	InboxMissed  = "missed"
)

// StopResponse is POST /v1/agent-computers/{c}/stop: the Turns it stopped and how many background tasks it ended.
type StopResponse struct {
	Turns      []string `json:"turns"`
	Background int      `json:"background"`
}

// Background is the work the harness session keeps running between Turns.
type Background struct {
	Tasks int              `json:"tasks"`
	Items []BackgroundTask `json:"items,omitempty"`
}

// ShortDuration renders 2h0m0s as 2h and 1h30m0s as 1h30m.
func ShortDuration(d time.Duration) string {
	s := d.Round(time.Second).String()
	if strings.HasSuffix(s, "m0s") {
		s = strings.TrimSuffix(s, "0s")
	}
	if strings.HasSuffix(s, "h0m") {
		s = strings.TrimSuffix(s, "0m")
	}
	return s
}

// BackgroundTask is one running background task and when a12s stops it.
type BackgroundTask struct {
	ID          string    `json:"id"`
	Kind        string    `json:"kind"`
	Description string    `json:"description"`
	StartedAt   time.Time `json:"startedAt"`
	// Deadline is 2 hours after StartedAt unless the agent asked for more with its background_tasks tool.
	Deadline time.Time `json:"deadline"`
	// ToolUseID is the tool call that started the task, as on its task.started; a detached process has none.
	ToolUseID string `json:"toolUseId,omitempty"`
}
