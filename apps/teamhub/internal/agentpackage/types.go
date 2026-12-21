// Package agentpackage implements declarative .linger-agent.zip and full-machine
// bundle export/import (Schema v1.0, v1.1, and v2.0), secret scanning with
// redacted context and auto-redaction, optional Argon2id + AES-256-GCM personal
// backup encryption, safe archive validation, and smart cross-device import.
package agentpackage

import (
	"encoding/json"
	"errors"
	"time"
)

const (
	// SchemaVersionV1 identifies the original v1.0 declarative .linger-agent.zip manifest.
	SchemaVersionV1 = "1.0"
	// SchemaVersionV11 identifies the v1.1 blind-box preview manifest.
	SchemaVersionV11 = "1.1"
	// SchemaVersionV2 identifies the v2.0 cross-device migration and bundle manifest.
	SchemaVersionV2 = "2.0"
	// SchemaVersion is the declarative manifest schema version emitted on export.
	SchemaVersion = SchemaVersionV2

	// PackageKind identifies a single declarative Linger Agent archive.
	PackageKind = "linger-agent"
	// BundlePackageKind identifies a multi-Agent / full-machine migration archive.
	BundlePackageKind = "linger-agent-bundle"

	// ArchiveExtension is the standard filename suffix for exported single-Agent packages.
	ArchiveExtension = ".linger-agent.zip"
	// BundleArchiveExtension is the standard filename suffix for exported multi-Agent bundles.
	BundleArchiveExtension = ".linger-bundle.zip"

	// ManifestFilename is the archive path for single-Agent package metadata.
	ManifestFilename = "manifest.json"
	// BundleManifestFilename is the archive path for multi-Agent bundle metadata.
	BundleManifestFilename = "bundle.json"
	// SoulFilename is the archive path for the Agent's instructions/SOUL prompt.
	SoulFilename = "SOUL.md"
	// MemoryFilename is the archive path for the Agent's primary curated memory.
	MemoryFilename = "MEMORY.md"
	// MemoryStateFilename is the v2.0 archive path for summary, session summaries, journals, and retired entries.
	MemoryStateFilename = "memory_state.json"
	// SchedulesFilename is the legacy v1.0/v1.1 archive path for disabled-by-default schedules.
	SchedulesFilename = "schedules.json"
	// RoutinesFilename is the v2.0 archive path for scheduled and event-triggered Routines.
	RoutinesFilename = "routines.json"
	// LookAroundFilename is the v2.0 archive path for proactive Look Around configuration.
	LookAroundFilename = "look_around.json"
	// MCPServersFilename is the archive path for non-secret MCP server descriptors.
	MCPServersFilename = "mcp_servers.json"
	// IntegrationsChecklistFilename is the v2.0 archive path for stripped integration templates.
	IntegrationsChecklistFilename = "integrations_checklist.json"

	// WorkspacePersonalProfilePath is the bundle path for L1 Personal Profile and User Memory.
	WorkspacePersonalProfilePath = "workspace/personal_profile.json"
	// WorkspaceMyRulesPath is the bundle path for proactive My Rules guidelines.
	WorkspaceMyRulesPath = "workspace/my_rules.json"
	// WorkspaceAccountSettingsPath is the bundle path for non-secret account/workspace preferences.
	WorkspaceAccountSettingsPath = "workspace/account_settings.json"

	// ConflictPolicyRename automatically suffixes conflicting General Agent names.
	ConflictPolicyRename = "rename"
	// ConflictPolicySkip skips importing an Agent when a conflicting name already exists.
	ConflictPolicySkip = "skip"
	// ConflictPolicyOverwrite updates an existing matching General Agent in place while keeping its Room history.
	ConflictPolicyOverwrite = "overwrite"
	// ConflictPolicyMergeIntoAnotherMe merges an Another Me package into the target tenant's Another Me.
	ConflictPolicyMergeIntoAnotherMe = "merge_into_another_me"

	// WorkspaceMergeKeepExisting only restores a workspace module when the target has none.
	WorkspaceMergeKeepExisting = "keep_existing"
	// WorkspaceMergeMerge non-destructively merges imported workspace modules with target state.
	WorkspaceMergeMerge = "merge"
	// WorkspaceMergeReplace replaces target workspace modules with imported values.
	WorkspaceMergeReplace = "replace"

	// MaxAgentNameRunes bounds an Agent's display name.
	MaxAgentNameRunes = 120
	// MaxAgentDescriptionRunes bounds an Agent's short description.
	MaxAgentDescriptionRunes = 1000
	// MaxAgentTaglineRunes bounds an optional v1.1/v2.0 marketing/preview tagline.
	MaxAgentTaglineRunes = 140
	// MaxDemoPrompts bounds how many starter trial prompts a manifest may declare.
	MaxDemoPrompts = 3
	// MaxDemoPromptRunes bounds each starter trial prompt in a manifest.
	MaxDemoPromptRunes = 200
	// MaxSoulRunes bounds the length of SOUL.md instructions.
	MaxSoulRunes = 50000
	// MaxMemoryBytes bounds curated MEMORY.md and memory topic content.
	MaxMemoryBytes = 200000
	// MaxMemorySummaryBytes bounds the Agent memory summary index.
	MaxMemorySummaryBytes = 8000
	// MaxAvatarBinaryBytes bounds raw binary avatar images inside assets/avatar.*.
	MaxAvatarBinaryBytes = 128 * 1024
	// MaxClientPreferencesBytes bounds opaque client_preferences JSON objects.
	MaxClientPreferencesBytes = 64 * 1024
)

