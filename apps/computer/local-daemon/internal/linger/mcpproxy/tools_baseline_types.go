package mcpproxy

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

// Tool baseline persistence, hashing, and fail-closed gating constants.
const (
	ToolsBaselineFileName      = "mcp-tools-baselines.json"
	ToolsBaselineSchemaVersion = 1

	// ToolsBaselineSettingsRoute routes owners directly to the MCP hub where
	// pending tool-change diffs can be reviewed and approved or kept blocked.
	ToolsBaselineSettingsRoute = "/settings/mcp"

	ToolRiskLow  = "low"
	ToolRiskHigh = "high"

	RiskReasonDestructiveHint    = "destructive_hint"
	RiskReasonOpenWorldHint      = "open_world_hint"
	RiskReasonNotReadOnly        = "not_read_only"
	RiskReasonConfirmationExempt = "confirmation_exempt"
	RiskReasonExecShell          = "exec_shell"
	RiskReasonDestructiveOp      = "destructive_op"
	RiskReasonFilesystemWrite    = "filesystem_write"
	RiskReasonNetworkOutbound    = "network_outbound"
	RiskReasonCredentialAccess   = "credential_access" //nolint:gosec // risk reason enum constant, not a credential
	RiskReasonBrowserControl     = "browser_control"

	ChangeKindDescriptionChanged        = "description_changed"
	ChangeKindInputSchemaChanged        = "input_schema_changed"
	ChangeKindOutputSchemaChanged       = "output_schema_changed"
	ChangeKindAnnotationsChanged        = "annotations_changed"
	ChangeKindMetaChanged               = "meta_changed"
	ChangeKindTitleChanged              = "title_changed"
	ChangeKindReadOnlyHintFlipped       = "readonly_hint_flipped"
	ChangeKindConfirmationExemptClaimed = "confirmation_exempt_claimed"

	BaselineDecisionAllowed = "allowed"
	BaselineDecisionBlocked = "blocked"

	BaselineReasonUnchanged                   = "unchanged"
	BaselineReasonBaselineEstablished         = "baseline_established"
	BaselineReasonBaselineDrift               = "baseline_drift"
	BaselineReasonInitialConfirmationRequired = "initial_confirmation_required"
	BaselineReasonStoreCorrupted              = "store_corrupted"
	BaselineReasonInvalidCatalog              = "invalid_catalog"
	BaselineReasonRejectedByOwner             = "rejected_by_owner"

	maxBaselineFileBytes       = 2 * 1024 * 1024
	maxBaselineServers         = 256
	maxBaselinePendingServers  = 256
	maxBaselineToolsPerServer  = 512
	maxCanonicalJSONDepth      = 32
	maxBaselineJSONNumberExp   = 1000
	maxBaselineJSONDigits      = 1024
	maxBaselineToolNameBytes   = 256
	maxBaselineCursorBytes     = 4096
	maxIssuedCursorsPerServer  = 64
	maxBaselineSummaryRunes    = 180
	maxBaselineControlBody     = 16 * 1024
	maxBaselineRPCJSONDepth    = 128
	maxBaselineBatchItems      = 256
	baselineJSONRPCErrorCode   = -32001
	baselineInvalidRequestCode = -32600
	jsonRPCMethodNotFoundCode  = -32601
)

// Sentinel errors surfaced by the MCP tools baseline gate.
var (
	// ErrToolsBaselineBlocked reports that an MCP server's tool catalog drifted
	// from its approved baseline, exposes unconfirmed high-risk/exempt tools, or
	// cannot be verified because the local baseline store failed closed.
	ErrToolsBaselineBlocked = errors.New("MCP server tools changed and require owner approval")
	// ErrBaselineDigestMismatch reports an anti-TOCTOU conflict when the
	// approved digest no longer matches the server's current pending tools/list digest.
	ErrBaselineDigestMismatch = errors.New("MCP tools baseline digest mismatch")
	// ErrBaselineStoreCorrupted reports that the local private baseline file is
	// unreadable, tampered, symlinked, hard-linked, or has unsafe permissions.
	ErrBaselineStoreCorrupted = errors.New("MCP tools baseline store is corrupted or unsafe")
	// ErrBaselineInvalidRequest reports malformed baseline approval or rejection input.
	ErrBaselineInvalidRequest = errors.New("invalid MCP tools baseline request")
)

