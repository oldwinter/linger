package api

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	// MaxAgentPackageArchiveBytes matches agentpackage.DefaultLimits().MaxArchiveBytes (16 MiB).
	MaxAgentPackageArchiveBytes = 16 << 20
	// MaxAgentPackageBase64Bytes matches OpenAPI archive_base64 maxLength (24,000,000).
	MaxAgentPackageBase64Bytes = 24000000
	// MaxAgentPackageZipEntries bounds client-side archive inspection (matching server limit).
	MaxAgentPackageZipEntries = 128
	// MaxAgentPackageManifestBytes bounds client-side manifest.json decompression.
	MaxAgentPackageManifestBytes = 64 << 10
	// MaxAgentPackagePreviewTurns caps user turns in a stateless blind-box sandbox trial.
	MaxAgentPackagePreviewTurns = 3
	// MaxAgentPackagePreviewMessages caps alternating user/assistant messages (u, a, u, a, u).
	MaxAgentPackagePreviewMessages = MaxAgentPackagePreviewTurns*2 - 1
	// MaxAgentPackagePreviewMessageRunes caps UTF-8 runes per trial message.
	MaxAgentPackagePreviewMessageRunes = 2000
	// MaxAgentPackageDemoPrompts caps v1.1 starter prompt chips.
	MaxAgentPackageDemoPrompts = 3
	// DefaultAgentPackagePreviewTimeout bounds one stateless sandbox completion call.
	DefaultAgentPackagePreviewTimeout = 35 * time.Second
)

var (
	// ErrAgentPackageEmpty indicates a 0-byte .linger-agent.zip file.
	ErrAgentPackageEmpty = errors.New("api: agent package archive is empty")
	// ErrAgentPackageTooLarge indicates an archive larger than 16 MiB.
	ErrAgentPackageTooLarge = errors.New("api: agent package archive exceeds 16 MiB")
	// ErrAgentPackageNotZip indicates missing PK\x03\x04 ZIP header or unreadable ZIP structure.
	ErrAgentPackageNotZip = errors.New("api: agent package is not a valid ZIP archive")
	// ErrAgentPackageUnsafeArchive indicates traversal, absolute path, symlink, or excess entries.
	ErrAgentPackageUnsafeArchive = errors.New("api: agent package archive failed safety validation")
	// ErrAgentPackageInvalidManifest indicates a missing, malformed, or unsupported manifest.json.
	ErrAgentPackageInvalidManifest = errors.New("api: agent package manifest.json is missing or unsupported")
	// ErrAgentPackageTurnLimit indicates the caller attempted more than 3 user turns.
	ErrAgentPackageTurnLimit = errors.New("api: sandbox trial is limited to 3 user turns")
)

// AgentPackageSecretFinding matches AgentPackageSecretFinding in OpenAPI.
// Contains only sanitized file/line/rule metadata and never raw secret text.
type AgentPackageSecretFinding struct {
	File           string `json:"file"`
	Line           int    `json:"line"`
	Column         int    `json:"column"`
	Rule           string `json:"rule"`
	Severity       string `json:"severity"` // "high" | "critical"
	MaskedLocation string `json:"masked_location"`
}

// AgentPackageStrippedItem matches AgentPackageStrippedItem in OpenAPI.
type AgentPackageStrippedItem struct {
	Kind   string `json:"kind"`
	Name   string `json:"name"`
	Reason string `json:"reason"`
}

// AgentPackageBlockedResponse matches HTTP 422 AgentPackageBlockedResponse in OpenAPI.
type AgentPackageBlockedResponse struct {
	Blocked  bool                        `json:"blocked"`
	Code     string                      `json:"code"`
	Message  string                      `json:"message"`
	Findings []AgentPackageSecretFinding `json:"findings"`
	Stripped []AgentPackageStrippedItem  `json:"stripped"`
}

// AgentPackageBlockedError wraps an HTTP 422 secret-scanner rejection with sanitized findings.
type AgentPackageBlockedError struct {
	Response AgentPackageBlockedResponse
}