var (
	// ErrInvalidArchive reports malformed ZIP bytes or invalid package contents.
	ErrInvalidArchive = errors.New("agent package archive is invalid")
	// ErrArchiveTooLarge reports an archive exceeding compressed, uncompressed, or file limits.
	ErrArchiveTooLarge = errors.New("agent package archive exceeds safety limits")
	// ErrUnsupportedSchemaVersion reports an unknown or incompatible manifest schema version.
	ErrUnsupportedSchemaVersion = errors.New("agent package schema version is not supported")
	// ErrUnsafeArchivePath reports a zip-slip, symlink, sensitive filename, or unexpected path.
	ErrUnsafeArchivePath = errors.New("agent package contains an unsafe archive path")
	// ErrSecretBearingField reports a JSON field explicitly carrying credentials, headers, or secret env values.
	ErrSecretBearingField = errors.New("agent package contains a forbidden secret-bearing field")
	// ErrSecretBlocked reports that secret scanning detected credentials and refused the package.
	ErrSecretBlocked = errors.New("agent package blocked by secret scanner")
	// ErrPassphraseRequired reports an encrypted backup archive submitted without a passphrase.
	ErrPassphraseRequired = errors.New("a passphrase is required to decrypt this encrypted backup package")
	// ErrInvalidPassphrase reports a wrong passphrase or corrupted encrypted backup envelope.
	ErrInvalidPassphrase = errors.New("passphrase is invalid or encrypted backup package is corrupted")
	// ErrWeakPassphrase reports a passphrase that fails length or UTF-8 requirements.
	ErrWeakPassphrase = errors.New("passphrase does not meet minimum strength requirements")
	// ErrEncryptedPackageNotAllowed reports that an encrypted archive was passed to a plaintext-only endpoint such as sandbox preview chat.
	ErrEncryptedPackageNotAllowed = errors.New("encrypted backup packages are not allowed in sandbox preview chat")
	// ErrBundlePreviewNotSupported reports that a multi-Agent bundle was passed to single-Agent sandbox preview chat.
	ErrBundlePreviewNotSupported = errors.New("multi-agent migration bundles are not supported in sandbox preview chat")
	// ErrNotFound reports a missing Tenant or Agent.
	ErrNotFound = errors.New("agent was not found")
	// ErrForbidden reports that the caller is not the Agent's Sponsor.
	ErrForbidden = errors.New("only the Agent Sponsor can export this Agent package")
	// ErrRuntimeRequired reports that confirmed import needs a valid Local Computer runtime target.
	ErrRuntimeRequired = errors.New("a target computer, workspace, runtime, and model are required to import this Agent")
	// ErrPreviewTurnLimitReached reports that a stateless sandbox trial exceeded MaxPreviewUserTurns.
	ErrPreviewTurnLimitReached = errors.New("sandbox trial is limited to 3 user turns")
	// ErrInvalidPreviewMessage reports malformed preview conversation roles, ordering, or length.
	ErrInvalidPreviewMessage = errors.New("sandbox preview messages are invalid")
	// ErrPreviewModelUnavailable reports that the loopback inference endpoint could not respond.
	ErrPreviewModelUnavailable = errors.New("local sandbox preview model is unavailable")
	// ErrPreviewBusy reports that concurrent sandbox preview slots are saturated.
	ErrPreviewBusy = errors.New("sandbox preview inference is busy; retry shortly")
	// ErrPreviewRateLimited reports that a caller exceeded the per-user sandbox preview rate limit.
	ErrPreviewRateLimited = errors.New("sandbox preview rate limit exceeded; retry later")
	// ErrInvalidInferenceEndpoint reports a non-loopback or malformed local inference endpoint URL.
	ErrInvalidInferenceEndpoint = errors.New("local inference endpoint must be a loopback HTTP URL without credentials, query, or fragment")
)

// Limits bounds compressed size, decompressed size, entry count, and compression ratio.
type Limits struct {
	MaxArchiveBytes      int64
	MaxUncompressedBytes int64
	MaxFileBytes         int64
	MaxFiles             int
	MaxCompressionRatio  uint64
}

// DefaultLimits returns conservative archive extraction limits for single-Agent archives.
func DefaultLimits() Limits {
	return Limits{
		MaxArchiveBytes:      16 << 20, // 16 MiB compressed
		MaxUncompressedBytes: 32 << 20, // 32 MiB total decompressed
		MaxFileBytes:         2 << 20,  // 2 MiB per file
		MaxFiles:             256,
		MaxCompressionRatio:  100,
	}
}

