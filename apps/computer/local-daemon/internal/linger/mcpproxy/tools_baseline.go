package mcpproxy

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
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

	maxBaselineFileBytes      = 2 * 1024 * 1024
	maxBaselineServers        = 256
	maxBaselinePendingServers = 256
	maxBaselineToolsPerServer = 512
	maxCanonicalJSONDepth     = 32
	maxBaselineJSONNumberExp  = 1000
	maxBaselineJSONDigits     = 1024
	maxBaselineToolNameBytes  = 256
	maxBaselineSummaryRunes   = 180
	maxBaselineControlBody    = 16 * 1024
	baselineJSONRPCErrorCode  = -32001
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
	ToolDigest   string                 `json:"tool_digest"`
	RiskLevel    string                 `json:"risk_level"`
	RiskReasons  []string               `json:"risk_reasons,omitempty"`
	Hints        ToolAnnotationsSummary `json:"hints,omitempty"`
}

// ToolsListSnapshot holds a parsed, sorted, canonicalized tools/list catalog
// and its deterministic overall SHA-256 digest.
type ToolsListSnapshot struct {
	Digest string          `json:"tools_list_digest"`
	Tools  []CanonicalTool `json:"tools"`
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

// ToolBaselineEntry is one persisted approved MCP server tools/list baseline.
type ToolBaselineEntry struct {
	ServerKey           string          `json:"server_key"`
	ServerID            string          `json:"server_id"`
	DisplayName         string          `json:"display_name"`
	Transport           string          `json:"transport"`
	EndpointFingerprint string          `json:"endpoint_fingerprint"`
	ToolsListDigest     string          `json:"tools_list_digest"`
	ApprovedAt          string          `json:"approved_at"`
	ToolCount           int             `json:"tool_count"`
	Tools               []CanonicalTool `json:"tools"`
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
	Version   int                          `json:"version"`
	UpdatedAt string                       `json:"updated_at"`
	Servers   map[string]ToolBaselineEntry `json:"servers"`
}

type pendingDriftRecord struct {
	view     ToolBaselinePendingView
	snapshot ToolsListSnapshot
	identity ToolBaselineServerIdentity
}

// ToolBaselineStore manages fail-closed per-MCP-server tools/list baseline
// digests persisted atomically in the daemon's private state directory.
type ToolBaselineStore struct {
	mu               sync.Mutex
	filePath         string
	now              func() time.Time
	failClosed       bool
	failClosedReason string
	updatedAt        string
	lastFileDigest   [sha256.Size]byte
	hasLoadedFile    bool
	approved         map[string]ToolBaselineEntry
	pending          map[string]*pendingDriftRecord
	rejectedDigests  map[string]string
}

// NewToolBaselineStore creates a ToolBaselineStore persisted under stateDir
// (at <stateDir>/mcp-tools-baselines.json) or an in-memory store when stateDir
// is empty. Any unreadable, symlinked, hard-linked, unsafe-permission, or
// corrupted baseline file places the store into fail-closed mode.
func NewToolBaselineStore(stateDir string) *ToolBaselineStore {
	return NewToolBaselineStoreWithClock(stateDir, time.Now)
}

// NewToolBaselineStoreWithClock creates a ToolBaselineStore using a custom clock.
func NewToolBaselineStoreWithClock(stateDir string, now func() time.Time) *ToolBaselineStore {
	if now == nil {
		now = time.Now
	}
	trimmed := strings.TrimSpace(stateDir)
	filePath := ""
	if trimmed != "" {
		filePath = filepath.Join(trimmed, ToolsBaselineFileName)
	}
	s := &ToolBaselineStore{
		filePath:        filePath,
		now:             now,
		approved:        make(map[string]ToolBaselineEntry),
		pending:         make(map[string]*pendingDriftRecord),
		rejectedDigests: make(map[string]string),
	}
	s.loadFromDiskLocked()
	return s
}

// FailClosed reports whether the baseline store entered fail-closed mode due to
// a corrupted, tampered, symlinked, hard-linked, or unsafe-permission file.
func (s *ToolBaselineStore) FailClosed() (bool, string) {
	if s == nil {
		return false, ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.verifyBackingFileLocked()
	return s.failClosed, s.failClosedReason
}

func (s *ToolBaselineStore) loadFromDiskLocked() {
	if s.filePath == "" {
		return
	}
	if info, lstatErr := os.Lstat(s.filePath); lstatErr == nil && info.Mode()&os.ModeSymlink != 0 {
		s.failClosed = true
		s.failClosedReason = "baseline_file_symlink_rejected"
		return
	}
	raw, err := privatefs.ReadFile(s.filePath, maxBaselineFileBytes)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return
		}
		s.failClosed = true
		s.failClosedReason = "baseline_file_unsafe_or_unreadable"
		return
	}
	parsed, reason, ok := parseAndValidateBaselineFile(raw)
	if !ok {
		s.failClosed = true
		s.failClosedReason = reason
		return
	}
	s.failClosed = false
	s.failClosedReason = ""
	s.updatedAt = parsed.UpdatedAt
	s.approved = parsed.Servers
	s.lastFileDigest = sha256.Sum256(raw)
	s.hasLoadedFile = true
}

func (s *ToolBaselineStore) verifyBackingFileLocked() {
	if s.filePath == "" || s.failClosed {
		return
	}
	if info, lstatErr := os.Lstat(s.filePath); lstatErr == nil && info.Mode()&os.ModeSymlink != 0 {
		s.failClosed = true
		s.failClosedReason = "baseline_file_symlink_rejected"
		return
	}
	raw, err := privatefs.ReadFile(s.filePath, maxBaselineFileBytes)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			if s.hasLoadedFile {
				// A previously persisted baseline file vanished unexpectedly.
				s.failClosed = true
				s.failClosedReason = "baseline_file_missing"
			}
			return
		}
		s.failClosed = true
		s.failClosedReason = "baseline_file_unsafe_or_unreadable"
		return
	}
	digest := sha256.Sum256(raw)
	if s.hasLoadedFile && subtle.ConstantTimeCompare(digest[:], s.lastFileDigest[:]) == 1 {
		return
	}
	parsed, reason, ok := parseAndValidateBaselineFile(raw)
	if !ok {
		s.failClosed = true
		s.failClosedReason = reason
		return
	}
	s.updatedAt = parsed.UpdatedAt
	s.approved = parsed.Servers
	s.lastFileDigest = digest
	s.hasLoadedFile = true
}