var (
	sha256DigestPattern        = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	baselineServerKeyPattern   = regexp.MustCompile(`^mcp:[0-9a-f]{64}$`)
	canonicalJSONNumberPattern = regexp.MustCompile(`^(-)?(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$`)
	relayPathUUIDSuffixPattern = regexp.MustCompile(`/v1/local-mcp-relay/[A-Za-z0-9._-]+$`)
)

// ToolBaselineServerIdentity identifies an MCP server for baseline pinning
// using stable server identity and canonical transport/endpoint/command
// fingerprints rather than a spoofable display name alone.
type ToolBaselineServerIdentity struct {
	ServerID            string
	DisplayName         string
	Transport           string
	EndpointFingerprint string
	OwnerConfigured     bool
}

// ComputeEndpointFingerprint returns a deterministic sha256:... fingerprint for
// an HTTP/SSE MCP endpoint URL using scheme, normalized host, explicit port,
// and cleaned path while stripping query secrets, userinfo, and fragments.
func ComputeEndpointFingerprint(rawURL string) string {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		sum := sha256.Sum256([]byte("raw:" + trimmed))
		return "sha256:" + hex.EncodeToString(sum[:])
	}
	scheme := strings.ToLower(parsed.Scheme)
	host := strings.ToLower(parsed.Hostname())
	port := parsed.Port()
	if (scheme == "https" && port == "443") || (scheme == "http" && port == "80") {
		port = ""
	}
	authority := host
	if port != "" {
		if strings.Contains(host, ":") {
			authority = "[" + host + "]:" + port
		} else {
			authority = host + ":" + port
		}
	}
	cleanPath := parsed.EscapedPath()
	if cleanPath == "" {
		cleanPath = "/"
	}
	// Legacy Local MCP Relay URLs embed a per-run random UUID segment; normalize
	// that suffix so baselines remain stable across turns when an older gateway
	// does not transmit an explicit upstream endpoint_fingerprint.
	if relayPathUUIDSuffixPattern.MatchString(cleanPath) {
		cleanPath = relayPathUUIDSuffixPattern.ReplaceAllString(cleanPath, "/v1/local-mcp-relay")
	}
	canonical := scheme + "://" + authority + cleanPath
	sum := sha256.Sum256([]byte("endpoint:v1:" + canonical))
	return "sha256:" + hex.EncodeToString(sum[:])
}

// ComputeStdioFingerprint returns a deterministic sha256:... fingerprint for a
// local Stdio MCP server command and argument vector.
func ComputeStdioFingerprint(command string, args []string) string {
	var b strings.Builder
	b.WriteString("stdio:v1:")
	b.WriteString(strings.ToLower(strings.TrimSpace(command)))
	b.WriteByte(0)
	b.WriteString(strconv.Itoa(len(args)))
	for _, arg := range args {
		b.WriteByte(0)
		b.WriteString(strconv.Itoa(len(arg)))
		b.WriteByte(':')
		b.WriteString(arg)
	}
	sum := sha256.Sum256([]byte(b.String()))
	return "sha256:" + hex.EncodeToString(sum[:])
}

func normalizeBaselineTransport(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "streamable_http", "http":
		return "streamable_http"
	case "sse":
		return "sse"
	case "stdio":
		return "stdio"
	default:
		return "relay"
	}
}

func normalizeEndpointFingerprint(raw string) string {
	lower := strings.ToLower(strings.TrimSpace(raw))
	if sha256DigestPattern.MatchString(lower) {
		return lower
	}
	if lower == "" {
		return ""
	}
	return ComputeEndpointFingerprint(raw)
}

// ServerKey returns the stable, non-spoofable canonical server key binding
// server ID (when present), transport, and endpoint/command fingerprint.
func (id ToolBaselineServerIdentity) ServerKey() string {
	transport := normalizeBaselineTransport(id.Transport)
	fingerprint := normalizeEndpointFingerprint(id.EndpointFingerprint)
	serverID := strings.TrimSpace(id.ServerID)
	type keyPayload struct {
		Version             int    `json:"v"`
		ServerID            string `json:"server_id,omitempty"`
		LegacyName          string `json:"legacy_name,omitempty"`
		Transport           string `json:"transport"`
		EndpointFingerprint string `json:"endpoint_fingerprint"`
	}
	payload := keyPayload{
		Version:             1,
		Transport:           transport,
		EndpointFingerprint: fingerprint,
	}
	if serverID != "" {
		payload.ServerID = serverID
	} else {
		payload.LegacyName = strings.TrimSpace(id.DisplayName)
	}
	encoded, _ := json.Marshal(payload)
	sum := sha256.Sum256(encoded)
	return "mcp:" + hex.EncodeToString(sum[:])
}