// DefaultBundleLimits returns bounded extraction limits for multi-Agent full-machine bundles.
func DefaultBundleLimits() Limits {
	return Limits{
		MaxArchiveBytes:      48 << 20, // 48 MiB compressed
		MaxUncompressedBytes: 96 << 20, // 96 MiB total decompressed
		MaxFileBytes:         2 << 20,  // 2 MiB per file
		MaxFiles:             2048,
		MaxCompressionRatio:  100,
	}
}

// SupportedSchemaVersion reports whether version is accepted by this package parser.
// v1.0, v1.1, and v2.0 archives are all supported for full backward compatibility.
func SupportedSchemaVersion(version string) bool {
	return version == SchemaVersionV1 || version == SchemaVersionV11 || version == SchemaVersionV2
}

// Manifest is stored at manifest.json inside a single-Agent package (or agents/<slug>/manifest.json inside a bundle).
type Manifest struct {
	SchemaVersion      string           `json:"schema_version"`
	PackageKind        string           `json:"package_kind"`
	ExportedAt         time.Time        `json:"exported_at"`
	Agent              ManifestAgent    `json:"agent"`
	Includes           ManifestIncludes `json:"includes"`
	RequiredConnectors []string         `json:"required_connectors"`
	Stripped           []StrippedItem   `json:"stripped"`
	Redactions         []RedactionItem  `json:"redactions,omitempty"`
}

// ManifestAgent holds portable declarative metadata for the packaged Agent.
type ManifestAgent struct {
	Name                    string                    `json:"name"`
	Description             string                    `json:"description"`
	AgentType               string                    `json:"agent_type,omitempty"`
	VisibilityScope         string                    `json:"visibility_scope,omitempty"`
	InheritSharedMCPs       bool                      `json:"inherit_shared_mcps,omitempty"`
	FollowsAnotherMeRuntime bool                      `json:"follows_another_me_runtime,omitempty"`
	ReceivesAllMessages     bool                      `json:"receives_all_messages,omitempty"`
	Tagline                 string                    `json:"tagline,omitempty"`
	DemoPrompts             []string                  `json:"demo_prompts,omitempty"`
	AvatarKey               string                    `json:"avatar_key,omitempty"`
	AvatarFile              string                    `json:"avatar_file,omitempty"`
	SuggestedRuntime        *ManifestSuggestedRuntime `json:"suggested_runtime,omitempty"`
	SkillsMeta              []ManifestSkillMeta       `json:"skills_meta,omitempty"`
}

// ManifestSkillMeta records Skill binding state, config, schema, and content digest for exact restore and deduplication.
type ManifestSkillMeta struct {
	Name             string          `json:"name"`
	Enabled          bool            `json:"enabled"`
	BindingConfig    map[string]any  `json:"binding_config,omitempty"`
	SourceKind       string          `json:"source_kind,omitempty"`
	ManifestVersion  string          `json:"manifest_version,omitempty"`
	ConfigSchema     json.RawMessage `json:"config_schema,omitempty"`
	FrontmatterExtra json.RawMessage `json:"frontmatter_extra,omitempty"`
	SHA256           string          `json:"sha256,omitempty"`
}

// ManifestSuggestedRuntime records informational runtime hints used for smart target mapping on import.
type ManifestSuggestedRuntime struct {
	RuntimeType     string `json:"runtime_type,omitempty"`
	Model           string `json:"model,omitempty"`
	ReasoningEffort string `json:"reasoning_effort,omitempty"`
}

// ManifestIncludes summarizes which optional sections are packaged in the archive.
type ManifestIncludes struct {
	Memory                     bool     `json:"memory"`
	MemoryFiles                []string `json:"memory_files"`
	Skills                     []string `json:"skills"`
	SchedulesCount             int      `json:"schedules_count"`
	MCPServersCount            int      `json:"mcp_servers_count"`
	HasAvatarImage             bool     `json:"has_avatar_image,omitempty"`
	HasMemorySummary           bool     `json:"has_memory_summary,omitempty"`
	JournalMonths              []string `json:"journal_months,omitempty"`
	SessionSummariesCount      int      `json:"session_summaries_count,omitempty"`
	RetiredEntriesCount        int      `json:"retired_entries_count,omitempty"`
	RoutinesCount              int      `json:"routines_count,omitempty"`
	HasLookAround              bool     `json:"has_look_around,omitempty"`
	IntegrationsChecklistCount int      `json:"integrations_checklist_count,omitempty"`
}

// StrippedItem documents one sensitive or host-local item omitted for safety.
type StrippedItem struct {
	Kind   string `json:"kind"`
	Name   string `json:"name"`
	Reason string `json:"reason"`
}

// RedactionItem summarizes automatic secret redaction performed when redact_secrets=true.
type RedactionItem struct {
	File  string `json:"file"`
	Line  int    `json:"line"`
	Rule  string `json:"rule"`
	Count int    `json:"count"`
}

// AvatarAsset holds a validated custom avatar binary payload inside assets/avatar.{png,jpg,webp}.
type AvatarAsset struct {
	Path      string
	MediaType string
	Data      []byte
}