func (e *AgentPackageBlockedError) Error() string {
	if e == nil {
		return ""
	}
	if e.Response.Message != "" {
		return fmt.Sprintf("api 422 %s: %s", e.Response.Code, e.Response.Message)
	}
	return "api 422: agent package blocked by secret scanner"
}

// AgentPackageRateLimitError wraps HTTP 429 rate-limit / busy responses with Retry-After seconds.
type AgentPackageRateLimitError struct {
	APIError          *APIError
	RetryAfterSeconds int
}

func (e *AgentPackageRateLimitError) Error() string {
	if e == nil || e.APIError == nil {
		return "api 429: sandbox preview rate limited"
	}
	return e.APIError.Error()
}

func (e *AgentPackageRateLimitError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.APIError
}

// AgentPackageManifestSummary matches AgentPackageManifestSummary in OpenAPI (v1.0 & v1.1).
type AgentPackageManifestSummary struct {
	SchemaVersion   string   `json:"schema_version"`
	PackageKind     string   `json:"package_kind"`
	Name            string   `json:"name"`
	Description     string   `json:"description"`
	Tagline         string   `json:"tagline,omitempty"`
	DemoPrompts     []string `json:"demo_prompts,omitempty"`
	AvatarKey       string   `json:"avatar_key,omitempty"`
	HasMemory       bool     `json:"has_memory"`
	MemoryFiles     []string `json:"memory_files"`
	Skills          []string `json:"skills"`
	SchedulesCount  int      `json:"schedules_count"`
	MCPServersCount int      `json:"mcp_servers_count"`
}

// AgentPackagePreviewMessage matches AgentPackagePreviewMessage in OpenAPI.
type AgentPackagePreviewMessage struct {
	Role    string `json:"role"` // "user" | "assistant"
	Content string `json:"content"`
}

// AgentPackagePreviewChatRequest matches AgentPackagePreviewChatRequest in OpenAPI.
type AgentPackagePreviewChatRequest struct {
	ArchiveBase64 string                       `json:"archive_base64"`
	Messages      []AgentPackagePreviewMessage `json:"messages"`
}

// AgentPackagePreviewChatResponse matches AgentPackagePreviewChatResponse in OpenAPI.
type AgentPackagePreviewChatResponse struct {
	ManifestSummary   AgentPackageManifestSummary `json:"manifest_summary"`
	Reply             string                      `json:"reply"`
	TurnIndex         int                         `json:"turn_index"`
	RemainingTurns    int                         `json:"remaining_turns"`
	MaxTurns          int                         `json:"max_turns"`
	SandboxGuarantees []string                    `json:"sandbox_guarantees"`
}

// ZeroBytes overwrites sensitive or ephemeral archive buffers in memory before release.
func ZeroBytes(buf []byte) {
	clear(buf)
}

type rawAgentPackageManifest struct {
	SchemaVersion string `json:"schema_version"`
	PackageKind   string `json:"package_kind"`
	Agent         struct {
		Name        string   `json:"name"`
		Description string   `json:"description"`
		Tagline     string   `json:"tagline"`
		DemoPrompts []string `json:"demo_prompts"`
		AvatarKey   string   `json:"avatar_key"`
	} `json:"agent"`
	Includes struct {
		Memory          bool     `json:"memory"`
		MemoryFiles     []string `json:"memory_files"`
		Skills          []string `json:"skills"`
		SchedulesCount  int      `json:"schedules_count"`
		MCPServersCount int      `json:"mcp_servers_count"`
	} `json:"includes"`
}

func isSafeZipEntryPath(name string) bool {
	if name == "" || strings.HasPrefix(name, "/") || strings.Contains(name, "\\") || strings.ContainsRune(name, '\x00') {
		return false
	}
	trimmed := strings.TrimSuffix(name, "/")
	if trimmed == "" {
		return false
	}
	for _, seg := range strings.Split(trimmed, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return false
		}
	}
	cleaned := path.Clean(trimmed)
	return cleaned != "." && cleaned != ".." && !strings.HasPrefix(cleaned, "../") && !strings.HasPrefix(cleaned, "/")
}

