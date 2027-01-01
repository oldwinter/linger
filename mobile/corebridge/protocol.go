// Package corebridge provides a coarse-grained, JSON-enveloped facade over
// mobile/internal/state and its pure-Go domain services so native mobile shells
// (Android Jetpack Compose via JNI, iOS SwiftUI via C interop) share one core
// with zero MyGo UI dependencies.
package corebridge

import (
	"encoding/json"
	"net/http"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/companion"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/helpers"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/updater"
)

// SchemaVersion is embedded in every bridge envelope for mixed-build diagnostics.
const SchemaVersion = 1

// HostBridge is implemented by the native mobile shell (Android Kotlin via JNI
// or iOS Swift via C function pointers). All methods must be thread-safe and
// must never block on the UI main thread.
type HostBridge interface {
	// OnEvent receives asynchronous fire-and-forget JSON notifications from Go
	// (e.g. snapshot.changed, nav.replace, theme.changed, locale.changed, haptics.changed).
	OnEvent(eventJSON []byte)

	// CallHost executes a synchronous host capability call on a background Go goroutine.
	// Request:  {"v":1,"op":"secrets.get","args":{"key":"..."}}
	// Response: {"v":1,"ok":true,"data":{...}} or {"v":1,"ok":false,"code":"NotFound","message":"..."}
	CallHost(reqJSON []byte) (respJSON []byte, err error)
}

// StartConfig configures Runtime initialization passed to Start(cfgJSON, host).
type StartConfig struct {
	V              int    `json:"v,omitempty"`
	DataDir        string `json:"data_dir,omitempty"`
	CacheDir       string `json:"cache_dir,omitempty"`
	AppVersion     string `json:"app_version,omitempty"`
	VersionCode    int64  `json:"version_code,omitempty"`
	Platform       string `json:"platform,omitempty"` // "android" | "ios" | "desktop"
	DeviceName     string `json:"device_name,omitempty"`
	Locale         string `json:"locale,omitempty"`
	IsDark         bool   `json:"is_dark,omitempty"`
	AutoConnect    bool   `json:"auto_connect,omitempty"`
	StartDiscovery bool   `json:"start_discovery,omitempty"`
	UseHostPrefs   bool   `json:"use_host_prefs,omitempty"`
	DemoMode       bool   `json:"demo_mode,omitempty"`
}

// StartOptions supplies optional Go-side overrides for embedding or tests.
type StartOptions struct {
	CacheOpener          cache.Opener
	CoalesceWindow       time.Duration
	PushHTTPClient       *http.Client
	TerminalPollInterval time.Duration
}

// ActionRequest is the JSON envelope passed to Runtime.Dispatch.
type ActionRequest struct {
	WorkspaceScope      string          `json:"workspace_scope,omitempty"`
	WorkspaceGeneration uint64          `json:"workspace_generation,omitempty"`
	V                   int             `json:"v,omitempty"`
	ID                  string          `json:"id,omitempty"`
	Type                string          `json:"type"`
	Payload             json.RawMessage `json:"payload,omitempty"`
}