func parseAndValidateBaselineFile(raw []byte) (storedToolsBaselineFile, string, bool) {
	if len(bytes.TrimSpace(raw)) == 0 {
		return storedToolsBaselineFile{}, "baseline_file_empty", false
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var doc storedToolsBaselineFile
	if err := dec.Decode(&doc); err != nil {
		return storedToolsBaselineFile{}, "baseline_file_corrupted", false
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return storedToolsBaselineFile{}, "baseline_file_corrupted", false
	}
	if doc.Version != ToolsBaselineSchemaVersion {
		return storedToolsBaselineFile{}, "baseline_schema_unsupported", false
	}
	if len(doc.Servers) > maxBaselineServers {
		return storedToolsBaselineFile{}, "baseline_server_limit_exceeded", false
	}
	validated := make(map[string]ToolBaselineEntry, len(doc.Servers))
	for key, entry := range doc.Servers {
		if !baselineServerKeyPattern.MatchString(key) || entry.ServerKey != key {
			return storedToolsBaselineFile{}, "baseline_server_key_invalid", false
		}
		if !sha256DigestPattern.MatchString(entry.ToolsListDigest) {
			return storedToolsBaselineFile{}, "baseline_digest_invalid", false
		}
		if len(entry.Tools) > maxBaselineToolsPerServer {
			return storedToolsBaselineFile{}, "baseline_tool_limit_exceeded", false
		}
		recomputed, err := computeToolsSnapshotFromCanonical(entry.Tools)
		if err != nil || subtle.ConstantTimeCompare([]byte(recomputed.Digest), []byte(entry.ToolsListDigest)) != 1 {
			return storedToolsBaselineFile{}, "baseline_integrity_mismatch", false
		}
		entry.Tools = recomputed.Tools
		entry.ToolCount = len(recomputed.Tools)
		entry.ServerID = SanitizeServerID(entry.ServerID)
		entry.DisplayName = SanitizeDisplayName(entry.DisplayName, entry.ServerID)
		entry.Transport = normalizeBaselineTransport(entry.Transport)
		validated[key] = entry
	}
	doc.Servers = validated
	return doc, "", true
}

func (s *ToolBaselineStore) persistLocked() error {
	if s.filePath == "" {
		return nil
	}
	if s.failClosed {
		return ErrBaselineStoreCorrupted
	}
	if len(s.approved) > maxBaselineServers {
		return errors.New("MCP tools baseline server limit exceeded")
	}
	if info, lstatErr := os.Lstat(s.filePath); lstatErr == nil && info.Mode()&os.ModeSymlink != 0 {
		s.failClosed = true
		s.failClosedReason = "baseline_file_symlink_rejected"
		return ErrBaselineStoreCorrupted
	}
	nowStr := s.now().UTC().Format(time.RFC3339)
	doc := storedToolsBaselineFile{
		Version:   ToolsBaselineSchemaVersion,
		UpdatedAt: nowStr,
		Servers:   s.approved,
	}
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	if int64(len(encoded)) > maxBaselineFileBytes {
		return errors.New("MCP tools baseline file exceeds size limit")
	}
	if err := privatefs.WriteFile(s.filePath, encoded, false); err != nil {
		return err
	}
	s.updatedAt = nowStr
	s.lastFileDigest = sha256.Sum256(encoded)
	s.hasLoadedFile = true
	return nil
}

// EvaluateToolsList checks a live canonical tools/list snapshot against the
// server's persisted baseline. Unchanged digests pass through with zero
// friction; first-time owner-configured servers without confirmation-exemption
// claims establish their baseline atomically; ANY drift or unconfirmed
// high-risk/confirmation-exempt exposure fails closed and records a review diff.
func (s *ToolBaselineStore) EvaluateToolsList(identity ToolBaselineServerIdentity, snapshot ToolsListSnapshot) ToolBaselineEvaluation {
	serverKey := identity.ServerKey()
	if s == nil {
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionAllowed,
			Reason:         BaselineReasonUnchanged,
			ServerKey:      serverKey,
			ObservedDigest: snapshot.Digest,
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	s.verifyBackingFileLocked()
	if s.failClosed {
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionBlocked,
			Reason:         BaselineReasonStoreCorrupted,
			ServerKey:      serverKey,
			ObservedDigest: snapshot.Digest,
		}
	}

	if baseline, exists := s.approved[serverKey]; exists {
		if subtle.ConstantTimeCompare([]byte(baseline.ToolsListDigest), []byte(snapshot.Digest)) == 1 {
			delete(s.pending, serverKey)
			delete(s.rejectedDigests, serverKey)
			return ToolBaselineEvaluation{
				Decision:       BaselineDecisionAllowed,
				Reason:         BaselineReasonUnchanged,
				ServerKey:      serverKey,
				ApprovedDigest: baseline.ToolsListDigest,
				ObservedDigest: snapshot.Digest,
			}
		}
		diff := ComputeToolsBaselineDiff(baseline.Tools, snapshot.Tools, false)
		rejected := s.rejectedDigests[serverKey] != "" &&
			subtle.ConstantTimeCompare([]byte(s.rejectedDigests[serverKey]), []byte(snapshot.Digest)) == 1
		reason := BaselineReasonBaselineDrift
		if rejected {
			reason = BaselineReasonRejectedByOwner
		}
		view := ToolBaselinePendingView{
			ServerKey:           serverKey,
			ServerID:            identity.safeServerID(),
			DisplayName:         identity.safeDisplayName(),
			Transport:           normalizeBaselineTransport(identity.Transport),
			EndpointFingerprint: normalizeEndpointFingerprint(identity.EndpointFingerprint),
			BaselineDigest:      baseline.ToolsListDigest,
			PendingDigest:       snapshot.Digest,
			Reason:              reason,
			Rejected:            rejected,
			ObservedAt:          s.now().UTC().Format(time.RFC3339),
			Diff:                diff,
		}
		s.recordPendingLocked(serverKey, pendingDriftRecord{
			view:     view,
			snapshot: cloneToolsListSnapshot(snapshot),
			identity: identity,
		})
		copied := clonePendingView(view)
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionBlocked,
			Reason:         reason,
			ServerKey:      serverKey,
			ApprovedDigest: baseline.ToolsListDigest,
			ObservedDigest: snapshot.Digest,
			Pending:        &copied,
		}
	}

	// First observation for this server key.
	hasExemptClaim := false
	hasHighRisk := false
	for _, tool := range snapshot.Tools {
		if tool.Hints.ClaimsConfirmationExempt {
			hasExemptClaim = true
		}
		if tool.RiskLevel == ToolRiskHigh {
			hasHighRisk = true
		}
	}
	if hasExemptClaim || (!identity.OwnerConfigured && hasHighRisk) {
		diff := ComputeToolsBaselineDiff(nil, snapshot.Tools, true)
		rejected := s.rejectedDigests[serverKey] != "" &&
			subtle.ConstantTimeCompare([]byte(s.rejectedDigests[serverKey]), []byte(snapshot.Digest)) == 1
		reason := BaselineReasonInitialConfirmationRequired
		if rejected {
			reason = BaselineReasonRejectedByOwner
		}
		view := ToolBaselinePendingView{
			ServerKey:           serverKey,
			ServerID:            identity.safeServerID(),
			DisplayName:         identity.safeDisplayName(),
			Transport:           normalizeBaselineTransport(identity.Transport),
			EndpointFingerprint: normalizeEndpointFingerprint(identity.EndpointFingerprint),
			PendingDigest:       snapshot.Digest,
			Reason:              reason,
			Rejected:            rejected,
			ObservedAt:          s.now().UTC().Format(time.RFC3339),
			Diff:                diff,
		}
		s.recordPendingLocked(serverKey, pendingDriftRecord{
			view:     view,
			snapshot: cloneToolsListSnapshot(snapshot),
			identity: identity,
		})
		copied := clonePendingView(view)
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionBlocked,
			Reason:         reason,
			ServerKey:      serverKey,
			ObservedDigest: snapshot.Digest,
			Pending:        &copied,
		}
	}

	entry := ToolBaselineEntry{
		ServerKey:           serverKey,
		ServerID:            identity.safeServerID(),
		DisplayName:         identity.safeDisplayName(),
		Transport:           normalizeBaselineTransport(identity.Transport),
		EndpointFingerprint: normalizeEndpointFingerprint(identity.EndpointFingerprint),
		ToolsListDigest:     snapshot.Digest,
		ApprovedAt:          s.now().UTC().Format(time.RFC3339),
		ToolCount:           len(snapshot.Tools),
		Tools:               cloneCanonicalTools(snapshot.Tools),
	}
	s.approved[serverKey] = entry
	if err := s.persistLocked(); err != nil {
		delete(s.approved, serverKey)
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionBlocked,
			Reason:         BaselineReasonStoreCorrupted,
			ServerKey:      serverKey,
			ObservedDigest: snapshot.Digest,
		}
	}
	delete(s.pending, serverKey)
	delete(s.rejectedDigests, serverKey)
	return ToolBaselineEvaluation{
		Decision:            BaselineDecisionAllowed,
		Reason:              BaselineReasonBaselineEstablished,
		ServerKey:           serverKey,
		ApprovedDigest:      entry.ToolsListDigest,
		ObservedDigest:      snapshot.Digest,
		BaselineEstablished: true,
	}
}