func isSupportedAgentPackageSchemaVersion(v string) bool {
	switch strings.TrimSpace(v) {
	case "1.0", "1.1":
		return true
	default:
		return false
	}
}

// InspectAgentPackageZip validates a candidate .linger-agent.zip archive in
// memory (size <= 16 MiB, PK\x03\x04 signature, entry path/symlink safety) and
// extracts a read-only AgentPackageManifestSummary from manifest.json without
// writing anything to disk or executing archive contents.
func InspectAgentPackageZip(raw []byte) (AgentPackageManifestSummary, error) {
	if len(raw) == 0 {
		return AgentPackageManifestSummary{}, ErrAgentPackageEmpty
	}
	if len(raw) > MaxAgentPackageArchiveBytes {
		return AgentPackageManifestSummary{}, ErrAgentPackageTooLarge
	}
	if len(raw) < 4 || raw[0] != 'P' || raw[1] != 'K' || raw[2] != 0x03 || raw[3] != 0x04 {
		return AgentPackageManifestSummary{}, ErrAgentPackageNotZip
	}
	zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		return AgentPackageManifestSummary{}, ErrAgentPackageNotZip
	}
	if len(zr.File) == 0 || len(zr.File) > MaxAgentPackageZipEntries {
		return AgentPackageManifestSummary{}, ErrAgentPackageUnsafeArchive
	}

	var manifestFile *zip.File
	for _, f := range zr.File {
		if !isSafeZipEntryPath(f.Name) {
			return AgentPackageManifestSummary{}, ErrAgentPackageUnsafeArchive
		}
		mode := f.Mode()
		if mode&fs.ModeSymlink != 0 || mode&fs.ModeDevice != 0 || mode&fs.ModeNamedPipe != 0 || mode&fs.ModeSocket != 0 {
			return AgentPackageManifestSummary{}, ErrAgentPackageUnsafeArchive
		}
		if f.Name == "manifest.json" && !f.FileInfo().IsDir() {
			manifestFile = f
		}
	}
	if manifestFile == nil {
		return AgentPackageManifestSummary{}, ErrAgentPackageInvalidManifest
	}
	if manifestFile.UncompressedSize64 > MaxAgentPackageManifestBytes {
		return AgentPackageManifestSummary{}, ErrAgentPackageUnsafeArchive
	}
	rc, err := manifestFile.Open()
	if err != nil {
		return AgentPackageManifestSummary{}, ErrAgentPackageInvalidManifest
	}
	defer rc.Close()
	manifestBytes, err := io.ReadAll(io.LimitReader(rc, MaxAgentPackageManifestBytes+1))
	if err != nil || len(manifestBytes) == 0 || len(manifestBytes) > MaxAgentPackageManifestBytes {
		return AgentPackageManifestSummary{}, ErrAgentPackageInvalidManifest
	}

	var m rawAgentPackageManifest
	if err := json.Unmarshal(manifestBytes, &m); err != nil {
		return AgentPackageManifestSummary{}, ErrAgentPackageInvalidManifest
	}
	ver := strings.TrimSpace(m.SchemaVersion)
	name := TruncateRunes(ScrubPinnedWidgetText(m.Agent.Name), 120)
	if ver == "" || !isSupportedAgentPackageSchemaVersion(ver) || name == "" {
		return AgentPackageManifestSummary{}, ErrAgentPackageInvalidManifest
	}

	var prompts []string
	for _, p := range m.Agent.DemoPrompts {
		clean := TruncateRunes(ScrubPinnedWidgetText(p), 200)
		if clean == "" {
			continue
		}
		prompts = append(prompts, clean)
		if len(prompts) >= MaxAgentPackageDemoPrompts {
			break
		}
	}
	skills := make([]string, 0, len(m.Includes.Skills))
	for _, s := range m.Includes.Skills {
		clean := TruncateRunes(ScrubPinnedWidgetText(s), 120)
		if clean != "" {
			skills = append(skills, clean)
		}
		if len(skills) >= 64 {
			break
		}
	}
	memFiles := make([]string, 0, len(m.Includes.MemoryFiles))
	for _, mf := range m.Includes.MemoryFiles {
		clean := TruncateRunes(ScrubPinnedWidgetText(mf), 256)
		if clean != "" {
			memFiles = append(memFiles, clean)
		}
		if len(memFiles) >= 64 {
			break
		}
	}

	pkgKind := strings.TrimSpace(m.PackageKind)
	if pkgKind != "" && pkgKind != "linger-agent" {
		return AgentPackageManifestSummary{}, ErrAgentPackageInvalidManifest
	}
	if pkgKind == "" {
		pkgKind = "linger-agent"
	}
	return AgentPackageManifestSummary{
		SchemaVersion:   ver,
		PackageKind:     pkgKind,
		Name:            name,
		Description:     TruncateRunes(ScrubPinnedWidgetText(m.Agent.Description), 1000),
		Tagline:         TruncateRunes(ScrubPinnedWidgetText(m.Agent.Tagline), 140),
		DemoPrompts:     prompts,
		AvatarKey:       strings.TrimSpace(m.Agent.AvatarKey),
		HasMemory:       m.Includes.Memory,
		MemoryFiles:     memFiles,
		Skills:          skills,
		SchedulesCount:  max(0, m.Includes.SchedulesCount),
		MCPServersCount: max(0, m.Includes.MCPServersCount),
	}, nil
}