// MemoryJournalEntry represents one monthly work journal line persisted in memory_state.json.
type MemoryJournalEntry struct {
	MonthKey         string    `json:"month_key"`
	EntryLine        string    `json:"entry_line"`
	EntrySource      string    `json:"entry_source,omitempty"`
	EntryFingerprint string    `json:"entry_fingerprint,omitempty"`
	OccurredAt       time.Time `json:"occurred_at"`
}

// MemoryRetiredEntry represents one active 14-day anti-resurrection fingerprint in memory_state.json.
type MemoryRetiredEntry struct {
	NormalizedText string    `json:"normalized_text"`
	Fingerprint    string    `json:"fingerprint"`
	Reason         string    `json:"reason"`
	RetiredAt      time.Time `json:"retired_at"`
	ExpiresAt      time.Time `json:"expires_at"`
}

// MemoryState is stored at memory_state.json inside v2.0 archives.
type MemoryState struct {
	Summary        string                     `json:"summary,omitempty"`
	Sessions       map[string]json.RawMessage `json:"sessions,omitempty"`
	JournalEntries []MemoryJournalEntry       `json:"journal_entries,omitempty"`
	RetiredEntries []MemoryRetiredEntry       `json:"retired_entries,omitempty"`
}

// RoutineListenerMatch mirrors a non-secret event matcher for event-triggered Routines.
type RoutineListenerMatch struct {
	Kind    string `json:"kind,omitempty"`
	LabelID string `json:"label_id,omitempty"`
}

// RoutineListenerSpec represents one portable event listener trigger without host connection IDs.
type RoutineListenerSpec struct {
	Type                string                `json:"type"`
	Channel             string                `json:"channel,omitempty"`
	Match               *RoutineListenerMatch `json:"match,omitempty"`
	CalendarID          string                `json:"calendar_id,omitempty"`
	Events              []string              `json:"events,omitempty"`
	PollIntervalSeconds int                   `json:"poll_interval_seconds,omitempty"`
}

// RoutineEventRule represents one portable persistent event-listener match rule.
// Tenant-bound webhook endpoint IDs are stripped on export and never serialized.
type RoutineEventRule struct {
	Source             string   `json:"source"`
	Event              string   `json:"event"`
	In                 []string `json:"in,omitempty"`
	Subject            string   `json:"subject,omitempty"`
	Contains           string   `json:"contains,omitempty"`
	From               []string `json:"from,omitempty"`
	Except             []string `json:"except,omitempty"`
	Label              string   `json:"label,omitempty"`
	Project            string   `json:"project,omitempty"`
	NeedsWebhookRebind bool     `json:"needs_webhook_rebind,omitempty"`
	WebhookID          string   `json:"-"`
}

// ScheduleEntry represents one portable Routine stored in routines.json or legacy schedules.json.
// Enabled is always forced false on export and import so imported Agents never double-fire.
type ScheduleEntry struct {
	ID              string                `json:"id"`
	Name            string                `json:"name"`
	CadenceKind     string                `json:"cadence_kind,omitempty"`
	Timezone        string                `json:"timezone"`
	CronExpression  string                `json:"cron_expression,omitempty"`
	Hour            *int32                `json:"hour,omitempty"`
	Minute          *int32                `json:"minute,omitempty"`
	Weekdays        []string              `json:"weekdays,omitempty"`
	IntervalMinutes *int32                `json:"interval_minutes,omitempty"`
	RunAt           *time.Time            `json:"run_at,omitempty"`
	WaitEventSource string                `json:"wait_event_source,omitempty"`
	WaitEventKey    string                `json:"wait_event_key,omitempty"`
	WaitEventKinds  []string              `json:"wait_event_kinds,omitempty"`
	EventRules      []RoutineEventRule    `json:"event_rules,omitempty"`
	Trigger         []RoutineListenerSpec `json:"trigger,omitempty"`
	RoomScope       string                `json:"room_scope,omitempty"`
	SourceRoomName  string                `json:"source_room_name,omitempty"`
	Instruction     string                `json:"instruction"`
	ModelOverride   string                `json:"model_override,omitempty"`
	Enabled         bool                  `json:"enabled"`
	WasEnabled      bool                  `json:"was_enabled,omitempty"`
}

// RawScheduleInput describes an Agent Routine read from storage before sanitization.
type RawScheduleInput struct {
	ID              string
	Name            string
	CadenceKind     string
	Timezone        string
	CronExpression  string
	Hour            *int32
	Minute          *int32
	Weekdays        []string
	IntervalMinutes *int32
	RunAt           *time.Time
	WaitEventSource string
	WaitEventKey    string
	WaitEventKinds  []string
	EventRules      []RoutineEventRule
	Trigger         []RoutineListenerSpec
	RoomScope       string
	SourceRoomName  string
	Instruction     string
	ModelOverride   string
	Enabled         bool
	HasPrecheck     bool
}