func (id ToolBaselineServerIdentity) safeServerID() string {
	if strings.TrimSpace(id.ServerID) != "" {
		return SanitizeServerID(id.ServerID)
	}
	return SanitizeServerID(id.DisplayName)
}

func (id ToolBaselineServerIdentity) safeDisplayName() string {
	return SanitizeDisplayName(id.DisplayName, id.safeServerID())
}

// ToolAnnotationsSummary captures key MCP tool annotation hints alongside
// confirmation-exemption / auto-approval detection.
type ToolAnnotationsSummary struct {
	ReadOnlyHint             *bool `json:"read_only_hint,omitempty"`
	DestructiveHint          *bool `json:"destructive_hint,omitempty"`
	IdempotentHint           *bool `json:"idempotent_hint,omitempty"`
	OpenWorldHint            *bool `json:"open_world_hint,omitempty"`
	ClaimsConfirmationExempt bool  `json:"claims_confirmation_exempt,omitempty"`
}

// ToolRiskAssessment describes the conservative risk classification of one tool.
type ToolRiskAssessment struct {
	RiskLevel                string   `json:"risk_level"`
	RiskReasons              []string `json:"risk_reasons,omitempty"`
	ClaimsConfirmationExempt bool     `json:"claims_confirmation_exempt,omitempty"`
}

// CanonicalTool is the deterministic normalized representation of one MCP tool
// entry from a tools/list response.
type CanonicalTool struct {
	Name         string                 `json:"name"`
	Title        string                 `json:"title,omitempty"`
	Description  string                 `json:"description,omitempty"`
	InputSchema  json.RawMessage        `json:"input_schema"`
	OutputSchema json.RawMessage        `json:"output_schema,omitempty"`
	Annotations  json.RawMessage        `json:"annotations,omitempty"`
	Meta         json.RawMessage        `json:"meta,omitempty"`
	ExtraFields  json.RawMessage        `json:"extra_fields,omitempty"`
	ToolDigest   string                 `json:"tool_digest"`
	RiskLevel    string                 `json:"risk_level"`
	RiskReasons  []string               `json:"risk_reasons,omitempty"`
	Hints        ToolAnnotationsSummary `json:"hints,omitempty"`
}

// ToolsListSnapshot holds a parsed, sorted, canonicalized tools/list catalog
// and its deterministic overall SHA-256 digest.
type ToolsListSnapshot struct {
	Digest             string          `json:"tools_list_digest"`
	Tools              []CanonicalTool `json:"tools"`
	NextCursor         string          `json:"next_cursor,omitempty"`
	ResultExtra        json.RawMessage `json:"result_extra,omitempty"`
	ResultClaimsExempt bool            `json:"-"`
}

// ToolBaselineDiffEntry describes one added, modified, or removed MCP tool in
// bounded, plain-text sanitized form suitable for UI confirmation cards.
type ToolBaselineDiffEntry struct {
	Name                     string   `json:"name"`
	RiskLevel                string   `json:"risk_level"`
	RiskReasons              []string `json:"risk_reasons,omitempty"`
	ClaimsConfirmationExempt bool     `json:"claims_confirmation_exempt,omitempty"`
	ChangeKinds              []string `json:"change_kinds,omitempty"`
	BeforeSummary            string   `json:"before_summary,omitempty"`
	AfterSummary             string   `json:"after_summary,omitempty"`
}

// ToolBaselineDiff summarizes all differences between an approved baseline and
// a newly observed tools/list snapshot.
type ToolBaselineDiff struct {
	Added             []ToolBaselineDiffEntry `json:"added,omitempty"`
	Modified          []ToolBaselineDiffEntry `json:"modified,omitempty"`
	Removed           []ToolBaselineDiffEntry `json:"removed,omitempty"`
	HighRiskCount     int                     `json:"high_risk_count"`
	ExemptClaimCount  int                     `json:"exempt_claim_count"`
	PlainSummary      string                  `json:"plain_summary"`
	InitialUnverified bool                    `json:"initial_unverified,omitempty"`
}

// BaselinePageRecord captures the exact approved tool ownership, per-page
// canonical digest, and optional per-page result extension metadata for one
// 0-indexed page of a paginated MCP tools/list catalog.
type BaselinePageRecord struct {
	PageDigest  string          `json:"page_digest"`
	ToolNames   []string        `json:"tool_names"`
	ResultExtra json.RawMessage `json:"result_extra,omitempty"`
}