// ValidateAgentPackagePreviewMessages verifies alternating user/assistant turns
// ending with a user turn and capped at 3 user turns (5 total messages).
func ValidateAgentPackagePreviewMessages(messages []AgentPackagePreviewMessage) error {
	if len(messages) == 0 {
		return errors.New("api: preview chat requires at least one user message")
	}
	if len(messages) > MaxAgentPackagePreviewMessages {
		return ErrAgentPackageTurnLimit
	}
	userTurns := 0
	for i, m := range messages {
		wantRole := "user"
		if i%2 == 1 {
			wantRole = "assistant"
		}
		if m.Role != wantRole {
			return fmt.Errorf("api: message %d must have role %q", i, wantRole)
		}
		content := strings.TrimSpace(m.Content)
		if content == "" {
			return fmt.Errorf("api: message %d content cannot be empty", i)
		}
		if utf8.RuneCountInString(content) > MaxAgentPackagePreviewMessageRunes {
			return fmt.Errorf("api: message %d exceeds %d runes", i, MaxAgentPackagePreviewMessageRunes)
		}
		if m.Role == "user" {
			userTurns++
		}
	}
	if messages[len(messages)-1].Role != "user" {
		return errors.New("api: preview chat transcript must end with a user turn")
	}
	if userTurns > MaxAgentPackagePreviewTurns {
		return ErrAgentPackageTurnLimit
	}
	return nil
}

