// Package agentpackage implements declarative .linger-agent.zip package export,
// hard secret-scan blocking, safe archive validation, and General Agent import.
package agentpackage

import (
	"errors"
	"time"
)

const (
	// SchemaVersionV1 identifies the original v1.0 declarative .linger-agent.zip manifest.
	SchemaVersionV1 = "1.0"
	// SchemaVersion is the declarative .linger-agent.zip manifest schema version emitted on export.
	SchemaVersion = "1.1"
	// PackageKind identifies a declarative Linger Agent archive.
	PackageKind = "linger-agent"
	// ArchiveExtension is the standard filename suffix for exported Agent packages.
	ArchiveExtension = ".linger-agent.zip"

	// ManifestFilename is the archive path for package metadata.
	ManifestFilename = "manifest.json"
	// SoulFilename is the archive path for the Agent's instructions/SOUL prompt.
	SoulFilename = "SOUL.md"
	// MemoryFilename is the archive path for the Agent's primary curated memory.
	MemoryFilename = "MEMORY.md"
	// SchedulesFilename is the archive path for disabled-by-default schedules.
	SchedulesFilename = "schedules.json"
	// MCPServersFilename is the archive path for non-secret HTTP MCP descriptors.
	MCPServersFilename = "mcp_servers.json"

	// MaxAgentNameRunes bounds an Agent's display name.
	MaxAgentNameRunes = 120
	// MaxAgentDescriptionRunes bounds an Agent's short description.
	MaxAgentDescriptionRunes = 1000
	// MaxAgentTaglineRunes bounds an optional v1.1 marketing/preview tagline.
	MaxAgentTaglineRunes = 140
	// MaxDemoPrompts bounds how many starter trial prompts a v1.1 manifest may declare.
	MaxDemoPrompts = 3
	// MaxDemoPromptRunes bounds each starter trial prompt in a v1.1 manifest.
	MaxDemoPromptRunes = 200
	// MaxSoulRunes bounds the length of SOUL.md instructions.
	MaxSoulRunes = 50000
	// MaxMemoryBytes bounds curated MEMORY.md and memory topic content.
	MaxMemoryBytes = 200000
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
	// ErrSecretBearingField reports a JSON field explicitly carrying credentials, headers, or local commands.
	ErrSecretBearingField = errors.New("agent package contains a forbidden secret-bearing field")
	// ErrSecretBlocked reports that secret scanning detected credentials and refused the package.
	ErrSecretBlocked = errors.New("agent package blocked by secret scanner")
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

// DefaultLimits returns conservative archive extraction limits that prevent zip bombs.
func DefaultLimits() Limits {
	return Limits{
		MaxArchiveBytes:      16 << 20, // 16 MiB compressed
		MaxUncompressedBytes: 32 << 20, // 32 MiB total decompressed
		MaxFileBytes:         2 << 20,  // 2 MiB per file
		MaxFiles:             128,
		MaxCompressionRatio:  100,
	}
}

// SupportedSchemaVersion reports whether version is accepted by this package parser.
// Both v1.0 and v1.1 archives are supported for full backward compatibility.
func SupportedSchemaVersion(version string) bool {
	return version == SchemaVersionV1 || version == SchemaVersion
}

// Manifest is stored at manifest.json inside a .linger-agent.zip archive.
type Manifest struct {
	SchemaVersion      string           `json:"schema_version"`
	PackageKind        string           `json:"package_kind"`
	ExportedAt         time.Time        `json:"exported_at"`
	Agent              ManifestAgent    `json:"agent"`
	Includes           ManifestIncludes `json:"includes"`
	RequiredConnectors []string         `json:"required_connectors"`
	Stripped           []StrippedItem   `json:"stripped"`
}

// ManifestAgent holds portable declarative metadata for the packaged Agent.
type ManifestAgent struct {
	Name             string                    `json:"name"`
	Description      string                    `json:"description"`
	Tagline          string                    `json:"tagline,omitempty"`
	DemoPrompts      []string                  `json:"demo_prompts,omitempty"`
	AvatarKey        string                    `json:"avatar_key,omitempty"`
	SuggestedRuntime *ManifestSuggestedRuntime `json:"suggested_runtime,omitempty"`
}

// ManifestSuggestedRuntime records informational runtime hints without binding the importer.
type ManifestSuggestedRuntime struct {
	RuntimeType     string `json:"runtime_type,omitempty"`
	Model           string `json:"model,omitempty"`
	ReasoningEffort string `json:"reasoning_effort,omitempty"`
}

// ManifestIncludes summarizes which optional sections are packaged in the archive.
type ManifestIncludes struct {
	Memory          bool     `json:"memory"`
	MemoryFiles     []string `json:"memory_files"`
	Skills          []string `json:"skills"`
	SchedulesCount  int      `json:"schedules_count"`
	MCPServersCount int      `json:"mcp_servers_count"`
}

// StrippedItem documents one sensitive or host-local item omitted for safety.
type StrippedItem struct {
	Kind   string `json:"kind"`
	Name   string `json:"name"`
	Reason string `json:"reason"`
}

// ScheduleEntry represents one portable Routine schedule stored in schedules.json.
// Enabled is always forced false on export and import so imported Agents never double-fire.
type ScheduleEntry struct {
	ID              string   `json:"id"`
	Name            string   `json:"name"`
	CadenceKind     string   `json:"cadence_kind"`
	Timezone        string   `json:"timezone"`
	CronExpression  string   `json:"cron_expression,omitempty"`
	Hour            *int32   `json:"hour,omitempty"`
	Minute          *int32   `json:"minute,omitempty"`
	Weekdays        []string `json:"weekdays,omitempty"`
	IntervalMinutes *int32   `json:"interval_minutes,omitempty"`
	Instruction     string   `json:"instruction"`
	ModelOverride   string   `json:"model_override,omitempty"`
	Enabled         bool     `json:"enabled"`
}

// RawScheduleInput describes an Agent schedule read from storage before sanitization.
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
	Instruction     string
	ModelOverride   string
	Enabled         bool
	HasPrecheck     bool
}