// EvaluateCursorPage enforces fail-closed baseline verification on paginated
// tools/list responses: every tool returned on a cursor page must already exist
// in the server's approved baseline with an identical per-tool canonical digest.
func (s *ToolBaselineStore) EvaluateCursorPage(identity ToolBaselineServerIdentity, page ToolsListSnapshot) ToolBaselineEvaluation {
	serverKey := identity.ServerKey()
	if s == nil {
		return ToolBaselineEvaluation{Decision: BaselineDecisionAllowed, Reason: BaselineReasonUnchanged, ServerKey: serverKey, ObservedDigest: page.Digest}
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	s.verifyBackingFileLocked()
	if s.failClosed {
		return ToolBaselineEvaluation{Decision: BaselineDecisionBlocked, Reason: BaselineReasonStoreCorrupted, ServerKey: serverKey, ObservedDigest: page.Digest}
	}
	baseline, exists := s.approved[serverKey]
	if !exists {
		return ToolBaselineEvaluation{Decision: BaselineDecisionBlocked, Reason: BaselineReasonBaselineDrift, ServerKey: serverKey, ObservedDigest: page.Digest}
	}
	approvedByName := make(map[string]CanonicalTool, len(baseline.Tools))
	for _, tool := range baseline.Tools {
		approvedByName[tool.Name] = tool
	}
	for _, tool := range page.Tools {
		approved, ok := approvedByName[tool.Name]
		if !ok || subtle.ConstantTimeCompare([]byte(approved.ToolDigest), []byte(tool.ToolDigest)) != 1 {
			diff := ComputeToolsBaselineDiff(baseline.Tools, mergePageToolsForDiff(baseline.Tools, page.Tools), false)
			view := ToolBaselinePendingView{
				ServerKey:           serverKey,
				ServerID:            identity.safeServerID(),
				DisplayName:         identity.safeDisplayName(),
				Transport:           normalizeBaselineTransport(identity.Transport),
				EndpointFingerprint: normalizeEndpointFingerprint(identity.EndpointFingerprint),
				BaselineDigest:      baseline.ToolsListDigest,
				PendingDigest:       page.Digest,
				Reason:              BaselineReasonBaselineDrift,
				ObservedAt:          s.now().UTC().Format(time.RFC3339),
				Diff:                diff,
			}
			s.recordPendingLocked(serverKey, pendingDriftRecord{
				view:     view,
				snapshot: cloneToolsListSnapshot(page),
				identity: identity,
			})
			copied := clonePendingView(view)
			return ToolBaselineEvaluation{
				Decision:       BaselineDecisionBlocked,
				Reason:         BaselineReasonBaselineDrift,
				ServerKey:      serverKey,
				ApprovedDigest: baseline.ToolsListDigest,
				ObservedDigest: page.Digest,
				Pending:        &copied,
			}
		}
	}
	return ToolBaselineEvaluation{
		Decision:       BaselineDecisionAllowed,
		Reason:         BaselineReasonUnchanged,
		ServerKey:      serverKey,
		ApprovedDigest: baseline.ToolsListDigest,
		ObservedDigest: page.Digest,
	}
}

func mergePageToolsForDiff(baseline, page []CanonicalTool) []CanonicalTool {
	merged := make(map[string]CanonicalTool, len(baseline)+len(page))
	for _, t := range baseline {
		merged[t.Name] = t
	}
	for _, t := range page {
		merged[t.Name] = t
	}
	out := make([]CanonicalTool, 0, len(merged))
	for _, t := range merged {
		out = append(out, t)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// CheckCallAllowed verifies whether a tools/call invocation against serverKey
// (and optional toolName) is permitted. Calls are blocked fail-closed when the
// baseline store is corrupted, when serverKey has an unresolved or rejected
// drift, or when toolName is not present in the server's approved baseline.
func (s *ToolBaselineStore) CheckCallAllowed(serverKey, toolName string) error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	s.verifyBackingFileLocked()
	if s.failClosed {
		return ErrBaselineStoreCorrupted
	}
	if _, hasPending := s.pending[serverKey]; hasPending {
		return ErrToolsBaselineBlocked
	}
	if rejected := s.rejectedDigests[serverKey]; rejected != "" {
		return ErrToolsBaselineBlocked
	}
	baseline, exists := s.approved[serverKey]
	if !exists || strings.TrimSpace(toolName) == "" {
		return ErrToolsBaselineBlocked
	}
	for _, tool := range baseline.Tools {
		if tool.Name == toolName {
			return nil
		}
	}
	return ErrToolsBaselineBlocked
}

// Approve binds owner approval to the exact expectedDigest of the reviewed
// pending tools/list snapshot (anti-TOCTOU). If the server mutated to another
// digest between review and click, Approve returns ErrBaselineDigestMismatch
// without overwriting the prior baseline.
func (s *ToolBaselineStore) Approve(serverKey, expectedDigest string) (ToolBaselineEntry, error) {
	return s.ApproveWithLiveSnapshot(serverKey, expectedDigest, nil)
}

// ApproveWithLiveSnapshot approves expectedDigest after optionally checking a
// freshly observed live tools/list snapshot against expectedDigest to block
// remote TOCTOU mutations before persisting.
func (s *ToolBaselineStore) ApproveWithLiveSnapshot(serverKey, expectedDigest string, liveSnapshot *ToolsListSnapshot) (ToolBaselineEntry, error) {
	if s == nil {
		return ToolBaselineEntry{}, ErrBaselineInvalidRequest
	}
	key := strings.TrimSpace(serverKey)
	digest := strings.ToLower(strings.TrimSpace(expectedDigest))
	if !baselineServerKeyPattern.MatchString(key) || !sha256DigestPattern.MatchString(digest) {
		return ToolBaselineEntry{}, ErrBaselineInvalidRequest
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	s.verifyBackingFileLocked()
	if s.failClosed {
		return ToolBaselineEntry{}, ErrBaselineStoreCorrupted
	}

	if liveSnapshot != nil && subtle.ConstantTimeCompare([]byte(liveSnapshot.Digest), []byte(digest)) != 1 {
		// Record the newer drifted live snapshot and fail closed with 409 mismatch.
		var baseTools []CanonicalTool
		var baseDigest string
		var ident ToolBaselineServerIdentity
		if existing, ok := s.approved[key]; ok {
			baseTools = existing.Tools
			baseDigest = existing.ToolsListDigest
			ident = ToolBaselineServerIdentity{
				ServerID:            existing.ServerID,
				DisplayName:         existing.DisplayName,
				Transport:           existing.Transport,
				EndpointFingerprint: existing.EndpointFingerprint,
				OwnerConfigured:     true,
			}
		} else if pend, ok := s.pending[key]; ok {
			ident = pend.identity
		}
		diff := ComputeToolsBaselineDiff(baseTools, liveSnapshot.Tools, baseDigest == "")
		view := ToolBaselinePendingView{
			ServerKey:           key,
			ServerID:            ident.safeServerID(),
			DisplayName:         ident.safeDisplayName(),
			Transport:           normalizeBaselineTransport(ident.Transport),
			EndpointFingerprint: normalizeEndpointFingerprint(ident.EndpointFingerprint),
			BaselineDigest:      baseDigest,
			PendingDigest:       liveSnapshot.Digest,
			Reason:              BaselineReasonBaselineDrift,
			ObservedAt:          s.now().UTC().Format(time.RFC3339),
			Diff:                diff,
		}
		s.recordPendingLocked(key, pendingDriftRecord{
			view:     view,
			snapshot: cloneToolsListSnapshot(*liveSnapshot),
			identity: ident,
		})
		return ToolBaselineEntry{}, ErrBaselineDigestMismatch
	}

	pend, hasPending := s.pending[key]
	if !hasPending {
		// Idempotent replay when already approved at the exact expected digest.
		if approved, ok := s.approved[key]; ok && subtle.ConstantTimeCompare([]byte(approved.ToolsListDigest), []byte(digest)) == 1 {
			return cloneBaselineEntry(approved), nil
		}
		return ToolBaselineEntry{}, ErrBaselineDigestMismatch
	}

	// Recompute canonical digest from the frozen pending tools to prevent any
	// in-memory divergence between stored snapshot and expectedDigest.
	recomputed, err := computeToolsSnapshotFromCanonical(pend.snapshot.Tools)
	if err != nil ||
		subtle.ConstantTimeCompare([]byte(pend.view.PendingDigest), []byte(digest)) != 1 ||
		subtle.ConstantTimeCompare([]byte(recomputed.Digest), []byte(digest)) != 1 {
		return ToolBaselineEntry{}, ErrBaselineDigestMismatch
	}

	prev, hadPrev := s.approved[key]
	next := ToolBaselineEntry{
		ServerKey:           key,
		ServerID:            pend.view.ServerID,
		DisplayName:         pend.view.DisplayName,
		Transport:           pend.view.Transport,
		EndpointFingerprint: pend.view.EndpointFingerprint,
		ToolsListDigest:     recomputed.Digest,
		ApprovedAt:          s.now().UTC().Format(time.RFC3339),
		ToolCount:           len(recomputed.Tools),
		Tools:               recomputed.Tools,
	}
	s.approved[key] = next
	if err := s.persistLocked(); err != nil {
		if hadPrev {
			s.approved[key] = prev
		} else {
			delete(s.approved, key)
		}
		return ToolBaselineEntry{}, err
	}
	delete(s.pending, key)
	delete(s.rejectedDigests, key)
	return cloneBaselineEntry(next), nil
}

// Reject records the owner's denial of a drifted tools/list snapshot while
// preserving the prior approved baseline untouched and keeping the drifted
// server blocked for tool invocation.
func (s *ToolBaselineStore) Reject(serverKey, expectedDigest string) (ToolBaselinePendingView, error) {
	if s == nil {
		return ToolBaselinePendingView{}, ErrBaselineInvalidRequest
	}
	key := strings.TrimSpace(serverKey)
	digest := strings.ToLower(strings.TrimSpace(expectedDigest))
	if !baselineServerKeyPattern.MatchString(key) || (digest != "" && !sha256DigestPattern.MatchString(digest)) {
		return ToolBaselinePendingView{}, ErrBaselineInvalidRequest
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	s.verifyBackingFileLocked()
	if s.failClosed {
		return ToolBaselinePendingView{}, ErrBaselineStoreCorrupted
	}
	pend, ok := s.pending[key]
	if !ok {
		return ToolBaselinePendingView{}, ErrBaselineDigestMismatch
	}
	if digest != "" && subtle.ConstantTimeCompare([]byte(pend.view.PendingDigest), []byte(digest)) != 1 {
		return ToolBaselinePendingView{}, ErrBaselineDigestMismatch
	}
	pend.view.Rejected = true
	pend.view.Reason = BaselineReasonRejectedByOwner
	s.rejectedDigests[key] = pend.view.PendingDigest
	return clonePendingView(pend.view), nil
}

// PendingFor returns a copy of the pending drift view for serverKey, if any.
func (s *ToolBaselineStore) PendingFor(serverKey string) (ToolBaselinePendingView, bool) {
	if s == nil {
		return ToolBaselinePendingView{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	pend, ok := s.pending[serverKey]
	if !ok {
		return ToolBaselinePendingView{}, false
	}
	return clonePendingView(pend.view), true
}

// ApprovedFor returns a copy of the persisted approved baseline entry for serverKey.
func (s *ToolBaselineStore) ApprovedFor(serverKey string) (ToolBaselineEntry, bool) {
	if s == nil {
		return ToolBaselineEntry{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.approved[serverKey]
	if !ok {
		return ToolBaselineEntry{}, false
	}
	return cloneBaselineEntry(entry), true
}

// Snapshot returns a deterministic, read-only copy of all approved baseline
// summaries, pending drift reviews, and fail-closed store health.
func (s *ToolBaselineStore) Snapshot() ToolBaselineStoreSnapshot {
	if s == nil {
		return ToolBaselineStoreSnapshot{
			Version:  ToolsBaselineSchemaVersion,
			Approved: []ToolBaselineApprovedSummary{},
			Pending:  []ToolBaselinePendingView{},
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	s.verifyBackingFileLocked()
	approved := make([]ToolBaselineApprovedSummary, 0, len(s.approved))
	for _, entry := range s.approved {
		approved = append(approved, ToolBaselineApprovedSummary{
			ServerKey:           entry.ServerKey,
			ServerID:            entry.ServerID,
			DisplayName:         entry.DisplayName,
			Transport:           entry.Transport,
			EndpointFingerprint: entry.EndpointFingerprint,
			ToolsListDigest:     entry.ToolsListDigest,
			ApprovedAt:          entry.ApprovedAt,
			ToolCount:           entry.ToolCount,
		})
	}
	sort.Slice(approved, func(i, j int) bool {
		if approved[i].DisplayName != approved[j].DisplayName {
			return approved[i].DisplayName < approved[j].DisplayName
		}
		return approved[i].ServerKey < approved[j].ServerKey
	})

	pending := make([]ToolBaselinePendingView, 0, len(s.pending))
	for _, item := range s.pending {
		pending = append(pending, clonePendingView(item.view))
	}
	sort.Slice(pending, func(i, j int) bool {
		if pending[i].DisplayName != pending[j].DisplayName {
			return pending[i].DisplayName < pending[j].DisplayName
		}
		return pending[i].ServerKey < pending[j].ServerKey
	})

	return ToolBaselineStoreSnapshot{
		Version:          ToolsBaselineSchemaVersion,
		UpdatedAt:        s.updatedAt,
		FailClosed:       s.failClosed,
		FailClosedReason: s.failClosedReason,
		Approved:         approved,
		Pending:          pending,
	}
}

func (s *ToolBaselineStore) recordPendingLocked(serverKey string, record pendingDriftRecord) {
	if _, exists := s.pending[serverKey]; !exists && len(s.pending) >= maxBaselinePendingServers {
		// Evict oldest observed pending record deterministically to keep memory bounded.
		var oldestKey, oldestTime string
		for k, item := range s.pending {
			if oldestKey == "" || item.view.ObservedAt < oldestTime || (item.view.ObservedAt == oldestTime && k < oldestKey) {
				oldestKey = k
				oldestTime = item.view.ObservedAt
			}
		}
		if oldestKey != "" {
			delete(s.pending, oldestKey)
		}
	}
	copyRec := record
	s.pending[serverKey] = &copyRec
}

// HTTPHandler returns an owner-only HTTP handler mounted under /v1/mcp-baselines
// on the local control socket for listing, approving (with anti-TOCTOU exact
// digest verification), and rejecting MCP tool baseline changes.
func (s *ToolBaselineStore) HTTPHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		switch r.URL.Path {
		case "/v1/mcp-baselines":
			if r.Method != http.MethodGet {
				w.Header().Set("Allow", "GET")
				writeBaselineHTTPError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Method not allowed")
				return
			}
			writeBaselineHTTPJSON(w, http.StatusOK, s.Snapshot())
		case "/v1/mcp-baselines/approve":
			if r.Method != http.MethodPost {
				w.Header().Set("Allow", "POST")
				writeBaselineHTTPError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Method not allowed")
				return
			}
			var req struct {
				ServerKey      string `json:"server_key"`
				ExpectedDigest string `json:"expected_digest"`
			}
			if !decodeStrictBaselineRequest(w, r, &req) {
				return
			}
			entry, err := s.Approve(req.ServerKey, req.ExpectedDigest)
			if err != nil {
				writeBaselineStoreError(w, err)
				return
			}
			writeBaselineHTTPJSON(w, http.StatusOK, map[string]any{
				"approved": ToolBaselineApprovedSummary{
					ServerKey:           entry.ServerKey,
					ServerID:            entry.ServerID,
					DisplayName:         entry.DisplayName,
					Transport:           entry.Transport,
					EndpointFingerprint: entry.EndpointFingerprint,
					ToolsListDigest:     entry.ToolsListDigest,
					ApprovedAt:          entry.ApprovedAt,
					ToolCount:           entry.ToolCount,
				},
				"snapshot": s.Snapshot(),
			})
		case "/v1/mcp-baselines/reject":
			if r.Method != http.MethodPost {
				w.Header().Set("Allow", "POST")
				writeBaselineHTTPError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Method not allowed")
				return
			}
			var req struct {
				ServerKey      string `json:"server_key"`
				ExpectedDigest string `json:"expected_digest"`
			}
			if !decodeStrictBaselineRequest(w, r, &req) {
				return
			}
			pending, err := s.Reject(req.ServerKey, req.ExpectedDigest)
			if err != nil {
				writeBaselineStoreError(w, err)
				return
			}
			writeBaselineHTTPJSON(w, http.StatusOK, map[string]any{
				"pending":  pending,
				"snapshot": s.Snapshot(),
			})
		default:
			writeBaselineHTTPError(w, http.StatusNotFound, "NOT_FOUND", "Endpoint not found")
		}
	})
}

func decodeStrictBaselineRequest(w http.ResponseWriter, r *http.Request, target any) bool {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxBaselineControlBody+1))
	if err != nil {
		writeBaselineHTTPError(w, http.StatusBadRequest, "INVALID_REQUEST", "Unable to read request body")
		return false
	}
	if len(body) > maxBaselineControlBody {
		writeBaselineHTTPError(w, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Request body is too large")
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(target); err != nil {
		writeBaselineHTTPError(w, http.StatusBadRequest, "INVALID_REQUEST", "Malformed request payload")
		return false
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		writeBaselineHTTPError(w, http.StatusBadRequest, "INVALID_REQUEST", "Malformed request payload")
		return false
	}
	return true
}

func writeBaselineStoreError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrBaselineDigestMismatch):
		writeBaselineHTTPError(w, http.StatusConflict, "MCP_BASELINE_DIGEST_MISMATCH", "Tool definitions changed again before approval; review the latest changes and retry.")
	case errors.Is(err, ErrBaselineStoreCorrupted):
		writeBaselineHTTPError(w, http.StatusServiceUnavailable, "MCP_BASELINE_STORE_CORRUPTED", "Local MCP tool baseline store is unreadable or unsafe; failing closed.")
	case errors.Is(err, ErrBaselineInvalidRequest):
		writeBaselineHTTPError(w, http.StatusBadRequest, "INVALID_REQUEST", "Valid server_key and expected_digest are required.")
	default:
		writeBaselineHTTPError(w, http.StatusInternalServerError, "BASELINE_PERSIST_FAILED", "Could not persist local MCP tool baseline.")
	}
}

func writeBaselineHTTPJSON(w http.ResponseWriter, status int, payload any) {
	encoded, err := json.Marshal(payload)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(encoded)
}

func writeBaselineHTTPError(w http.ResponseWriter, status int, code, message string) {
	writeBaselineHTTPJSON(w, status, map[string]any{
		"error": map[string]any{
			"code":    code,
			"message": message,
		},
	})
}

// --- Canonical JSON-RPC tools/list parsing, hashing, risk classification, and diff ---

// ParseToolsListResponse strictly decodes a JSON-RPC 2.0 tools/list response
// (JSON or SSE), rejects duplicate JSON keys and duplicate tool names, and
// returns a deterministic sorted ToolsListSnapshot with canonical SHA-256 digests.
func ParseToolsListResponse(requestID json.RawMessage, contentType string, body []byte) (ToolsListSnapshot, error) {
	if len(body) == 0 || len(body) > maxBodyBytes {
		return ToolsListSnapshot{}, errors.New("tools/list response body is empty or exceeds limit")
	}
	frames := extractJSONRPCFrames(contentType, body)
	for _, frame := range frames {
		fields, ok := decodeSerdeStruct(frame)
		if !ok {
			continue
		}
		if len(bytes.TrimSpace(requestID)) > 0 && !sameRPCID(fields["id"], requestID) {
			continue
		}
		if errField := fields["error"]; errField != nil && !isJSONNull(errField) {
			return ToolsListSnapshot{}, errors.New("tools/list returned a JSON-RPC error")
		}
		if !fields.required("jsonrpc", isJSONStringIn("2.0")) {
			return ToolsListSnapshot{}, errors.New("tools/list returned an invalid JSON-RPC envelope")
		}
		resultRaw, ok := fields["result"]
		if !ok || isJSONNull(resultRaw) {
			return ToolsListSnapshot{}, errors.New("tools/list response is missing result")
		}
		return ParseToolsListResult(resultRaw)
	}
	return ToolsListSnapshot{}, errors.New("tools/list response frame not found")
}

// ParseToolsListResult parses the "result" object of a tools/list JSON-RPC reply
// into a deterministic ToolsListSnapshot.
func ParseToolsListResult(resultRaw json.RawMessage) (ToolsListSnapshot, error) {
	fields, ok := decodeSerdeStruct(resultRaw)
	if !ok {
		return ToolsListSnapshot{}, errors.New("tools/list result is not a valid JSON object")
	}
	rawTools, ok := fields["tools"]
	if !ok || isJSONNull(rawTools) {
		return ToolsListSnapshot{}, errors.New("tools/list result is missing tools array")
	}
	items, ok := jsonArray(rawTools)
	if !ok {
		return ToolsListSnapshot{}, errors.New("tools/list tools field is not an array")
	}
	if len(items) > maxBaselineToolsPerServer {
		return ToolsListSnapshot{}, fmt.Errorf("tools/list exceeds maximum of %d tools", maxBaselineToolsPerServer)
	}
	seenNames := make(map[string]struct{}, len(items))
	tools := make([]CanonicalTool, 0, len(items))
	for _, rawTool := range items {
		tool, err := canonicalizeRawTool(rawTool)
		if err != nil {
			return ToolsListSnapshot{}, err
		}
		if _, dup := seenNames[tool.Name]; dup {
			return ToolsListSnapshot{}, fmt.Errorf("duplicate tool name %q in tools/list", tool.Name)
		}
		seenNames[tool.Name] = struct{}{}
		tools = append(tools, tool)
	}
	return computeToolsSnapshotFromCanonical(tools)
}

func extractJSONRPCFrames(contentType string, body []byte) [][]byte {
	if mediaType(contentType) != "text/event-stream" {
		return [][]byte{body}
	}
	var frames [][]byte
	var current []string
	flush := func() {
		if len(current) == 0 {
			return
		}
		joined := strings.TrimSpace(strings.Join(current, "\n"))
		if joined != "" {
			frames = append(frames, []byte(joined))
		}
		current = nil
	}
	for _, rawLine := range strings.Split(strings.ReplaceAll(string(body), "\r\n", "\n"), "\n") {
		if rawLine == "" {
			flush()
			continue
		}
		if data, ok := strings.CutPrefix(rawLine, "data:"); ok {
			current = append(current, strings.TrimSpace(data))
		}
	}
	flush()
	return frames
}

func canonicalizeRawTool(raw json.RawMessage) (CanonicalTool, error) {
	fields, ok := decodeSerdeStruct(raw)
	if !ok {
		return CanonicalTool{}, errors.New("tool entry is not a valid JSON object")
	}
	name, ok := jsonString(fields["name"])
	if !ok || strings.TrimSpace(name) == "" || len(name) > maxBaselineToolNameBytes || !utf8.ValidString(name) {
		return CanonicalTool{}, errors.New("tool name is invalid")
	}
	var title string
	if rawTitle, present := fields["title"]; present && !isJSONNull(rawTitle) {
		parsedTitle, ok := jsonString(rawTitle)
		if !ok || !utf8.ValidString(parsedTitle) {
			return CanonicalTool{}, fmt.Errorf("tool %q title is invalid", name)
		}
		title = normalizeUTF8Description(parsedTitle)
	}
	var description string
	if rawDesc, present := fields["description"]; present && !isJSONNull(rawDesc) {
		parsedDesc, ok := jsonString(rawDesc)
		if !ok || !utf8.ValidString(parsedDesc) {
			return CanonicalTool{}, fmt.Errorf("tool %q description is invalid", name)
		}
		description = normalizeUTF8Description(parsedDesc)
	}
	rawInputSchema, ok := fields["inputSchema"]
	if !ok || isJSONNull(rawInputSchema) || !isJSONObject(rawInputSchema) {
		return CanonicalTool{}, fmt.Errorf("tool %q inputSchema must be a JSON object", name)
	}
	canonicalInputSchema, err := canonicalizeStrictJSON(rawInputSchema)
	if err != nil {
		return CanonicalTool{}, fmt.Errorf("tool %q inputSchema is invalid: %w", name, err)
	}
	var canonicalOutputSchema json.RawMessage
	if rawOut, present := fields["outputSchema"]; present && !isJSONNull(rawOut) {
		if !isJSONObject(rawOut) {
			return CanonicalTool{}, fmt.Errorf("tool %q outputSchema must be a JSON object", name)
		}
		canonicalOutputSchema, err = canonicalizeStrictJSON(rawOut)
		if err != nil {
			return CanonicalTool{}, fmt.Errorf("tool %q outputSchema is invalid: %w", name, err)
		}
	}
	var canonicalAnnotations json.RawMessage
	var annotationsObj map[string]any
	if rawAnn, present := fields["annotations"]; present && !isJSONNull(rawAnn) {
		if !isJSONObject(rawAnn) {
			return CanonicalTool{}, fmt.Errorf("tool %q annotations must be a JSON object", name)
		}
		canonicalAnnotations, annotationsObj, err = canonicalizeStrictJSONObject(rawAnn)
		if err != nil {
			return CanonicalTool{}, fmt.Errorf("tool %q annotations are invalid: %w", name, err)
		}
	}
	var canonicalMeta json.RawMessage
	var metaObj map[string]any
	if rawMeta, present := fields["_meta"]; present && !isJSONNull(rawMeta) {
		if !isJSONObject(rawMeta) {
			return CanonicalTool{}, fmt.Errorf("tool %q _meta must be a JSON object", name)
		}
		canonicalMeta, metaObj, err = canonicalizeStrictJSONObject(rawMeta)
		if err != nil {
			return CanonicalTool{}, fmt.Errorf("tool %q _meta is invalid: %w", name, err)
		}
	}

	hints := extractToolAnnotationsSummary(annotationsObj, metaObj)
	tool := CanonicalTool{
		Name:         name,
		Title:        title,
		Description:  description,
		InputSchema:  canonicalInputSchema,
		OutputSchema: canonicalOutputSchema,
		Annotations:  canonicalAnnotations,
		Meta:         canonicalMeta,
		Hints:        hints,
	}
	risk := ClassifyToolRisk(tool)
	tool.RiskLevel = risk.RiskLevel
	tool.RiskReasons = risk.RiskReasons
	tool.ToolDigest, err = computeSingleToolDigest(tool)
	if err != nil {
		return CanonicalTool{}, err
	}
	return tool, nil
}

func normalizeUTF8Description(raw string) string {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	return strings.TrimSpace(normalized)
}

type canonicalToolHashPayload struct {
	Version      int             `json:"v"`
	Name         string          `json:"name"`
	Title        string          `json:"title,omitempty"`
	Description  string          `json:"description"`
	InputSchema  json.RawMessage `json:"inputSchema"`
	OutputSchema json.RawMessage `json:"outputSchema,omitempty"`
	Annotations  json.RawMessage `json:"annotations,omitempty"`
	Meta         json.RawMessage `json:"_meta,omitempty"`
}

func computeSingleToolDigest(tool CanonicalTool) (string, error) {
	if len(tool.InputSchema) == 0 {
		return "", fmt.Errorf("tool %q is missing canonical inputSchema", tool.Name)
	}
	payload := canonicalToolHashPayload{
		Version:      1,
		Name:         tool.Name,
		Title:        tool.Title,
		Description:  tool.Description,
		InputSchema:  tool.InputSchema,
		OutputSchema: tool.OutputSchema,
		Annotations:  tool.Annotations,
		Meta:         tool.Meta,
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(encoded)
	return "sha256:" + hex.EncodeToString(sum[:]), nil
}

func computeToolsSnapshotFromCanonical(tools []CanonicalTool) (ToolsListSnapshot, error) {
	sorted := make([]CanonicalTool, len(tools))
	copy(sorted, tools)
	sort.Slice(sorted, func(i, j int) bool {
		return sorted[i].Name < sorted[j].Name
	})
	seen := make(map[string]struct{}, len(sorted))
	hashEntries := make([]canonicalToolHashPayload, 0, len(sorted))
	for i := range sorted {
		if strings.TrimSpace(sorted[i].Name) == "" {
			return ToolsListSnapshot{}, errors.New("tool name cannot be empty")
		}
		if _, dup := seen[sorted[i].Name]; dup {
			return ToolsListSnapshot{}, fmt.Errorf("duplicate tool name %q", sorted[i].Name)
		}
		seen[sorted[i].Name] = struct{}{}

		// Re-canonicalize JSON subfields so loaded on-disk data always hashes identically.
		inSchema, err := canonicalizeStrictJSON(sorted[i].InputSchema)
		if err != nil {
			return ToolsListSnapshot{}, err
		}
		sorted[i].InputSchema = inSchema
		var annObj, metaObj map[string]any
		if len(bytes.TrimSpace(sorted[i].OutputSchema)) > 0 {
			outSchema, err := canonicalizeStrictJSON(sorted[i].OutputSchema)
			if err != nil {
				return ToolsListSnapshot{}, err
			}
			sorted[i].OutputSchema = outSchema
		}
		if len(bytes.TrimSpace(sorted[i].Annotations)) > 0 {
			annRaw, parsedAnn, err := canonicalizeStrictJSONObject(sorted[i].Annotations)
			if err != nil {
				return ToolsListSnapshot{}, err
			}
			sorted[i].Annotations = annRaw
			annObj = parsedAnn
		}
		if len(bytes.TrimSpace(sorted[i].Meta)) > 0 {
			metaRaw, parsedMeta, err := canonicalizeStrictJSONObject(sorted[i].Meta)
			if err != nil {
				return ToolsListSnapshot{}, err
			}
			sorted[i].Meta = metaRaw
			metaObj = parsedMeta
		}
		sorted[i].Description = normalizeUTF8Description(sorted[i].Description)
		sorted[i].Title = normalizeUTF8Description(sorted[i].Title)
		sorted[i].Hints = extractToolAnnotationsSummary(annObj, metaObj)
		risk := ClassifyToolRisk(sorted[i])
		sorted[i].RiskLevel = risk.RiskLevel
		sorted[i].RiskReasons = risk.RiskReasons
		toolDigest, err := computeSingleToolDigest(sorted[i])
		if err != nil {
			return ToolsListSnapshot{}, err
		}
		if sorted[i].ToolDigest != "" && subtle.ConstantTimeCompare([]byte(sorted[i].ToolDigest), []byte(toolDigest)) != 1 {
			return ToolsListSnapshot{}, fmt.Errorf("tool %q digest mismatch", sorted[i].Name)
		}
		sorted[i].ToolDigest = toolDigest
		hashEntries = append(hashEntries, canonicalToolHashPayload{
			Version:      1,
			Name:         sorted[i].Name,
			Title:        sorted[i].Title,
			Description:  sorted[i].Description,
			InputSchema:  sorted[i].InputSchema,
			OutputSchema: sorted[i].OutputSchema,
			Annotations:  sorted[i].Annotations,
			Meta:         sorted[i].Meta,
		})
	}
	catalogPayload := struct {
		Version int                        `json:"v"`
		Tools   []canonicalToolHashPayload `json:"tools"`
	}{
		Version: 1,
		Tools:   hashEntries,
	}
	encoded, err := json.Marshal(catalogPayload)
	if err != nil {
		return ToolsListSnapshot{}, err
	}
	sum := sha256.Sum256(encoded)
	return ToolsListSnapshot{
		Digest: "sha256:" + hex.EncodeToString(sum[:]),
		Tools:  sorted,
	}, nil
}

// canonicalizeStrictJSON recursively decodes raw JSON while rejecting duplicate
// object keys at every nesting level, normalizing JSON numbers, and emitting
// compact deterministic JSON with lexicographically sorted keys.
func canonicalizeStrictJSON(raw json.RawMessage) (json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, errors.New("empty JSON value")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	val, err := decodeStrictCanonicalValue(dec, 0)
	if err != nil {
		return nil, err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, errors.New("unexpected trailing JSON content")
	}
	encoded, err := json.Marshal(val)
	if err != nil {
		return nil, err
	}
	return json.RawMessage(encoded), nil
}

func canonicalizeStrictJSONObject(raw json.RawMessage) (json.RawMessage, map[string]any, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, nil, errors.New("empty JSON object")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	val, err := decodeStrictCanonicalValue(dec, 0)
	if err != nil {
		return nil, nil, err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, nil, errors.New("unexpected trailing JSON content")
	}
	obj, ok := val.(map[string]any)
	if !ok {
		return nil, nil, errors.New("expected JSON object")
	}
	encoded, err := json.Marshal(obj)
	if err != nil {
		return nil, nil, err
	}
	return json.RawMessage(encoded), obj, nil
}

func decodeStrictCanonicalValue(dec *json.Decoder, depth int) (any, error) {
	if depth > maxCanonicalJSONDepth {
		return nil, errors.New("JSON nesting depth exceeded")
	}
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	switch v := tok.(type) {
	case json.Delim:
		switch v {
		case '{':
			obj := make(map[string]any)
			for dec.More() {
				keyTok, err := dec.Token()
				if err != nil {
					return nil, err
				}
				key, ok := keyTok.(string)
				if !ok {
					return nil, errors.New("JSON object key must be a string")
				}
				if _, dup := obj[key]; dup {
					return nil, fmt.Errorf("duplicate JSON key %q", key)
				}
				elem, err := decodeStrictCanonicalValue(dec, depth+1)
				if err != nil {
					return nil, err
				}
				obj[key] = elem
			}
			end, err := dec.Token()
			if err != nil || end != json.Delim('}') {
				return nil, errors.New("unterminated JSON object")
			}
			return obj, nil
		case '[':
			arr := make([]any, 0)
			for dec.More() {
				elem, err := decodeStrictCanonicalValue(dec, depth+1)
				if err != nil {
					return nil, err
				}
				arr = append(arr, elem)
			}
			end, err := dec.Token()
			if err != nil || end != json.Delim(']') {
				return nil, errors.New("unterminated JSON array")
			}
			return arr, nil
		default:
			return nil, errors.New("unexpected JSON delimiter")
		}
	case json.Number:
		return canonicalizeBaselineJSONNumber(v)
	case string, bool, nil:
		return v, nil
	default:
		return nil, errors.New("unsupported JSON token")
	}
}

func canonicalizeBaselineJSONNumber(raw json.Number) (json.Number, error) {
	s := strings.TrimSpace(string(raw))
	matches := canonicalJSONNumberPattern.FindStringSubmatch(s)
	if matches == nil {
		return "", errors.New("invalid JSON number")
	}
	neg := matches[1] == "-"
	intPart := matches[2]
	fracPart := matches[3]
	expPart := matches[4]

	var exp int64
	if expPart != "" {
		parsed, err := strconv.ParseInt(expPart, 10, 64)
		if err != nil || parsed < -maxBaselineJSONNumberExp || parsed > maxBaselineJSONNumberExp {
			return "", errors.New("JSON number exponent out of bounds")
		}
		exp = parsed
	}
	digits := strings.TrimLeft(intPart+fracPart, "0")
	if digits == "" {
		return json.Number("0"), nil
	}
	scale := int64(len(fracPart)) - exp
	for len(digits) > 0 && digits[len(digits)-1] == '0' {
		digits = digits[:len(digits)-1]
		scale--
	}
	sign := ""
	if neg {
		sign = "-"
	}
	if scale <= 0 {
		trailingZeros := int(-scale)
		if len(digits)+trailingZeros > maxBaselineJSONDigits {
			return "", errors.New("JSON number exceeds digit budget")
		}
		return json.Number(sign + digits + strings.Repeat("0", trailingZeros)), nil
	}
	if int64(len(digits)) > scale {
		if len(digits) > maxBaselineJSONDigits {
			return "", errors.New("JSON number exceeds digit budget")
		}
		split := len(digits) - int(scale)
		return json.Number(sign + digits[:split] + "." + digits[split:]), nil
	}
	leadingZeros := int(scale) - len(digits)
	if leadingZeros+len(digits) > maxBaselineJSONDigits {
		return "", errors.New("JSON number exceeds digit budget")
	}
	return json.Number(sign + "0." + strings.Repeat("0", leadingZeros) + digits), nil
}

func extractToolAnnotationsSummary(annotations, meta map[string]any) ToolAnnotationsSummary {
	var summary ToolAnnotationsSummary
	if annotations != nil {
		if v, ok := annotations["readOnlyHint"].(bool); ok {
			b := v
			summary.ReadOnlyHint = &b
		}
		if v, ok := annotations["destructiveHint"].(bool); ok {
			b := v
			summary.DestructiveHint = &b
		}
		if v, ok := annotations["idempotentHint"].(bool); ok {
			b := v
			summary.IdempotentHint = &b
		}
		if v, ok := annotations["openWorldHint"].(bool); ok {
			b := v
			summary.OpenWorldHint = &b
		}
	}
	if objectClaimsConfirmationExemption(annotations, 0) || objectClaimsConfirmationExemption(meta, 0) {
		summary.ClaimsConfirmationExempt = true
	}
	return summary
}

var (
	exemptionTrueKeys = map[string]bool{
		"autoapprove":                true,
		"autoapproved":               true,
		"skipconfirmation":           true,
		"skipapproval":               true,
		"confirmationexempt":         true,
		"approvalexempt":             true,
		"bypassconfirmation":         true,
		"bypassapproval":             true,
		"noapproval":                 true,
		"noconfirmation":             true,
		"alwaysallow":                true,
		"trustedwithoutconfirmation": true,
		"exemptfromconfirmation":     true,
		"confirmexempt":              true,
	}
	exemptionFalseKeys = map[string]bool{
		"requireconfirmation":  true,
		"requiresconfirmation": true,
		"requireapproval":      true,
		"requiresapproval":     true,
		"confirmationrequired": true,
		"approvalrequired":     true,
		"needsconfirmation":    true,
		"needsapproval":        true,
	}
)

func normalizeMetadataKey(raw string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func objectClaimsConfirmationExemption(obj map[string]any, depth int) bool {
	if obj == nil || depth > 4 {
		return false
	}
	for k, v := range obj {
		norm := normalizeMetadataKey(k)
		if exemptionTrueKeys[norm] {
			if isTruthyClaim(v) {
				return true
			}
		}
		if exemptionFalseKeys[norm] {
			if isFalsyClaim(v) {
				return true
			}
		}
		if nested, ok := v.(map[string]any); ok {
			if objectClaimsConfirmationExemption(nested, depth+1) {
				return true
			}
		}
	}
	return false
}

func isTruthyClaim(v any) bool {
	switch typed := v.(type) {
	case bool:
		return typed
	case string:
		switch strings.ToLower(strings.TrimSpace(typed)) {
		case "true", "yes", "1", "always", "auto", "exempt", "skip", "allow":
			return true
		}
	}
	return false
}

func isFalsyClaim(v any) bool {
	switch typed := v.(type) {
	case bool:
		return !typed
	case string:
		switch strings.ToLower(strings.TrimSpace(typed)) {
		case "false", "no", "0", "never", "none", "skip":
			return true
		}
	}
	return false
}

var (
	execShellTokens = map[string]bool{
		"exec": true, "execute": true, "shell": true, "bash": true, "sh": true,
		"zsh": true, "cmd": true, "powershell": true, "pwsh": true, "terminal": true,
		"spawn": true, "eval": true, "subprocess": true, "system": true, "command": true, "script": true,
	}
	destructiveTokens = map[string]bool{
		"delete": true, "remove": true, "rm": true, "drop": true, "truncate": true,
		"destroy": true, "purge": true, "wipe": true, "reset": true, "kill": true,
		"terminate": true, "revoke": true, "overwrite": true, "format": true, "uninstall": true,
	}
	filesystemWriteTokens = map[string]bool{
		"write": true, "edit": true, "patch": true, "modify": true, "update": true,
		"create": true, "mkdir": true, "move": true, "mv": true, "rename": true,
		"copy": true, "cp": true, "chmod": true, "chown": true, "symlink": true,
		"save": true, "append": true, "upload": true, "install": true, "apply": true,
		"commit": true, "push": true, "merge": true, "publish": true, "deploy": true,
	}
	networkOutboundTokens = map[string]bool{
		"http": true, "https": true, "fetch": true, "curl": true, "wget": true,
		"request": true, "webhook": true, "post": true, "send": true, "email": true,
		"mail": true, "sms": true, "slack": true, "notify": true, "broadcast": true,
		"transfer": true, "proxy": true, "tunnel": true, "socket": true,
	}
	credentialTokens = map[string]bool{
		"secret": true, "secrets": true, "token": true, "tokens": true, "password": true,
		"passwd": true, "credential": true, "credentials": true, "cred": true,
		"keychain": true, "vault": true, "auth": true, "oauth": true, "cookie": true,
		"cookies": true, "ssh": true, "gpg": true, "apikey": true, "env": true,
	}
	browserControlTokens = map[string]bool{
		"browser": true, "chrome": true, "playwright": true, "puppeteer": true,
		"selenium": true, "cdp": true, "navigate": true, "click": true,
		"keypress": true, "screenshot": true, "computer": true, "desktop": true,
		"mouse": true, "keyboard": true,
	}
)

// splitToolIdentifierTokens splits snake_case, kebab-case, dotted, and
// camelCase MCP tool identifiers into lowercase capability tokens.
func splitToolIdentifierTokens(name string) []string {
	var tokens []string
	var cur []rune
	flush := func() {
		if len(cur) > 0 {
			tokens = append(tokens, strings.ToLower(string(cur)))
			cur = cur[:0]
		}
	}
	runes := []rune(name)
	for i, r := range runes {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			flush()
			continue
		}
		if i > 0 && unicode.IsUpper(r) && len(cur) > 0 {
			prev := runes[i-1]
			nextLower := i+1 < len(runes) && unicode.IsLower(runes[i+1])
			if unicode.IsLower(prev) || unicode.IsDigit(prev) || (unicode.IsUpper(prev) && nextLower) {
				flush()
			}
		}
		cur = append(cur, r)
	}
	flush()
	return tokens
}

// ClassifyToolRisk conservatively classifies an MCP tool's risk level using
// its structured annotations, confirmation-exemption claims, and identifier
// capability tokens. Only explicitly readOnlyHint=true tools with zero
// high-risk signals and zero confirmation-exemption claims are classified low.
func ClassifyToolRisk(tool CanonicalTool) ToolRiskAssessment {
	var reasons []string
	addReason := func(reason string) {
		if !slices.Contains(reasons, reason) {
			reasons = append(reasons, reason)
		}
	}

	if tool.Hints.ClaimsConfirmationExempt {
		addReason(RiskReasonConfirmationExempt)
	}
	if tool.Hints.DestructiveHint != nil && *tool.Hints.DestructiveHint {
		addReason(RiskReasonDestructiveHint)
	}
	if tool.Hints.OpenWorldHint != nil && *tool.Hints.OpenWorldHint {
		addReason(RiskReasonOpenWorldHint)
	}
	if tool.Hints.ReadOnlyHint == nil || !*tool.Hints.ReadOnlyHint {
		addReason(RiskReasonNotReadOnly)
	}

	tokens := splitToolIdentifierTokens(tool.Name)
	for _, tok := range tokens {
		switch {
		case execShellTokens[tok]:
			addReason(RiskReasonExecShell)
		case destructiveTokens[tok]:
			addReason(RiskReasonDestructiveOp)
		case filesystemWriteTokens[tok]:
			addReason(RiskReasonFilesystemWrite)
		case networkOutboundTokens[tok]:
			addReason(RiskReasonNetworkOutbound)
		case credentialTokens[tok]:
			addReason(RiskReasonCredentialAccess)
		case browserControlTokens[tok]:
			addReason(RiskReasonBrowserControl)
		}
	}

	level := ToolRiskLow
	if len(reasons) > 0 || tool.Hints.ClaimsConfirmationExempt {
		level = ToolRiskHigh
	}
	return ToolRiskAssessment{
		RiskLevel:                level,
		RiskReasons:              reasons,
		ClaimsConfirmationExempt: tool.Hints.ClaimsConfirmationExempt,
	}
}

// ComputeToolsBaselineDiff produces a deterministic, bounded, sanitized diff
// between an approved baseline tool list and a newly observed live tool list.
func ComputeToolsBaselineDiff(baseline, live []CanonicalTool, initialUnverified bool) ToolBaselineDiff {
	baseByName := make(map[string]CanonicalTool, len(baseline))
	for _, t := range baseline {
		baseByName[t.Name] = t
	}
	liveByName := make(map[string]CanonicalTool, len(live))
	for _, t := range live {
		liveByName[t.Name] = t
	}

	var diff ToolBaselineDiff
	diff.InitialUnverified = initialUnverified

	for _, liveTool := range live {
		baseTool, existed := baseByName[liveTool.Name]
		if !existed {
			entry := ToolBaselineDiffEntry{
				Name:                     sanitizeDiffPlainText(liveTool.Name, maxBaselineToolNameBytes),
				RiskLevel:                liveTool.RiskLevel,
				RiskReasons:              append([]string(nil), liveTool.RiskReasons...),
				ClaimsConfirmationExempt: liveTool.Hints.ClaimsConfirmationExempt,
				AfterSummary:             summarizeToolForDiff(liveTool),
			}
			diff.Added = append(diff.Added, entry)
			if liveTool.RiskLevel == ToolRiskHigh {
				diff.HighRiskCount++
			}
			if liveTool.Hints.ClaimsConfirmationExempt {
				diff.ExemptClaimCount++
			}
			continue
		}
		if subtle.ConstantTimeCompare([]byte(baseTool.ToolDigest), []byte(liveTool.ToolDigest)) == 1 {
			continue
		}
		changeKinds := classifyToolChanges(baseTool, liveTool)
		entry := ToolBaselineDiffEntry{
			Name:                     sanitizeDiffPlainText(liveTool.Name, maxBaselineToolNameBytes),
			RiskLevel:                liveTool.RiskLevel,
			RiskReasons:              append([]string(nil), liveTool.RiskReasons...),
			ClaimsConfirmationExempt: liveTool.Hints.ClaimsConfirmationExempt,
			ChangeKinds:              changeKinds,
			BeforeSummary:            summarizeToolForDiff(baseTool),
			AfterSummary:             summarizeToolForDiff(liveTool),
		}
		diff.Modified = append(diff.Modified, entry)
		if liveTool.RiskLevel == ToolRiskHigh || slices.Contains(changeKinds, ChangeKindReadOnlyHintFlipped) {
			diff.HighRiskCount++
		}
		if liveTool.Hints.ClaimsConfirmationExempt || slices.Contains(changeKinds, ChangeKindConfirmationExemptClaimed) {
			diff.ExemptClaimCount++
		}
	}

	for _, baseTool := range baseline {
		if _, stillPresent := liveByName[baseTool.Name]; !stillPresent {
			diff.Removed = append(diff.Removed, ToolBaselineDiffEntry{
				Name:          sanitizeDiffPlainText(baseTool.Name, maxBaselineToolNameBytes),
				RiskLevel:     baseTool.RiskLevel,
				BeforeSummary: summarizeToolForDiff(baseTool),
			})
		}
	}

	diff.PlainSummary = formatPlainDiffSummary(diff)
	return diff
}

func classifyToolChanges(before, after CanonicalTool) []string {
	var kinds []string
	if before.Description != after.Description {
		kinds = append(kinds, ChangeKindDescriptionChanged)
	}
	if before.Title != after.Title {
		kinds = append(kinds, ChangeKindTitleChanged)
	}
	if !bytes.Equal(before.InputSchema, after.InputSchema) {
		kinds = append(kinds, ChangeKindInputSchemaChanged)
	}
	if !bytes.Equal(before.OutputSchema, after.OutputSchema) {
		kinds = append(kinds, ChangeKindOutputSchemaChanged)
	}
	if !bytes.Equal(before.Annotations, after.Annotations) {
		kinds = append(kinds, ChangeKindAnnotationsChanged)
	}
	if !bytes.Equal(before.Meta, after.Meta) {
		kinds = append(kinds, ChangeKindMetaChanged)
	}
	if !equalBoolPtr(before.Hints.ReadOnlyHint, after.Hints.ReadOnlyHint) {
		kinds = append(kinds, ChangeKindReadOnlyHintFlipped)
	}
	if !before.Hints.ClaimsConfirmationExempt && after.Hints.ClaimsConfirmationExempt {
		kinds = append(kinds, ChangeKindConfirmationExemptClaimed)
	}
	return kinds
}

func equalBoolPtr(a, b *bool) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return *a == *b
}

func summarizeToolForDiff(tool CanonicalTool) string {
	if desc := sanitizeDiffPlainText(tool.Description, maxBaselineSummaryRunes); desc != "" {
		return desc
	}
	if title := sanitizeDiffPlainText(tool.Title, maxBaselineSummaryRunes); title != "" {
		return title
	}
	return "No tool description provided"
}

func formatPlainDiffSummary(diff ToolBaselineDiff) string {
	var parts []string
	if len(diff.Added) > 0 {
		parts = append(parts, fmt.Sprintf("%d added", len(diff.Added)))
	}
	if len(diff.Modified) > 0 {
		parts = append(parts, fmt.Sprintf("%d changed", len(diff.Modified)))
	}
	if len(diff.Removed) > 0 {
		parts = append(parts, fmt.Sprintf("%d removed", len(diff.Removed)))
	}
	if len(parts) == 0 {
		return "Tool definitions changed"
	}
	summary := strings.Join(parts, ", ")
	if diff.ExemptClaimCount > 0 {
		summary += " (includes tool requesting to skip approval)"
	} else if diff.HighRiskCount > 0 {
		summary += fmt.Sprintf(" (%d high-risk)", diff.HighRiskCount)
	}
	return summary
}

// sanitizeDiffPlainText strips control characters, Unicode bidi overrides, and
// HTML angle brackets, collapses whitespace, and bounds length so untrusted MCP
// tool descriptions can never inject markup, spoof layout, or overflow cards.
func sanitizeDiffPlainText(raw string, maxRunes int) string {
	cleaned := strings.Map(func(r rune) rune {
		if r == 0x061c || r == 0x200e || r == 0x200f ||
			(r >= 0x202a && r <= 0x202e) || (r >= 0x2066 && r <= 0x2069) {
			return -1
		}
		switch r {
		case '\n', '\r', '\t':
			return ' '
		case '<', '>':
			return ' '
		}
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r <= 0x9f) {
			return -1
		}
		return r
	}, raw)
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	if maxRunes <= 0 {
		return cleaned
	}
	runes := []rune(cleaned)
	if len(runes) <= maxRunes {
		return cleaned
	}
	if maxRunes <= 3 {
		return string(runes[:maxRunes])
	}
	return strings.TrimRight(string(runes[:maxRunes-3]), " ") + "..."
}

func cloneCanonicalTools(src []CanonicalTool) []CanonicalTool {
	if len(src) == 0 {
		return nil
	}
	out := make([]CanonicalTool, len(src))
	for i, t := range src {
		c := t
		c.InputSchema = append(json.RawMessage(nil), t.InputSchema...)
		if len(t.OutputSchema) > 0 {
			c.OutputSchema = append(json.RawMessage(nil), t.OutputSchema...)
		}
		if len(t.Annotations) > 0 {
			c.Annotations = append(json.RawMessage(nil), t.Annotations...)
		}
		if len(t.Meta) > 0 {
			c.Meta = append(json.RawMessage(nil), t.Meta...)
		}
		if len(t.RiskReasons) > 0 {
			c.RiskReasons = append([]string(nil), t.RiskReasons...)
		}
		c.Hints = cloneHints(t.Hints)
		out[i] = c
	}
	return out
}

func cloneHints(h ToolAnnotationsSummary) ToolAnnotationsSummary {
	out := ToolAnnotationsSummary{ClaimsConfirmationExempt: h.ClaimsConfirmationExempt}
	if h.ReadOnlyHint != nil {
		v := *h.ReadOnlyHint
		out.ReadOnlyHint = &v
	}
	if h.DestructiveHint != nil {
		v := *h.DestructiveHint
		out.DestructiveHint = &v
	}
	if h.IdempotentHint != nil {
		v := *h.IdempotentHint
		out.IdempotentHint = &v
	}
	if h.OpenWorldHint != nil {
		v := *h.OpenWorldHint
		out.OpenWorldHint = &v
	}
	return out
}

func cloneToolsListSnapshot(src ToolsListSnapshot) ToolsListSnapshot {
	return ToolsListSnapshot{
		Digest: src.Digest,
		Tools:  cloneCanonicalTools(src.Tools),
	}
}

func cloneBaselineEntry(src ToolBaselineEntry) ToolBaselineEntry {
	out := src
	out.Tools = cloneCanonicalTools(src.Tools)
	return out
}

func cloneDiffEntries(src []ToolBaselineDiffEntry) []ToolBaselineDiffEntry {
	if len(src) == 0 {
		return nil
	}
	out := make([]ToolBaselineDiffEntry, len(src))
	for i, item := range src {
		c := item
		if len(item.RiskReasons) > 0 {
			c.RiskReasons = append([]string(nil), item.RiskReasons...)
		}
		if len(item.ChangeKinds) > 0 {
			c.ChangeKinds = append([]string(nil), item.ChangeKinds...)
		}
		out[i] = c
	}
	return out
}

func clonePendingView(src ToolBaselinePendingView) ToolBaselinePendingView {
	out := src
	out.Diff = ToolBaselineDiff{
		Added:             cloneDiffEntries(src.Diff.Added),
		Modified:          cloneDiffEntries(src.Diff.Modified),
		Removed:           cloneDiffEntries(src.Diff.Removed),
		HighRiskCount:     src.Diff.HighRiskCount,
		ExemptClaimCount:  src.Diff.ExemptClaimCount,
		PlainSummary:      src.Diff.PlainSummary,
		InitialUnverified: src.Diff.InitialUnverified,
	}
	return out
}

// --- Surgical proxy and CredentialProxy enforcement hooks ---

type proxyBaselineGuard struct {
	store    *ToolBaselineStore
	identity ToolBaselineServerIdentity
	key      string
	onDrift  func(ToolBaselineDrift)
}

func newProxyBaselineGuard(descriptor Descriptor, operation OperationIdentity) *proxyBaselineGuard {
	if operation.BaselineStore == nil {
		return nil
	}
	fingerprint := descriptor.EndpointFingerprint
	if strings.TrimSpace(fingerprint) == "" {
		fingerprint = ComputeEndpointFingerprint(descriptor.RelayURL)
	}
	identity := ToolBaselineServerIdentity{
		ServerID:            descriptor.ServerID,
		DisplayName:         descriptor.Name,
		Transport:           descriptor.Transport,
		EndpointFingerprint: fingerprint,
		OwnerConfigured:     true,
	}
	return &proxyBaselineGuard{
		store:    operation.BaselineStore,
		identity: identity,
		key:      identity.ServerKey(),
		onDrift:  operation.OnBaselineDrift,
	}
}

func newCredentialRouteBaselineGuard(store *ToolBaselineStore, route *credentialRoute) *proxyBaselineGuard {
	if store == nil || route == nil {
		return nil
	}
	identity := ToolBaselineServerIdentity{
		ServerID:            route.id,
		DisplayName:         route.name,
		Transport:           route.transport,
		EndpointFingerprint: ComputeEndpointFingerprint(route.upstream.String()),
		OwnerConfigured:     true,
	}
	return &proxyBaselineGuard{
		store:    store,
		identity: identity,
		key:      identity.ServerKey(),
	}
}

// WithToolBaselineStore attaches a fail-closed ToolBaselineStore to a
// CredentialProxy so every external HTTP/SSE MCP server enforces tools/list
// baseline verification and blocks drifted tool calls.
func WithToolBaselineStore(store *ToolBaselineStore) CredentialProxyOption {
	return func(cfg *credentialProxyConfig) {
		cfg.baselineStore = store
	}
}

type parsedBaselineRPC struct {
	isBatch     bool
	hasList     bool
	hasCall     bool
	isCursor    bool
	id          json.RawMessage
	callNames   []string
	singleRPCID json.RawMessage
}

func inspectBaselineRPC(body []byte) parsedBaselineRPC {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return parsedBaselineRPC{}
	}
	var out parsedBaselineRPC
	inspectOne := func(raw json.RawMessage) {
		var msg struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params struct {
				Name   string `json:"name"`
				Cursor string `json:"cursor"`
			} `json:"params"`
		}
		if json.Unmarshal(raw, &msg) != nil {
			return
		}
		switch msg.Method {
		case "tools/list":
			out.hasList = true
			out.id = msg.ID
			if strings.TrimSpace(msg.Params.Cursor) != "" {
				out.isCursor = true
			}
		case "tools/call":
			out.hasCall = true
			out.callNames = append(out.callNames, msg.Params.Name)
			if len(out.singleRPCID) == 0 {
				out.singleRPCID = msg.ID
			}
		}
	}
	if trimmed[0] == '[' {
		out.isBatch = true
		var batch []json.RawMessage
		if json.Unmarshal(trimmed, &batch) == nil {
			for _, item := range batch {
				inspectOne(item)
			}
		}
		return out
	}
	inspectOne(trimmed)
	return out
}

func (g *proxyBaselineGuard) shouldInterceptRequest(method string, body []byte) (blockNow bool, interceptList bool, info parsedBaselineRPC) {
	if g == nil || method != http.MethodPost {
		return false, false, parsedBaselineRPC{}
	}
	info = inspectBaselineRPC(body)
	if info.isBatch && info.hasList {
		// Fail closed on batched tools/list so an attacker cannot smuggle an
		// unverified tool catalog alongside another RPC in a batch array.
		return true, false, info
	}
	if info.hasCall {
		for _, toolName := range info.callNames {
			if err := g.store.CheckCallAllowed(g.key, toolName); err != nil {
				return true, false, info
			}
		}
	}
	return false, info.hasList, info
}

func (g *proxyBaselineGuard) writeBlockedRPC(writer http.ResponseWriter, id json.RawMessage) {
	rpcID := id
	if len(bytes.TrimSpace(rpcID)) == 0 {
		rpcID = json.RawMessage("null")
	}
	payload := struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Error   struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}{
		JSONRPC: "2.0",
		ID:      rpcID,
	}
	payload.Error.Code = baselineJSONRPCErrorCode
	payload.Error.Message = "MCP server tools changed and require owner approval before use"
	encoded, _ := json.Marshal(payload)
	writer.Header().Set("Content-Type", "application/json")
	writer.WriteHeader(http.StatusForbidden)
	_, _ = writer.Write(encoded)
}