// ActionResponse is the JSON envelope returned by Runtime.Dispatch.
type ActionResponse struct {
	V       int    `json:"v"`
	ID      string `json:"id,omitempty"`
	OK      bool   `json:"ok"`
	Rev     uint64 `json:"rev"`
	Code    string `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
	Data    any    `json:"data,omitempty"`
}

// SnapshotRequest selects one or more read-only projection scopes.
// Supported scopes: "core", "hosts", "discovered", "rooms", "room:<id>" (or "room"
// with room_id), "run:<id>" (or "run" with run_id), "live", "work", "library",
// "helpers", "settings", "diagnostics". An empty Scopes slice defaults to ["core"].
type SnapshotRequest struct {
	WorkspaceScope      string   `json:"workspace_scope,omitempty"`
	WorkspaceGeneration uint64   `json:"workspace_generation,omitempty"`
	V                   int      `json:"v,omitempty"`
	Scopes              []string `json:"scopes,omitempty"`
	RoomID              string   `json:"room_id,omitempty"`
	RunID               string   `json:"run_id,omitempty"`
	SinceRev            uint64   `json:"since_rev,omitempty"`
}

// SnapshotResponse is the JSON envelope returned by Runtime.Snapshot.
type SnapshotResponse struct {
	V         int            `json:"v"`
	OK        bool           `json:"ok"`
	Rev       uint64         `json:"rev"`
	Unchanged bool           `json:"unchanged,omitempty"`
	Code      string         `json:"code,omitempty"`
	Message   string         `json:"message,omitempty"`
	Data      map[string]any `json:"data,omitempty"`
}

// EventEnvelope is emitted asynchronously through HostBridge.OnEvent.
type EventEnvelope struct {
	V     int      `json:"v"`
	Type  string   `json:"type"`
	Rev   uint64   `json:"rev"`
	Dirty []string `json:"dirty,omitempty"`
	Data  any      `json:"data,omitempty"`
}

// HostCallRequest is emitted synchronously through HostBridge.CallHost.
type HostCallRequest struct {
	V    int            `json:"v"`
	Op   string         `json:"op"`
	Args map[string]any `json:"args,omitempty"`
}

// HostCallResponse is expected back from HostBridge.CallHost.
type HostCallResponse struct {
	V       int             `json:"v,omitempty"`
	OK      bool            `json:"ok"`
	Code    string          `json:"code,omitempty"`
	Message string          `json:"message,omitempty"`
	Data    json.RawMessage `json:"data,omitempty"`
}

// CoreScopeDTO is the lightweight global status projection ("core" scope).
type CoreScopeDTO struct {
	WorkspaceScope        string                           `json:"workspace_scope,omitempty"`
	WorkspaceGeneration   uint64                           `json:"workspace_generation,omitempty"`
	WorkspaceVerified     bool                             `json:"workspace_verified"`
	DemoMode              bool                             `json:"demo_mode"`
	ActiveTab             int                              `json:"active_tab"`
	ActiveHost            *config.HostProfile              `json:"active_host,omitempty"`
	Prefs                 config.AppPreferences            `json:"prefs"`
	ActiveLocale          string                           `json:"active_locale"`
	SystemDark            bool                             `json:"system_dark"`
	Phase                 state.ConnectionPhase            `json:"phase"`
	SSEState              realtime.StreamState             `json:"sse_state"`
	Online                bool                             `json:"online"`
	Suspended             bool                             `json:"suspended"`
	BiometricLocked       bool                             `json:"biometric_locked"`
	RTTMs                 int                              `json:"rtt_ms"`
	ActiveVia             string                           `json:"active_via,omitempty"`
	ActiveRouteTier       string                           `json:"active_route_tier,omitempty"`
	ActiveEndpoint        string                           `json:"active_endpoint,omitempty"`
	RelayEncrypted        bool                             `json:"relay_encrypted"`
	RelayHost             string                           `json:"relay_host,omitempty"`
	StaticPublicKeyPinned bool                             `json:"static_public_key_pinned"`
	SPKIPinned            bool                             `json:"spki_pinned"`
	RouteDiagnostics      *relaytransport.RouteDiagnostics `json:"route_diagnostics,omitempty"`
	RelayPendingCode      string                           `json:"relay_pending_code,omitempty"`
	TenantID              string                           `json:"tenant_id,omitempty"`
	Identity              *api.CurrentIdentity             `json:"identity,omitempty"`
	Tenants               []api.Tenant                     `json:"tenants,omitempty"`
	NeedsYouAvailable     bool                             `json:"needs_you_available"`
	NeedsYouCounts        api.NeedsYouInboxCounts          `json:"needs_you_counts"`
	PendingDecisionCnt    int                              `json:"pending_decision_count"`
	BlockedTerminalCnt    int                              `json:"blocked_terminal_count"`
	UnreadRoomTotal       int64                            `json:"unread_room_total"`
	OfflineViewingCache   bool                             `json:"offline_viewing_cache"`
	StatusMessage         string                           `json:"status_message,omitempty"`
	TransientError        string                           `json:"transient_error,omitempty"`
	PendingPairURI        string                           `json:"pending_pair_uri,omitempty"`
	PendingDeepLink       string                           `json:"pending_deep_link,omitempty"`
	LastHeartbeat         *time.Time                       `json:"last_heartbeat,omitempty"`
	ComposerReturnSends   bool                             `json:"composer_return_sends"`
}

// PendingDecisionDTO mirrors state.PendingDecisionItem with stable snake_case JSON tags.
type PendingDecisionDTO struct {
	RoomID         string                           `json:"room_id"`
	RoomName       string                           `json:"room_name"`
	RoomKind       string                           `json:"room_kind"`
	ParentRoomID   *string                          `json:"parent_room_id,omitempty"`
	AlterEgoTaskID *string                          `json:"alter_ego_task_id,omitempty"`
	MessageID      string                           `json:"message_id"`
	Card           api.DecisionRequestedMessageCard `json:"card"`
	CreatedAt      time.Time                        `json:"created_at"`
	Snoozed        bool                             `json:"snoozed"`
	SnoozedUntil   *time.Time                       `json:"snoozed_until,omitempty"`
}

// RoomsScopeDTO is returned for scope "rooms".
type RoomsScopeDTO struct {
	Rooms              []api.RoomListItem                 `json:"rooms"`
	Organization       config.RoomSidebarOrganization     `json:"organization"`
	WorkingRoomIDs     map[string]bool                    `json:"working_room_ids"`
	RunningTasksByRoom map[string][]api.TenantRunningTask `json:"running_tasks_by_room,omitempty"`
	PendingDecisions   []PendingDecisionDTO               `json:"pending_decisions,omitempty"`
	ActorAvatars       map[string]ResolvedAvatar          `json:"actor_avatars"`
}

// RoomDetailScopeDTO is returned for scope "room:<id>" or "room".
type RoomDetailScopeDTO struct {
	RoomID                string                    `json:"room_id"`
	Room                  *api.RoomListItem         `json:"room,omitempty"`
	Messages              []api.Message             `json:"messages"`
	HasMore               bool                      `json:"has_more"`
	Draft                 string                    `json:"draft"`
	DraftReplyToID        string                    `json:"draft_reply_to_id,omitempty"`
	DraftTargetComputerID string                    `json:"draft_target_computer_id,omitempty"`
	RetractedMessageIDs   []string                  `json:"retracted_message_ids,omitempty"`
	RunStatuses           []api.RoomRunStatus       `json:"run_statuses,omitempty"`
	RunningTasks          []api.TenantRunningTask   `json:"running_tasks,omitempty"`
	ActorAvatars          map[string]ResolvedAvatar `json:"actor_avatars"`
}

// RetractedMessageEventDTO is emitted via EventEnvelope ("message.retracted")
// whenever one or more messages in a room are withdrawn, hidden, or deleted.
type RetractedMessageEventDTO struct {
	WorkspaceScope       string   `json:"workspace_scope,omitempty"`
	WorkspaceGeneration  uint64   `json:"workspace_generation"`
	RoomID               string   `json:"room_id"`
	MessageIDs           []string `json:"message_ids"`
	DraftCleared         bool     `json:"draft_cleared"`
	DraftText            string   `json:"draft_text"`
	DraftReplyToID       string   `json:"draft_reply_to_id,omitempty"`
	DraftReplyCleared    bool     `json:"draft_reply_cleared"`
	OutboxUpdatedCount   int      `json:"outbox_updated_count"`
	OutboxDroppedCount   int      `json:"outbox_dropped_count"`
	PinsRemovedCount     int      `json:"pins_removed_count"`
	TimelineRemovedCount int      `json:"timeline_removed_count"`
	CacheScrubError      string   `json:"cache_scrub_error,omitempty"`
}

// EdgeStreamEventDTO is emitted via EventEnvelope ("edge.stream") during
// incremental on-device offline emergency streaming.
type EdgeStreamEventDTO struct {
	StreamID            string                    `json:"stream_id"`
	WorkspaceScope      string                    `json:"workspace_scope,omitempty"`
	WorkspaceGeneration uint64                    `json:"workspace_generation"`
	Seq                 uint64                    `json:"seq"`
	Phase               state.EdgeStreamPhase     `json:"phase"`
	Delta               string                    `json:"delta,omitempty"`
	AccumulatedChars    int                       `json:"accumulated_chars"`
	Done                bool                      `json:"done"`
	EngineKind          edgemodel.BackendKind     `json:"engine_kind,omitempty"`
	Provider            string                    `json:"provider,omitempty"`
	ModelID             string                    `json:"model_id,omitempty"`
	FallbackUsed        bool                      `json:"fallback_used"`
	Grounded            bool                      `json:"grounded,omitempty"`
	Citations           []edgemodel.GroundingItem `json:"citations,omitempty"`
	HandoffMarkdown     string                    `json:"handoff_markdown,omitempty"`
	LatencyMs           int64                     `json:"latency_ms,omitempty"`
	ErrorCode           string                    `json:"error_code,omitempty"`
	ErrorMessage        string                    `json:"error_message,omitempty"`
}

// RunScopeDTO is returned for scope "run:<id>" or "run".
type RunScopeDTO struct {
	RunID  string                        `json:"run_id"`
	Events []api.ParsedPresentationEvent `json:"events"`
}

// LiveScopeDTO is returned for scope "live".
type LiveScopeDTO struct {
	ActiveRuns        []api.RoomRunStatus                  `json:"active_runs"`
	RunningTasks      []api.TenantRunningTask              `json:"running_tasks"`
	PendingDecisions  []PendingDecisionDTO                 `json:"pending_decisions"`
	SnoozedDecisions  []PendingDecisionDTO                 `json:"snoozed_decisions,omitempty"`
	BlockedTerminals  []api.NeedsYouInboxHerdrTerminalItem `json:"blocked_terminals"`
	SnoozedTerminals  []api.NeedsYouInboxHerdrTerminalItem `json:"snoozed_terminals,omitempty"`
	WaitingWorkItems  []api.NeedsYouInboxWorkItemEntry     `json:"waiting_work_items,omitempty"`
	SnoozedWorkItems  []api.NeedsYouInboxWorkItemEntry     `json:"snoozed_work_items,omitempty"`
	Computers         []api.LocalComputer                  `json:"computers"`
	LocalModels       *api.LocalModelsView                 `json:"local_models,omitempty"`
	ModelSource       *api.ModelSourceView                 `json:"model_source,omitempty"`
	ActorAvatars      map[string]ResolvedAvatar            `json:"actor_avatars"`
	NeedsYouAvailable bool                                 `json:"needs_you_available"`
	NeedsYouCounts    api.NeedsYouInboxCounts              `json:"needs_you_counts"`
}

// WorkScopeDTO is returned for scope "work".
type WorkScopeDTO struct {
	WorkItems   []api.WorkItem   `json:"work_items"`
	Routines    []api.Routine    `json:"routines"`
	PocketNotes []api.PocketNote `json:"pocket_notes"`
}

// LibraryScopeDTO is returned for scope "library".
type LibraryScopeDTO struct {
	Documents         []api.Document                                 `json:"documents"`
	Actors            []api.Actor                                    `json:"actors"`
	Agents            []api.TenantAgent                              `json:"agents"`
	AgentAvailability map[string]api.TenantAgentAvailabilitySnapshot `json:"agent_availability,omitempty"`
	SkillManifests    []api.SkillManifest                            `json:"skill_manifests"`
	ActorAvatars      map[string]ResolvedAvatar                      `json:"actor_avatars"`
}

// HelpersScopeDTO is returned for scope "helpers" and helpers.list.
type HelpersScopeDTO struct {
	Helpers         []helpers.Helper          `json:"helpers"`
	RecoveredDrafts []helpers.RecoveredDraft  `json:"recovered_drafts"`
	ActorAvatars    map[string]ResolvedAvatar `json:"actor_avatars"`
	Offline         bool                      `json:"offline"`
	HostID          string                    `json:"host_id,omitempty"`
	TenantID        string                    `json:"tenant_id,omitempty"`
}

// SettingsScopeDTO is returned for scope "settings".
type SettingsScopeDTO struct {
	Prefs                config.AppPreferences            `json:"prefs"`
	ActiveLocale         string                           `json:"active_locale"`
	Hosts                []config.HostProfile             `json:"hosts"`
	ActiveHost           *config.HostProfile              `json:"active_host,omitempty"`
	CompanionStatus      *api.CompanionStatus             `json:"companion_status,omitempty"`
	CompanionCloudStatus *companion.ReadOnlySummary       `json:"companion_cloud_status,omitempty"`
	CompanionHealth      *api.CompanionHealth             `json:"companion_health,omitempty"`
	CompanionDevices     []api.CompanionDevice            `json:"companion_devices,omitempty"`
	RouteDiagnostics     *relaytransport.RouteDiagnostics `json:"route_diagnostics,omitempty"`
	PushStatus           pushbridge.Status                `json:"push_status"`
	EdgeStatus           edgemodel.EngineStatus           `json:"edge_status"`
	CacheStats           cache.CacheStats                 `json:"cache_stats"`
	Update               updater.Snapshot                 `json:"update"`
	PendingHandoffs      int                              `json:"pending_handoffs"`
	PendingQuickAsks     int                              `json:"pending_quick_asks"`
	LiveHandoff          *pushbridge.LiveHandoffState     `json:"live_handoff,omitempty"`
}

// DiscoveredHostDTO mirrors discovery.DiscoveredHost with stable snake_case JSON tags.
type DiscoveredHostDTO struct {
	InstanceName    string    `json:"instance_name"`
	HostID          string    `json:"host_id"`
	Name            string    `json:"name"`
	Host            string    `json:"host"`
	Port            int       `json:"port"`
	ProtocolVersion int       `json:"protocol_version"`
	TLS             bool      `json:"tls"`
	TLSFingerprint  string    `json:"tls_fingerprint,omitempty"`
	PairingOpen     bool      `json:"pairing_open"`
	BaseURL         string    `json:"base_url"`
	LastSeen        time.Time `json:"last_seen"`
}

// DiagnosticsScopeDTO is returned for scope "diagnostics".
type DiagnosticsScopeDTO struct {
	Text             string                           `json:"text"`
	StreamCursors    map[string]int64                 `json:"stream_cursors,omitempty"`
	HostProbes       map[string]HostProbeDTO          `json:"host_probes,omitempty"`
	CacheStats       cache.CacheStats                 `json:"cache_stats"`
	Discovered       []DiscoveredHostDTO              `json:"discovered,omitempty"`
	RouteDiagnostics *relaytransport.RouteDiagnostics `json:"route_diagnostics,omitempty"`
}

// HostProbeDTO mirrors state.HostProbeResult with snake_case tags.
type HostProbeDTO struct {
	HostID    string    `json:"host_id"`
	Reachable bool      `json:"reachable"`
	Via       string    `json:"via,omitempty"`
	RTTMs     int       `json:"rtt_ms"`
	Error     string    `json:"error,omitempty"`
	CheckedAt time.Time `json:"checked_at"`
}

// PairProbeDTO mirrors api.TOFUProbeResult with stable snake_case JSON tags so
// native shells can show the observed TLS fingerprint before PIN pairing.
type PairProbeDTO struct {
	ProtocolVersion     int    `json:"protocol_version"`
	HostID              string `json:"host_id"`
	HostName            string `json:"host_name"`
	DesktopVersion      string `json:"desktop_version"`
	PairingOpen         bool   `json:"pairing_open"`
	TLS                 bool   `json:"tls"`
	TLSFingerprint      string `json:"tls_fingerprint,omitempty"`
	ObservedFingerprint string `json:"observed_fingerprint,omitempty"`
	ShortCode           string `json:"short_code,omitempty"`
	RTTMs               int64  `json:"rtt_ms"`
}

// VoicePreparedSessionDTO is returned by voice.prepareSession for native
// livekit-android / livekit-client-swift media dial.
type VoicePreparedSessionDTO struct {
	Allowed         bool      `json:"allowed"`
	PolicyReason    string    `json:"policy_reason,omitempty"`
	FallbackPurpose string    `json:"fallback_purpose,omitempty"`
	SessionID       string    `json:"session_id,omitempty"`
	RoomID          string    `json:"room_id"`
	Purpose         string    `json:"purpose"`
	Endpoint        string    `json:"endpoint,omitempty"`
	Token           string    `json:"token,omitempty"`
	Generation      int64     `json:"generation,omitempty"`
	ExpiresAt       time.Time `json:"expires_at,omitempty"`
	ReplyTrackName  string    `json:"reply_track_name"`
	DataTopic       string    `json:"data_topic"`
	Demo            bool      `json:"demo,omitempty"`
}

// QRDecodeResultDTO is returned by qr.decodeGray and qr.decodeImage.
type QRDecodeResultDTO struct {
	Found                 bool   `json:"found"`
	Text                  string `json:"text,omitempty"`
	IsPairingURI          bool   `json:"is_pairing_uri"`
	Mode                  string `json:"mode,omitempty"` // "companion" | "relay" when IsPairingURI is true
	Kind                  string `json:"kind,omitempty"` // validated deeplink kind when recognized
	HostName              string `json:"host_name,omitempty"`
	RelayCount            int    `json:"relay_count,omitempty"`
	StaticPublicKeyPinned bool   `json:"static_public_key_pinned,omitempty"`
	SPKIPinned            bool   `json:"spki_pinned,omitempty"`
	Error                 string `json:"error,omitempty"` // validation detail when a non-pairing QR is decoded
}
