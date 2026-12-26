// Package transcript implements the native Go 7-engine coding-assistant
// transcript engine v2, byte-offset paging, 350ms SSE streaming, SHA-256
// incremental checkpoints, remote mirroring, and content-addressed ImageStore.
package transcript

import "time"

// Canonical engine names supported by Transcript v2.
const (
	AgentClaude   = "claude"
	AgentCodex    = "codex"
	AgentPi       = "pi"
	AgentOMP      = "omp"
	AgentAgy      = "agy"
	AgentOpenCode = "opencode"
	AgentGrok     = "grok"
)

// Canonical item kinds matching contracts/openapi/components/herdr-core.yaml.
const (
	KindUser      = "user"
	KindAssistant = "assistant"
	KindThinking  = "thinking"
	KindTool      = "tool"
	KindNotice    = "notice"
	KindTeammate  = "teammate"
	KindRecap     = "recap"
)

// Canonical SSE event types emitted by Stream.
const (
	StreamEventItems          = "items"
	StreamEventTodos          = "todos"
	StreamEventQueued         = "queued"
	StreamEventSettings       = "settings"
	StreamEventSubagents      = "subagents"
	StreamEventSessionChanged = "session_changed"
	StreamEventTick           = "tick"
)

// TerminalContext carries the terminal metadata required for session
// discovery and multi-instance disambiguation without importing herdrcore.
type TerminalContext struct {
	Address       string
	Cwd           string
	Argv          []string
	PID           uint32
	CreatedMS     uint64
	ForegroundPID int32
	ForegroundCwd string
	ForegroundCmd string
	ForegroundArg []string
	StatusApp     string
	StatusState   string
	Labels        map[string]string
}

// PageOptions controls byte-offset pagination on ReadConversation and ReadSubagent.
type PageOptions struct {
	Before       *int64
	Since        *int64
	Limit        int
	ImageURLBase string
}

// ConversationPage is the canonical v2 paginated transcript response.
type ConversationPage struct {
	Supported        bool              `json:"supported"`
	Agent            string            `json:"agent,omitempty"`
	SessionID        string            `json:"session_id,omitempty"`
	Start            int64             `json:"start"`
	End              int64             `json:"end"`
	HasMore          bool              `json:"has_more"`
	Items            []Item            `json:"items"`
	Todos            []TodoItem        `json:"todos,omitempty"`
	Queued           []QueuedMessage   `json:"queued,omitempty"`
	Settings         *SessionSettings  `json:"settings,omitempty"`
	PendingSubagents []PendingSubagent `json:"pending_subagents,omitempty"`

	// Internal diagnostics (never serialized on the wire).
	SourcePath        string `json:"-"`
	HasPendingAskUser bool   `json:"-"`
	AskUserQuestion   string `json:"-"`
	HasActiveGoal     bool   `json:"-"`
}

// Item is one canonical entry in a coding-assistant conversation timeline.
type Item struct {
	ID        string     `json:"id"`
	Kind      string     `json:"kind"`
	Time      string     `json:"time,omitempty"`
	Text      string     `json:"text"`
	Queued    bool       `json:"queued,omitempty"`
	Streaming bool       `json:"streaming,omitempty"`
	Images    []ImageRef `json:"images,omitempty"`
	Tool      *ToolCall  `json:"tool,omitempty"`

	// ByteOffset is a paging cursor within the source record. IDs still
	// refer to the physical record start and the content block number.
	ByteOffset int64 `json:"-"`
	ByteEnd    int64 `json:"-"`
}

// ImageRef points to a content-addressed image served from ImageStore.
type ImageRef struct {
	Name string `json:"name"`
	URL  string `json:"url"`
	MIME string `json:"mime"`
}

// ToolCall holds normalized tool invocation and result fields.
type ToolCall struct {
	updatedAt  int64
	ID         string         `json:"id"`
	Name       string         `json:"name"`
	Summary    string         `json:"summary,omitempty"`
	Input      map[string]any `json:"input,omitempty"`
	Result     string         `json:"result,omitempty"`
	IsError    bool           `json:"is_error,omitempty"`
	Done       bool           `json:"done"`
	Background bool           `json:"background,omitempty"`
	Diff       string         `json:"diff,omitempty"`
	SubagentID string         `json:"subagent_id,omitempty"`
}

// TodoItem represents one task or checklist item tracked by a coding agent.
type TodoItem struct {
	Content    string `json:"content"`
	Status     string `json:"status"`
	ActiveForm string `json:"active_form,omitempty"`
}

// QueuedMessage represents a user message queued behind an active turn.
type QueuedMessage struct {
	ID   string `json:"id"`
	Text string `json:"text"`
}

// SessionSettings holds normalized model and execution configuration observed
// in a coding-assistant transcript.
type SessionSettings struct {
	Model          string `json:"model,omitempty"`
	Effort         string `json:"effort,omitempty"`
	PermissionMode string `json:"permission_mode,omitempty"`
	ContextTokens  int64  `json:"context_tokens,omitempty"`
	GitBranch      string `json:"git_branch,omitempty"`
}

// PendingSubagent tracks a spawned child agent and whether it is still running.
type PendingSubagent struct {
	ToolID  string `json:"tool_id"`
	Role    string `json:"role,omitempty"`
	Running bool   `json:"running"`

	// Internal resolution fields (never serialized on the wire).
	ConversationID string `json:"-"`
	TranscriptPath string `json:"-"`
}

// StreamEvent is one ordered SSE event produced by Stream.
type StreamEvent struct {
	Type string
	Data any
}

// LaunchMetadata records launch-time session binding (particularly for pi,
// which rewrites process.title and hides argv from OS process tables).
type LaunchMetadata struct {
	Address    string
	Agent      string
	SessionID  string
	Cwd        string
	PID        int32
	CreatedMS  uint64
	RecordedAt time.Time
}