// LookAroundConfig stores portable proactive Look Around sweep settings in look_around.json.
// Imported configurations are always disabled until explicitly enabled on the new device.
type LookAroundConfig struct {
	Enabled                  bool     `json:"enabled"`
	WasEnabled               bool     `json:"was_enabled,omitempty"`
	CadencePreset            string   `json:"cadence_preset"`
	IntervalHours            int32    `json:"interval_hours"`
	WeekdaysOnly             bool     `json:"weekdays_only"`
	ActiveHoursStart         int32    `json:"active_hours_start"`
	ActiveHoursEnd           int32    `json:"active_hours_end"`
	Timezone                 string   `json:"timezone"`
	MaxDurationSec           int32    `json:"max_duration_sec"`
	MaxActiveSuggestions     int32    `json:"max_active_suggestions"`
	FeaturedSuggestionsLimit int32    `json:"featured_suggestions_limit"`
	ScopeRepos               []string `json:"scope_repos,omitempty"`
	ScopeChannels            []string `json:"scope_channels,omitempty"`
}

// MCPServerDescriptor represents a non-secret MCP server declaration stored in mcp_servers.json.
type MCPServerDescriptor struct {
	Name               string   `json:"name"`
	Transport          string   `json:"transport"`
	URL                string   `json:"url,omitempty"`
	Locality           string   `json:"locality,omitempty"`
	Command            string   `json:"command,omitempty"`
	Args               []string `json:"args,omitempty"`
	AllowedTools       []string `json:"allowed_tools,omitempty"`
	Enabled            *bool    `json:"enabled,omitempty"`
	AuthRequired       bool     `json:"auth_required"`
	RequiredSecretKeys []string `json:"required_secret_keys,omitempty"`
	RequiredEnvKeys    []string `json:"required_env_keys,omitempty"`
}

// RawMCPServer describes an Agent or Tenant-shared MCP server before export sanitization.
type RawMCPServer struct {
	Name               string
	Transport          string
	URL                string
	Command            string
	Args               []string
	AllowedTools       []string
	Enabled            bool
	HasSecretHeaders   bool
	HasSecretEnv       bool
	RequiredSecretKeys []string
	RequiredEnvKeys    []string
}

// ExportedWebhookSpec preserves non-secret inbound webhook metadata for post-import recreation.
type ExportedWebhookSpec struct {
	Name             string         `json:"name"`
	Adapter          string         `json:"adapter"`
	Filters          map[string]any `json:"filters,omitempty"`
	RateLimitPerHour int32          `json:"rate_limit_per_hour,omitempty"`
	Enabled          bool           `json:"enabled"`
}

// ExportedExternalChannelBinding preserves non-secret external channel bridge metadata.
type ExportedExternalChannelBinding struct {
	Provider           string `json:"provider"`
	WorkspaceID        string `json:"workspace_id"`
	WorkspaceName      string `json:"workspace_name,omitempty"`
	ExternalBotHandle  string `json:"external_bot_handle,omitempty"`
	MirrorOwnerReplies bool   `json:"mirror_owner_replies"`
	Enabled            bool   `json:"enabled"`
}

// ExportedExternalAsker preserves non-secret "Who can ask" external allowlist entries.
type ExportedExternalAsker struct {
	Provider       string `json:"provider"`
	WorkspaceID    string `json:"workspace_id"`
	ExternalUserID string `json:"external_user_id"`
	DisplayName    string `json:"display_name,omitempty"`
}

// IntegrationsChecklist is stored at integrations_checklist.json in v2.0 archives.
type IntegrationsChecklist struct {
	OAuthConnectors         []string                         `json:"oauth_connectors,omitempty"`
	Webhooks                []ExportedWebhookSpec            `json:"webhooks,omitempty"`
	ExternalChannelBindings []ExportedExternalChannelBinding `json:"external_channel_bindings,omitempty"`
	ExternalAskers          []ExportedExternalAsker          `json:"external_askers,omitempty"`
}

// SkillEntry holds one Skill's portable file tree (rooted under skills/<Name>/) plus v2.0 metadata.
type SkillEntry struct {
	Name  string
	Files map[string][]byte
	Meta  *ManifestSkillMeta
}

// MemoryFile holds one curated topic memory file (memory/<topic>.md).
type MemoryFile struct {
	Path    string
	Content string
}

// ExportSource supplies all raw Agent data to BuildArchive.
type ExportSource struct {
	ExportedAt              time.Time
	Name                    string
	Description             string
	AgentType               string
	VisibilityScope         string
	InheritSharedMCPs       bool
	FollowsAnotherMeRuntime bool
	ReceivesAllMessages     bool
	Tagline                 string
	DemoPrompts             []string
	AvatarKey               string
	AvatarAsset             *AvatarAsset
	SuggestedRuntime        *ManifestSuggestedRuntime
	SoulMarkdown            string
	IncludeMemory           bool
	MemoryMarkdown          string
	MemoryState             *MemoryState
	MemoryFiles             []MemoryFile
	IncludeSkills           bool
	Skills                  []SkillEntry
	IncludeSchedules        bool
	Schedules               []RawScheduleInput
	IncludeLookAround       bool
	LookAround              *LookAroundConfig
	IncludeMCPServers       bool
	MCPServers              []RawMCPServer
	RequiredConnectors      []string
	StrippedWebhooks        []string
	Webhooks                []ExportedWebhookSpec
	ExternalChannelBindings []ExportedExternalChannelBinding
	ExternalAskers          []ExportedExternalAsker
	StrippedOAuthConnectors []string
	HasImportNotes          bool
	RedactSecrets           bool
	Passphrase              string
}