// PreviewChatAgentPackage calls POST /v0/tenants/{tenantId}/agents/package-preview-chat
// to execute one stateless, zero-permission sandbox trial turn.
func (c *Client) PreviewChatAgentPackage(ctx context.Context, tenantID string, req AgentPackagePreviewChatRequest) (AgentPackagePreviewChatResponse, error) {
	tenantID = strings.TrimSpace(tenantID)
	if tenantID == "" {
		return AgentPackagePreviewChatResponse{}, errors.New("api: tenant_id is required")
	}
	req.ArchiveBase64 = strings.TrimSpace(req.ArchiveBase64)
	if len(req.ArchiveBase64) < 4 {
		return AgentPackagePreviewChatResponse{}, ErrAgentPackageEmpty
	}
	if len(req.ArchiveBase64) > MaxAgentPackageBase64Bytes || base64.StdEncoding.DecodedLen(len(req.ArchiveBase64)) > MaxAgentPackageArchiveBytes+2 {
		return AgentPackagePreviewChatResponse{}, ErrAgentPackageTooLarge
	}
	if err := ValidateAgentPackagePreviewMessages(req.Messages); err != nil {
		return AgentPackagePreviewChatResponse{}, err
	}

	payload, err := json.Marshal(req)
	if err != nil {
		return AgentPackagePreviewChatResponse{}, fmt.Errorf("api: marshal preview chat request: %w", err)
	}
	apiPath := fmt.Sprintf("/v0/tenants/%s/agents/package-preview-chat", url.PathEscape(tenantID))
	fullURL, err := c.resolveRequestURL(apiPath)
	if err != nil {
		return AgentPackagePreviewChatResponse{}, err
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, DefaultAgentPackagePreviewTimeout)
		defer cancel()
	}

	httpReq, err := c.buildRequest(ctx, http.MethodPost, fullURL, bytes.NewReader(payload), map[string]string{
		"Content-Type":  "application/json",
		"Cache-Control": "no-store",
	})
	if err != nil {
		return AgentPackagePreviewChatResponse{}, err
	}

	// Route through c.sseHTTP (same pinned TLS / Relay transport and redirect
	// guard, Timeout: 0) so the 35s preview deadline is not silently truncated
	// by the default 20s c.http.Timeout.
	httpClient := c.sseHTTP
	if httpClient == nil {
		httpClient = c.http
	}
	reqAuthEpoch := c.AuthEpoch()
	start := time.Now()
	resp, err := httpClient.Do(httpReq)
	rtt := time.Since(start)
	if err != nil {
		return AgentPackagePreviewChatResponse{}, err
	}
	defer resp.Body.Close()

	c.mu.Lock()
	c.recordRTTLocked(rtt)
	mode := c.mode
	c.mu.Unlock()

	if mode == AuthModeDirect {
		c.captureSessionCookieForEpoch(resp, reqAuthEpoch)
	}

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxJSONResponseBytes+1))
	if err != nil {
		return AgentPackagePreviewChatResponse{}, fmt.Errorf("api: read response: %w", err)
	}
	if int64(len(raw)) > maxJSONResponseBytes {
		return AgentPackagePreviewChatResponse{}, fmt.Errorf("api: response exceeds maximum allowed size (%d bytes)", maxJSONResponseBytes)
	}

	if resp.StatusCode == http.StatusUnprocessableEntity {
		var blocked AgentPackageBlockedResponse
		if json.Unmarshal(raw, &blocked) == nil && blocked.Blocked {
			blocked.Message = redactSensitiveErrorText(strings.TrimSpace(blocked.Message))
			if blocked.Findings == nil {
				blocked.Findings = []AgentPackageSecretFinding{}
			}
			if blocked.Stripped == nil {
				blocked.Stripped = []AgentPackageStrippedItem{}
			}
			return AgentPackagePreviewChatResponse{}, &AgentPackageBlockedError{Response: blocked}
		}
	}
	if resp.StatusCode == http.StatusTooManyRequests {
		apiErr := parseAPIError(resp.StatusCode, raw)
		retryAfter := 0
		if hdr := strings.TrimSpace(resp.Header.Get("Retry-After")); hdr != "" {
			if secs, convErr := strconv.Atoi(hdr); convErr == nil && secs > 0 {
				retryAfter = secs
			}
		}
		return AgentPackagePreviewChatResponse{}, &AgentPackageRateLimitError{
			APIError:          apiErr,
			RetryAfterSeconds: retryAfter,
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return AgentPackagePreviewChatResponse{}, parseAPIError(resp.StatusCode, raw)
	}

	var out AgentPackagePreviewChatResponse
	if err := json.Unmarshal(raw, &out); err != nil {
		return AgentPackagePreviewChatResponse{}, fmt.Errorf("api: decode preview chat response: %w", err)
	}
	if out.MaxTurns <= 0 {
		out.MaxTurns = MaxAgentPackagePreviewTurns
	}
	if len(out.SandboxGuarantees) == 0 {
		out.SandboxGuarantees = []string{"zero_persistence", "zero_tools", "zero_personal_data"}
	}
	return out, nil
}