// MCPServerDescriptor represents a non-secret HTTP/SSE MCP endpoint stored in mcp_servers.json.
type MCPServerDescriptor struct {
	Name         string `json:"name"`
	Transport    string `json:"transport"`
	URL          string `json:"url"`
	AuthRequired bool   `json:"auth_required"`
}

// RawMCPServer describes an Agent MCP server before export sanitization.
type RawMCPServer struct {
	Name             string
	Transport        string
	URL              string
	HasSecretHeaders bool
	HasSecretEnv     bool
}

// SkillEntry holds one Skill's portable file tree (rooted under skills/<Name>/).
type SkillEntry struct {
	Name  string
	Files map[string][]byte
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
	Tagline                 string
	DemoPrompts             []string
	AvatarKey               string
	SuggestedRuntime        *ManifestSuggestedRuntime
	SoulMarkdown            string
	IncludeMemory           bool
	MemoryMarkdown          string
	MemoryFiles             []MemoryFile
	IncludeSkills           bool
	Skills                  []SkillEntry
	IncludeSchedules        bool
	Schedules               []RawScheduleInput
	IncludeMCPServers       bool
	MCPServers              []RawMCPServer
	RequiredConnectors      []string
	StrippedWebhooks        []string
	StrippedOAuthConnectors []string
	HasImportNotes          bool
}

// SecretFinding describes one detected credential location without ever echoing the secret.
type SecretFinding struct {
	File           string `json:"file"`
	Line           int    `json:"line"`
	Column         int    `json:"column"`
	Rule           string `json:"rule"`
	Severity       string `json:"severity"`
	MaskedLocation string `json:"masked_location"`
}

// ExportResult is the outcome of building a .linger-agent.zip archive.
// When Blocked is true, Archive is strictly nil and Findings explains every refusal.
type ExportResult struct {
	Blocked  bool
	Findings []SecretFinding
	Archive  []byte
	Filename string
	SHA256   string
	Manifest Manifest
	Stripped []StrippedItem
}

// PlanItem describes one portable asset that will be created during import.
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

// ParsedPackage holds the validated, secret-scanned contents of an imported archive.
type ParsedPackage struct {
	Blocked        bool
	Findings       []SecretFinding
	Manifest       Manifest
	SoulMarkdown   string
	MemoryMarkdown string
	MemoryFiles    []MemoryFile
	Skills         []SkillEntry
	Schedules      []ScheduleEntry
	MCPServers     []MCPServerDescriptor
	Plan           ImportPlan
}