// WorkspacePersonalProfile packages L1 Personal Profile and L1 User Memory in workspace/personal_profile.json.
type WorkspacePersonalProfile struct {
	Profile    *WorkspaceProfileDocument `json:"profile,omitempty"`
	UserMemory *WorkspaceUserMemory      `json:"user_memory,omitempty"`
}

// WorkspaceProfileDocument wraps the normalized L1 Personal Profile JSON and rendered Markdown.
type WorkspaceProfileDocument struct {
	Document      json.RawMessage `json:"document"`
	Markdown      string          `json:"markdown,omitempty"`
	PromptVersion string          `json:"prompt_version,omitempty"`
	SourceApps    []string        `json:"source_apps,omitempty"`
}

// WorkspaceUserMemoryEntry is one dated fact inside a canonical L1 user_memory_revisions section.
type WorkspaceUserMemoryEntry struct {
	Text string `json:"text"`
	Date string `json:"date"`
}

// WorkspaceUserMemory stores the latest L1 user_memory_revisions snapshot.
type WorkspaceUserMemory struct {
	Sections map[string][]WorkspaceUserMemoryEntry `json:"sections"`
	Markdown string                                `json:"markdown,omitempty"`
}

// WorkspaceMyRules packages the Human's proactive_guidelines in workspace/my_rules.json.
type WorkspaceMyRules struct {
	Rules        json.RawMessage `json:"rules"`
	DeletedRules json.RawMessage `json:"deleted_rules,omitempty"`
	Clues        json.RawMessage `json:"clues,omitempty"`
}

// WorkspaceAccountProfile holds non-secret human account profile text fields.
type WorkspaceAccountProfile struct {
	DisplayName  string `json:"display_name,omitempty"`
	Bio          string `json:"bio,omitempty"`
	Organization string `json:"organization,omitempty"`
}

// WorkspaceVoiceSettings holds non-secret speech-to-text and TTS settings (never voice provider API keys).
type WorkspaceVoiceSettings struct {
	SpeechProvider        string  `json:"speech_provider"`
	LocalModelID          string  `json:"local_model_id,omitempty"`
	Language              string  `json:"language"`
	SilenceTimeoutSeconds int32   `json:"silence_timeout_seconds"`
	UseGPU                bool    `json:"use_gpu"`
	KeepLoadedSeconds     int32   `json:"keep_loaded_seconds"`
	TTSShowReadButton     bool    `json:"tts_show_read_button"`
	TTSAutoReadReply      bool    `json:"tts_auto_read_reply"`
	TTSEngine             string  `json:"tts_engine"`
	TTSModelID            string  `json:"tts_model_id,omitempty"`
	TTSVoice              string  `json:"tts_voice,omitempty"`
	TTSSpeed              float64 `json:"tts_speed"`
	TTSVolume             int32   `json:"tts_volume"`
	TTSCoexistPolicy      string  `json:"tts_coexist_policy"`
}

// WorkspaceSystemModelRoute holds one background workload model route without host-bound computer IDs.
type WorkspaceSystemModelRoute struct {
	WorkloadKind           string   `json:"workload_kind"`
	Mode                   string   `json:"mode"`
	LocalRuntimeType       string   `json:"local_runtime_type,omitempty"`
	RuntimeModel           string   `json:"runtime_model,omitempty"`
	RuntimeReasoningEffort string   `json:"runtime_reasoning_effort,omitempty"`
	RuntimeTemperature     *float64 `json:"runtime_temperature,omitempty"`
}

// WorkspacePrivacyPolicy holds non-secret Privacy Airlock sensitivity rules.
type WorkspacePrivacyPolicy struct {
	Mode                   string   `json:"mode"`
	BlockCategories        []string `json:"block_categories"`
	MaxHighRiskBeforeBlock int      `json:"max_high_risk_before_block"`
	LocalClassifierEnabled bool     `json:"local_classifier_enabled"`
	ClassifierEngine       string   `json:"classifier_engine,omitempty"`
}

// WorkspaceGlossaryEntry holds one user-protected Privacy Airlock glossary entry.
type WorkspaceGlossaryEntry struct {
	Term          string `json:"term"`
	Category      string `json:"category"`
	CaseSensitive bool   `json:"case_sensitive,omitempty"`
	WholeWord     bool   `json:"whole_word,omitempty"`
}

// WorkspacePrivacyRouterConfig holds portable Privacy Airlock policy and custom glossary without volatile session vaults.
type WorkspacePrivacyRouterConfig struct {
	Policy           WorkspacePrivacyPolicy   `json:"policy"`
	Glossary         []WorkspaceGlossaryEntry `json:"glossary,omitempty"`
	ReferenceModelID string                   `json:"reference_model_id,omitempty"`
}