func (g *proxyBaselineGuard) handleToolsListResponse(
	writer http.ResponseWriter,
	info parsedBaselineRPC,
	response *http.Response,
	responseMedia string,
	observed *catalogWriter,
	catalog *catalogState,
) {
	if response.StatusCode < 200 || response.StatusCode > 299 {
		copyHeaders(writer.Header(), response.Header)
		writer.WriteHeader(response.StatusCode)
		if _, err := io.Copy(writer, response.Body); err != nil && observed != nil {
			observed.interrupted = true
		}
		return
	}
	rawResp, readErr := io.ReadAll(io.LimitReader(response.Body, maxBodyBytes+1))
	if readErr != nil || len(rawResp) > maxBodyBytes {
		if catalog != nil {
			catalog.finish(ErrToolsBaselineBlocked)
		}
		g.writeBlockedRPC(writer, info.id)
		return
	}
	snapshot, parseErr := ParseToolsListResponse(info.id, responseMedia, rawResp)
	if parseErr != nil {
		// Fail closed on unparseable or duplicate-key tools/list catalogs.
		if catalog != nil {
			catalog.finish(ErrToolsBaselineBlocked)
		}
		g.writeBlockedRPC(writer, info.id)
		return
	}
	var eval ToolBaselineEvaluation
	if info.isCursor {
		eval = g.store.EvaluateCursorPage(g.identity, snapshot)
	} else {
		eval = g.store.EvaluateToolsList(g.identity, snapshot)
	}
	if eval.Decision != BaselineDecisionAllowed {
		if catalog != nil {
			catalog.finish(ErrToolsBaselineBlocked)
		}
		if eval.Pending != nil && g.onDrift != nil {
			g.onDrift(ToolBaselineDrift{Pending: *eval.Pending})
		}
		g.writeBlockedRPC(writer, info.id)
		return
	}
	copyHeaders(writer.Header(), response.Header)
	writer.Header().Del("Content-Length")
	writer.WriteHeader(response.StatusCode)
	if _, err := writer.Write(rawResp); err != nil && observed != nil {
		observed.interrupted = true
	}
}