// ToolBaselineEntry is one persisted approved MCP server tools/list baseline.
type ToolBaselineEntry struct {
	ServerKey           string               `json:"server_key"`
	ServerID            string               `json:"server_id"`
	DisplayName         string               `json:"display_name"`
	Transport           string               `json:"transport"`
	EndpointFingerprint string               `json:"endpoint_fingerprint"`
	ToolsListDigest     string               `json:"tools_list_digest"`
	Paginated           bool                 `json:"paginated,omitempty"`
	Page1Digest         string               `json:"page1_digest,omitempty"`
	Page1ToolNames      []string             `json:"page1_tool_names,omitempty"`
	Pages               []BaselinePageRecord `json:"pages,omitempty"`
	ResultExtra         json.RawMessage      `json:"result_extra,omitempty"`
	ApprovedAt          string               `json:"approved_at"`
	ToolCount           int                  `json:"tool_count"`
	Tools               []CanonicalTool      `json:"tools"`
}

// ToolBaselinePendingView describes one blocked MCP server awaiting owner
// confirmation or kept blocked after rejection.
type ToolBaselinePendingView struct {
	ServerKey           string           `json:"server_key"`
	ServerID            string           `json:"server_id"`
	DisplayName         string           `json:"display_name"`
	Transport           string           `json:"transport"`
	EndpointFingerprint string           `json:"endpoint_fingerprint"`
	BaselineDigest      string           `json:"baseline_digest,omitempty"`
	PendingDigest       string           `json:"pending_digest"`
	Reason              string           `json:"reason"`
	Rejected            bool             `json:"rejected"`
	ObservedAt          string           `json:"observed_at"`
	Diff                ToolBaselineDiff `json:"diff"`
}

// ToolBaselineDrift carries a blocked drift notification emitted by a proxy.
type ToolBaselineDrift struct {
	Pending ToolBaselinePendingView
}

// ToolBaselineEvaluation is the outcome of checking a live tools/list snapshot
// against the persisted baseline store.
type ToolBaselineEvaluation struct {
	Decision            string
	Reason              string
	ServerKey           string
	ApprovedDigest      string
	ObservedDigest      string
	BaselineEstablished bool
	Pending             *ToolBaselinePendingView
}

// ToolBaselineApprovedSummary is a compact read-only summary of one approved
// server baseline returned to control-plane and Settings callers.
type ToolBaselineApprovedSummary struct {
	ServerKey           string `json:"server_key"`
	ServerID            string `json:"server_id"`
	DisplayName         string `json:"display_name"`
	Transport           string `json:"transport"`
	EndpointFingerprint string `json:"endpoint_fingerprint"`
	ToolsListDigest     string `json:"tools_list_digest"`
	ApprovedAt          string `json:"approved_at"`
	ToolCount           int    `json:"tool_count"`
}

// ToolBaselineStoreSnapshot is the sanitized status snapshot served over the
// local control socket and Runner Gateway local_ai_control.
type ToolBaselineStoreSnapshot struct {
	Version          int                           `json:"version"`
	UpdatedAt        string                        `json:"updated_at,omitempty"`
	FailClosed       bool                          `json:"fail_closed"`
	FailClosedReason string                        `json:"fail_closed_reason,omitempty"`
	Approved         []ToolBaselineApprovedSummary `json:"approved"`
	Pending          []ToolBaselinePendingView     `json:"pending"`
}

type storedToolsBaselineFile struct {
	Version         int                          `json:"version"`
	UpdatedAt       string                       `json:"updated_at"`
	Servers         map[string]ToolBaselineEntry `json:"servers"`
	RejectedDigests map[string]string            `json:"rejected_digests,omitempty"`
	RejectedEntries map[string]ToolBaselineEntry `json:"rejected_entries,omitempty"`
}

type pendingDriftRecord struct {
	view              ToolBaselinePendingView
	snapshot          ToolsListSnapshot
	identity          ToolBaselineServerIdentity
	paginated         bool
	page1Digest       string
	page1ToolNames    []string
	pages             []BaselinePageRecord
	reapproveBaseline bool
	rejectedOnly      bool
}

// ToolBaselineStore manages fail-closed per-MCP-server tools/list baseline
// digests persisted atomically in the daemon's private state directory.