// WorkspaceAccountSettings packages non-secret account/workspace preferences plus optional client local preferences.
type WorkspaceAccountSettings struct {
	AccountProfile    *WorkspaceAccountProfile      `json:"account_profile,omitempty"`
	VoiceSettings     *WorkspaceVoiceSettings       `json:"voice_settings,omitempty"`
	SystemModelRoutes []WorkspaceSystemModelRoute   `json:"system_model_routes,omitempty"`
	PrivacyRouter     *WorkspacePrivacyRouterConfig `json:"privacy_router,omitempty"`
	ClientPreferences map[string]any                `json:"client_preferences,omitempty"`
}

// BundleSourceSummary describes the exported bundle scope without exposing host secrets or paths.
type BundleSourceSummary struct {
	ExportedAgentCount int      `json:"exported_agent_count"`
	HasAnotherMe       bool     `json:"has_another_me"`
	IncludedModules    []string `json:"included_modules"`
}

// BundleAgentIndexEntry indexes one Agent subdirectory inside a v2.0 bundle.
type BundleAgentIndexEntry struct {
	Slug           string `json:"slug"`
	Name           string `json:"name"`
	AgentType      string `json:"agent_type"`
	Description    string `json:"description,omitempty"`
	AvatarKey      string `json:"avatar_key,omitempty"`
	HasAvatarImage bool   `json:"has_avatar_image,omitempty"`
}

// BundleIncludes summarizes which workspace-level modules are present in a v2.0 bundle.
type BundleIncludes struct {
	PersonalProfile   bool `json:"personal_profile"`
	UserMemory        bool `json:"user_memory"`
	MyRules           bool `json:"my_rules"`
	AccountSettings   bool `json:"account_settings"`
	ClientPreferences bool `json:"client_preferences"`
	SharedMCPsCount   int  `json:"shared_mcps_count"`
}

// BundleManifest is stored at bundle.json inside a multi-Agent migration archive.
type BundleManifest struct {
	SchemaVersion string                  `json:"schema_version"`
	PackageKind   string                  `json:"package_kind"`
	ExportedAt    time.Time               `json:"exported_at"`
	SourceSummary BundleSourceSummary     `json:"source_summary"`
	Agents        []BundleAgentIndexEntry `json:"agents"`
	SharedMCPs    []MCPServerDescriptor   `json:"shared_mcps,omitempty"`
	Includes      BundleIncludes          `json:"includes"`
	Stripped      []StrippedItem          `json:"stripped"`
	Redactions    []RedactionItem         `json:"redactions,omitempty"`
}

// BundleExportSource supplies all Agents and optional workspace modules to BuildBundleArchive.
type BundleExportSource struct {
	ExportedAt      time.Time
	Agents          []ExportSource
	SharedMCPs      []RawMCPServer
	PersonalProfile *WorkspacePersonalProfile
	MyRules         *WorkspaceMyRules
	AccountSettings *WorkspaceAccountSettings
	RedactSecrets   bool
	Passphrase      string
}

// SecretFinding describes one detected credential location without ever echoing the secret.
type SecretFinding struct {
	File            string `json:"file"`
	Line            int    `json:"line"`
	Column          int    `json:"column"`
	Rule            string `json:"rule"`
	Severity        string `json:"severity"`
	MaskedLocation  string `json:"masked_location"`
	RedactedSnippet string `json:"redacted_snippet,omitempty"`
}

// ExportResult is the outcome of building a single-Agent or multi-Agent archive.
// When Blocked is true, Archive is strictly nil and Findings explains every refusal.
type ExportResult struct {
	Blocked        bool
	Encrypted      bool
	Findings       []SecretFinding
	Redactions     []RedactionItem
	Archive        []byte
	Filename       string
	SHA256         string
	Manifest       Manifest
	BundleManifest *BundleManifest
	Stripped       []StrippedItem
}

// PlanItem describes one portable asset that will be created or updated during import.
type PlanItem struct {
	Kind   string `json:"kind"`
	Name   string `json:"name"`
	Detail string `json:"detail"`
}

// ImportPlan is the structured preview returned on dry_run=true and confirmed import.
type ImportPlan struct {
	Comes              []PlanItem     `json:"comes"`
	Stripped           []StrippedItem `json:"stripped"`
	Warnings           []string       `json:"warnings"`
	RequiredConnectors []string       `json:"required_connectors"`
}

// ParsedPackage holds the validated, secret-scanned contents of one single-Agent package.
type ParsedPackage struct {
	Slug                  string
	Blocked               bool
	Encrypted             bool
	Findings              []SecretFinding
	Manifest              Manifest
	SoulMarkdown          string
	AvatarAsset           *AvatarAsset
	MemoryMarkdown        string
	MemoryState           *MemoryState
	MemoryFiles           []MemoryFile
	Skills                []SkillEntry
	Schedules             []ScheduleEntry
	LookAround            *LookAroundConfig
	MCPServers            []MCPServerDescriptor
	IntegrationsChecklist *IntegrationsChecklist
	Plan                  ImportPlan
}

// ParsedBundle holds the validated, secret-scanned contents of a multi-Agent migration bundle.
type ParsedBundle struct {
	Blocked         bool
	Encrypted       bool
	Findings        []SecretFinding
	Manifest        BundleManifest
	Agents          []ParsedPackage
	SharedMCPs      []MCPServerDescriptor
	PersonalProfile *WorkspacePersonalProfile
	MyRules         *WorkspaceMyRules
	AccountSettings *WorkspaceAccountSettings
}

// ParsedUpload holds either a single-Agent archive or a multi-Agent bundle decoded from uploaded bytes.
type ParsedUpload struct {
	PackageKind string
	Encrypted   bool
	Blocked     bool
	Findings    []SecretFinding
	Single      *ParsedPackage
	Bundle      *ParsedBundle
}

// RuntimeResolution reports how a packaged Agent's suggested_runtime maps onto the target device.
type RuntimeResolution struct {
	Status              string                    `json:"status"` // "resolved" | "needs_setup"
	MatchKind           string                    `json:"match_kind"`
	Suggested           *ManifestSuggestedRuntime `json:"suggested,omitempty"`
	ComputerID          string                    `json:"computer_id,omitempty"`
	ComputerDisplayName string                    `json:"computer_display_name,omitempty"`
	WorkspaceGrantID    string                    `json:"workspace_grant_id,omitempty"`
	WorkspaceGrantLabel string                    `json:"workspace_grant_label,omitempty"`
	RuntimeType         string                    `json:"runtime_type,omitempty"`
	Model               string                    `json:"model,omitempty"`
	ReasoningEffort     string                    `json:"reasoning_effort,omitempty"`
	Reason              string                    `json:"reason,omitempty"`
}

// TargetWorkspaceGrantSummary describes one owner-scoped workspace grant on a candidate target Computer.
type TargetWorkspaceGrantSummary struct {
	GrantID string `json:"grant_id"`
	Label   string `json:"label"`
	Mode    string `json:"mode"`
}

// TargetRuntimeSummary describes one runtime harness and its advertised models on a candidate target Computer.
type TargetRuntimeSummary struct {
	Type         string   `json:"type"`
	Status       string   `json:"status"`
	DefaultModel string   `json:"default_model,omitempty"`
	Models       []string `json:"models"`
}

// TargetComputerSummary describes a candidate Local Computer for inline selection during import.
type TargetComputerSummary struct {
	ComputerID      string                        `json:"computer_id"`
	DisplayName     string                        `json:"display_name"`
	Status          string                        `json:"status"`
	WorkspaceGrants []TargetWorkspaceGrantSummary `json:"workspace_grants"`
	Runtimes        []TargetRuntimeSummary        `json:"runtimes"`
}

// PostImportChecklistItem describes one concrete follow-up action the user should confirm after import.
type PostImportChecklistItem struct {
	Category     string         `json:"category"`
	Severity     string         `json:"severity"` // "action_required" | "review" | "info"
	AgentSlug    string         `json:"agent_slug,omitempty"`
	AgentActorID string         `json:"agent_actor_id,omitempty"`
	AgentName    string         `json:"agent_name,omitempty"`
	Title        string         `json:"title"`
	Detail       string         `json:"detail"`
	TargetName   string         `json:"target_name,omitempty"`
	Metadata     map[string]any `json:"metadata,omitempty"`
}

// WorkspacePreviewSummary summarizes workspace-level modules found inside a bundle during dry-run.
type WorkspacePreviewSummary struct {
	HasPersonalProfile    bool     `json:"has_personal_profile"`
	HasUserMemory         bool     `json:"has_user_memory"`
	MyRulesCount          int      `json:"my_rules_count"`
	MyCluesCount          int      `json:"my_clues_count"`
	HasAccountProfile     bool     `json:"has_account_profile"`
	HasVoiceSettings      bool     `json:"has_voice_settings"`
	SystemModelRouteCount int      `json:"system_model_route_count"`
	HasPrivacyRouter      bool     `json:"has_privacy_router"`
	HasClientPreferences  bool     `json:"has_client_preferences"`
	SharedMCPsCount       int      `json:"shared_mcps_count"`
	IncludedModules       []string `json:"included_modules"`
}

// WorkspaceImportResult reports what workspace-level modules were applied on confirmed import.
type WorkspaceImportResult struct {
	PersonalProfileAction    string         `json:"personal_profile_action,omitempty"`
	UserMemoryAction         string         `json:"user_memory_action,omitempty"`
	MyRulesAction            string         `json:"my_rules_action,omitempty"`
	MyRulesImported          int            `json:"my_rules_imported"`
	AccountProfileAction     string         `json:"account_profile_action,omitempty"`
	VoiceSettingsAction      string         `json:"voice_settings_action,omitempty"`
	SystemModelRoutesApplied int            `json:"system_model_routes_applied"`
	PrivacyRouterAction      string         `json:"privacy_router_action,omitempty"`
	SharedMCPsImported       int            `json:"shared_mcps_imported"`
	ClientPreferences        map[string]any `json:"client_preferences,omitempty"`
	Warnings                 []string       `json:"warnings,omitempty"`
}
