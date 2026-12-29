package typedcard

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// HumanInitiatedCliActionCodeMcpToolsBaselineApprove is the only Tier C
	// cli_action_confirmation action a Human Computer owner may initiate
	// directly without an Agent requesting it.
	HumanInitiatedCliActionCodeMcpToolsBaselineApprove = "mcp.tools_baseline.approve"

	// CliActionRiskLevelHigh marks Tier C confirmations requiring explicit
	// Sponsor approval for high-impact state changes.
	CliActionRiskLevelHigh = "high"
	// CliActionRiskLevelCritical marks Tier C confirmations for security
	// downgrades or irreversible destructive actions.
	CliActionRiskLevelCritical = "critical"
	// CliActionRiskFlagSecurityDowngrade marks Tier C confirmations that weaken
	// privacy, security, or memory-safety protections.
	CliActionRiskFlagSecurityDowngrade = "security_downgrade"
	// CliActionRiskFlagIrreversible marks Tier C confirmations with irreversible
	// deletion or destructive state effects.
	CliActionRiskFlagIrreversible = "irreversible"

	cliActionConfirmationTTL       = 10 * time.Minute
	maxCliActionCodeLen            = 96
	maxCliActionDomainLen          = 48
	maxCliActionParamsBytes        = 32 * 1024
	maxCliActionRationaleRunes     = 240
	maxCliActionTargetSummaryRunes = 240
	maxCliActionDiffItems          = 50
	maxCliActionDiffFieldRunes     = 120
	maxCliActionDiffValueRunes     = 500
	maxCliActionOutcomeRunes       = 400
	maxCliActionNumberExponent     = 1000
	maxCliActionNumberDigits       = 1024
)

var (
	cliActionCodePattern   = regexp.MustCompile(`^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){1,2}$`)
	cliActionDomainPattern = regexp.MustCompile(`^[a-z][a-z0-9_-]*$`)
	cliActionDigestPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)
	jsonNumberPattern      = regexp.MustCompile(`^(-)?(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$`)
)

// CliActionConfirmationDecision binds a cli_action_confirmation decision card
// to the server-frozen high-risk CLI action request and Sponsor-facing view.
type CliActionConfirmationDecision struct {
	Request CliActionConfirmationRequest
	View    CliActionConfirmationView
}

// CliActionConfirmationRequest is the server-frozen Tier C CLI action payload
// persisted on a cli_action_confirmation decision and re-verified before the
// executor runs.
type CliActionConfirmationRequest struct {
	ActionCode           string          `json:"action_code"`
	ActionDigest         string          `json:"action_digest"`
	Domain               string          `json:"domain"`
	ComputerID           string          `json:"computer_id,omitempty"`
	HostOwnerRequired    bool            `json:"host_owner_required,omitempty"`
	ExpectedStateVersion string          `json:"expected_state_version,omitempty"`
	SponsorActorID       string          `json:"sponsor_actor_id"`
	SponsorAccountID     string          `json:"sponsor_account_id,omitempty"`
	Params               json.RawMessage `json:"params"`
}

// CliActionDiffItem displays one server-computed before/after field transition
// on a cli_action_confirmation card.
type CliActionDiffItem struct {
	Field  string `json:"field"`
	Before string `json:"before,omitempty"`
	After  string `json:"after,omitempty"`
}

// CliActionConfirmationView is the Sponsor-facing view serialized onto a
// cli_action_confirmation Typed Card. CanRemember is always false.
type CliActionConfirmationView struct {
	ActionCode     string              `json:"action_code"`
	Domain         string              `json:"domain"`
	RiskLevel      string              `json:"risk_level"`
	FrozenDiff     []CliActionDiffItem `json:"frozen_diff,omitempty"`
	AgentRationale string              `json:"agent_rationale,omitempty"`
	TargetSummary  string              `json:"target_summary,omitempty"`
	ActionDigest   string              `json:"action_digest"`
	CanRemember    bool                `json:"can_remember"`
	CommandPreview string              `json:"command_preview,omitempty"`
	RiskFlags      []string            `json:"risk_flags,omitempty"`
}

type cliActionDigestPayload struct {
	Version              int             `json:"v"`
	ActionCode           string          `json:"action_code"`
	Domain               string          `json:"domain"`
	ComputerID           string          `json:"computer_id"`
	HostOwnerRequired    bool            `json:"host_owner_required"`
	ExpectedStateVersion string          `json:"expected_state_version"`
	SponsorActorID       string          `json:"sponsor_actor_id"`
	SponsorAccountID     string          `json:"sponsor_account_id"`
	Params               json.RawMessage `json:"params"`
}

// ValidCliActionCode reports whether code conforms to the canonical 2- or
// 3-segment domain.action / domain.scope.action identifier format.
func ValidCliActionCode(code string) bool {
	return len(code) > 0 && len(code) <= maxCliActionCodeLen && cliActionCodePattern.MatchString(code)
}

// ComputeCliActionDigest computes the canonical 64-character lowercase hex
// SHA-256 digest of a CliActionConfirmationRequest. Params are normalized as a
// canonical JSON object so PostgreSQL jsonb round-trips preserve the exact
// digest.
func ComputeCliActionDigest(req CliActionConfirmationRequest) (string, error) {
	normalized, err := normalizeCliActionRequest(req)
	if err != nil {
		return "", err
	}
	payload := cliActionDigestPayload{
		Version:              1,
		ActionCode:           normalized.ActionCode,
		Domain:               normalized.Domain,
		ComputerID:           normalized.ComputerID,
		HostOwnerRequired:    normalized.HostOwnerRequired,
		ExpectedStateVersion: normalized.ExpectedStateVersion,
		SponsorActorID:       normalized.SponsorActorID,
		SponsorAccountID:     normalized.SponsorAccountID,
		Params:               normalized.Params,
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(encoded)
	return hex.EncodeToString(sum[:]), nil
}

// VerifyCliActionDigest recomputes the canonical digest for req and checks it
// in constant time against req.ActionDigest.
func VerifyCliActionDigest(req CliActionConfirmationRequest) bool {
	if !cliActionDigestPattern.MatchString(req.ActionDigest) {
		return false
	}
	expected, err := ComputeCliActionDigest(req)
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(expected), []byte(req.ActionDigest)) == 1
}

// SanitizeCliActionRationale removes ASCII/C1 control characters and Unicode
// bidirectional override/isolate controls, redacts local host filesystem paths
// and file:// URLs, collapses whitespace to single spaces, and truncates to at
// most 240 runes.
func SanitizeCliActionRationale(raw string) string {
	return sanitizeCliActionRedactedText(raw, maxCliActionRationaleRunes)
}

// SanitizeCliActionOutcome sanitizes an executor outcome fragment for safe
// storage and display on decision cards and handoff notices.
func SanitizeCliActionOutcome(raw string) string {
	return sanitizeCliActionRedactedText(raw, maxCliActionOutcomeRunes)
}

// StripHostPaths redacts local host filesystem paths (case-insensitive macOS,
// Linux, and Windows user/private paths, space-containing path segments,
// home-relative ~/... paths, Windows UNC paths, and file:// URLs) before
// returning text to Agents or confirmation card views.
func StripHostPaths(value string) string {
	return agentruntimestate.StripHostPaths(value)
}

// SanitizeJSONHostPaths recursively redacts host filesystem paths and file://
// URLs from any JSON-compatible value (strings, slices, maps, json.RawMessage,
// and JSON-serializable Go structs).
func SanitizeJSONHostPaths(v any) any {
	switch typed := v.(type) {
	case nil, bool, string, json.Number,
		int, int8, int16, int32, int64,
		uint, uint8, uint16, uint32, uint64,
		float32, float64:
		if s, ok := typed.(string); ok {
			return StripHostPaths(s)
		}
		return v
	case []string:
		out := make([]string, len(typed))
		for i, item := range typed {
			out[i] = StripHostPaths(item)
		}
		return out
	case []any:
		out := make([]any, len(typed))
		for i, item := range typed {
			out[i] = SanitizeJSONHostPaths(item)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(typed))
		for key, val := range typed {
			out[StripHostPaths(key)] = SanitizeJSONHostPaths(val)
		}
		return out
	case json.RawMessage:
		if len(bytes.TrimSpace(typed)) == 0 {
			return typed
		}
		dec := json.NewDecoder(bytes.NewReader(typed))
		dec.UseNumber()
		var decoded any
		if err := dec.Decode(&decoded); err != nil {
			return json.RawMessage(StripHostPaths(string(typed)))
		}
		sanitized := SanitizeJSONHostPaths(decoded)
		encoded, err := json.Marshal(sanitized)
		if err != nil {
			return typed
		}
		return json.RawMessage(encoded)
	default:
		encoded, err := json.Marshal(v)
		if err != nil {
			return v
		}
		dec := json.NewDecoder(bytes.NewReader(encoded))
		dec.UseNumber()
		var decoded any
		if err := dec.Decode(&decoded); err != nil {
			return v
		}
		return SanitizeJSONHostPaths(decoded)
	}
}

func sanitizeCliActionRedactedText(raw string, maxRunes int) string {
	// Strip control and bidi override runes before matching host path patterns
	// so directional controls cannot split prefixes such as file:// or /Users/.
	cleaned := StripHostPaths(StripControlAndBidi(raw))
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	return truncateRunes(cleaned, maxRunes)
}

// StripControlAndBidi removes ASCII/C1 control characters and Unicode
// bidirectional override/isolate controls without truncating, replacing line
// breaks and tabs with spaces so downstream redaction sees full tokens.
func StripControlAndBidi(raw string) string {
	return strings.Map(func(r rune) rune {
		if isBidiControlRune(r) {
			return -1
		}
		switch r {
		case '\n', '\r', '\t':
			return ' '
		}
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r <= 0x9f) {
			return -1
		}
		return r
	}, raw)
}

func sanitizeCliActionPlainText(raw string, maxRunes int) string {
	cleaned := strings.Join(strings.Fields(StripControlAndBidi(raw)), " ")
	return truncateRunes(cleaned, maxRunes)
}

func isBidiControlRune(r rune) bool {
	return r == 0x061c ||
		r == 0x200e || r == 0x200f ||
		(r >= 0x202a && r <= 0x202e) ||
		(r >= 0x2066 && r <= 0x2069)
}

func validOpaqueIdentifier(value string, maxBytes int) bool {
	if value == "" || len(value) > maxBytes || strings.TrimSpace(value) != value || !utf8.ValidString(value) {
		return false
	}
	for _, r := range value {
		if r < 0x20 || r == 0x7f || isBidiControlRune(r) || r == ' ' || r == '\t' || r == '\r' || r == '\n' {
			return false
		}
	}
	return true
}

func canonicalizeCliActionParams(raw json.RawMessage) (json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return json.RawMessage("{}"), nil
	}
	if len(trimmed) > maxCliActionParamsBytes {
		return nil, ErrInvalid
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	var obj map[string]any
	if err := dec.Decode(&obj); err != nil || obj == nil {
		return nil, ErrInvalid
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return nil, ErrInvalid
	}
	normalizedObj, err := canonicalizeCliActionJSONValue(obj)
	if err != nil {
		return nil, ErrInvalid
	}
	canonical, err := json.Marshal(normalizedObj)
	if err != nil || len(canonical) > maxCliActionParamsBytes {
		return nil, ErrInvalid
	}
	return json.RawMessage(canonical), nil
}

func canonicalizeCliActionJSONValue(v any) (any, error) {
	switch typed := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(typed))
		for k, val := range typed {
			normalized, err := canonicalizeCliActionJSONValue(val)
			if err != nil {
				return nil, err
			}
			out[k] = normalized
		}
		return out, nil
	case []any:
		out := make([]any, len(typed))
		for i, val := range typed {
			normalized, err := canonicalizeCliActionJSONValue(val)
			if err != nil {
				return nil, err
			}
			out[i] = normalized
		}
		return out, nil
	case json.Number:
		return canonicalizeJSONNumber(typed)
	default:
		return v, nil
	}
}

// canonicalizeJSONNumber rewrites any RFC 8259 JSON number into an exact,
// exponent-free decimal representation with redundant leading/trailing zeros
// stripped and -0 normalized to 0 so PostgreSQL jsonb round-trips always
// hash to the identical SHA-256 action digest.
func canonicalizeJSONNumber(raw json.Number) (json.Number, error) {
	s := strings.TrimSpace(string(raw))
	matches := jsonNumberPattern.FindStringSubmatch(s)
	if matches == nil {
		return "", ErrInvalid
	}
	neg := matches[1] == "-"
	intPart := matches[2]
	fracPart := matches[3]
	expPart := matches[4]

	var exp int64
	if expPart != "" {
		parsed, err := strconv.ParseInt(expPart, 10, 64)
		if err != nil || parsed < -maxCliActionNumberExponent || parsed > maxCliActionNumberExponent {
			return "", ErrInvalid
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
		if len(digits)+trailingZeros > maxCliActionNumberDigits {
			return "", ErrInvalid
		}
		return json.Number(sign + digits + strings.Repeat("0", trailingZeros)), nil
	}
	if int64(len(digits)) > scale {
		if len(digits) > maxCliActionNumberDigits {
			return "", ErrInvalid
		}
		split := len(digits) - int(scale)
		return json.Number(sign + digits[:split] + "." + digits[split:]), nil
	}
	leadingZeros := int(scale) - len(digits)
	if leadingZeros+len(digits) > maxCliActionNumberDigits {
		return "", ErrInvalid
	}
	return json.Number(sign + "0." + strings.Repeat("0", leadingZeros) + digits), nil
}

func normalizeCliActionRequest(req CliActionConfirmationRequest) (CliActionConfirmationRequest, error) {
	if !ValidCliActionCode(req.ActionCode) {
		return CliActionConfirmationRequest{}, ErrInvalid
	}
	if len(req.Domain) == 0 || len(req.Domain) > maxCliActionDomainLen || !cliActionDomainPattern.MatchString(req.Domain) {
		return CliActionConfirmationRequest{}, ErrInvalid
	}
	if !validOpaqueIdentifier(req.SponsorActorID, 128) {
		return CliActionConfirmationRequest{}, ErrInvalid
	}
	if req.ComputerID != "" && !validOpaqueIdentifier(req.ComputerID, 128) {
		return CliActionConfirmationRequest{}, ErrInvalid
	}
	if req.HostOwnerRequired && !validOpaqueIdentifier(req.SponsorAccountID, 128) {
		return CliActionConfirmationRequest{}, ErrInvalid
	}
	if req.SponsorAccountID != "" && !validOpaqueIdentifier(req.SponsorAccountID, 128) {
		return CliActionConfirmationRequest{}, ErrInvalid
	}
	if req.ExpectedStateVersion != "" {
		if len(req.ExpectedStateVersion) > 256 || strings.TrimSpace(req.ExpectedStateVersion) != req.ExpectedStateVersion || !utf8.ValidString(req.ExpectedStateVersion) {
			return CliActionConfirmationRequest{}, ErrInvalid
		}
		for _, r := range req.ExpectedStateVersion {
			if r < 0x20 || r == 0x7f || isBidiControlRune(r) {
				return CliActionConfirmationRequest{}, ErrInvalid
			}
		}
	}
	params, err := canonicalizeCliActionParams(req.Params)
	if err != nil {
		return CliActionConfirmationRequest{}, err
	}
	req.Params = params
	return req, nil
}

func (c CliActionConfirmationDecision) draft() (decisionDraft, error) {
	req, err := normalizeCliActionRequest(c.Request)
	if err != nil {
		return decisionDraft{}, err
	}
	digest, err := ComputeCliActionDigest(req)
	if err != nil {
		return decisionDraft{}, err
	}
	if req.ActionDigest != "" {
		if !cliActionDigestPattern.MatchString(req.ActionDigest) ||
			subtle.ConstantTimeCompare([]byte(digest), []byte(req.ActionDigest)) != 1 {
			return decisionDraft{}, ErrInvalid
		}
	}
	req.ActionDigest = digest

	view := c.View
	if view.CanRemember {
		return decisionDraft{}, ErrInvalid
	}
	if view.RiskLevel != CliActionRiskLevelHigh && view.RiskLevel != CliActionRiskLevelCritical {
		return decisionDraft{}, ErrInvalid
	}
	if view.ActionCode == "" {
		view.ActionCode = req.ActionCode
	} else if view.ActionCode != req.ActionCode {
		return decisionDraft{}, ErrInvalid
	}
	if view.Domain == "" {
		view.Domain = req.Domain
	} else if view.Domain != req.Domain {
		return decisionDraft{}, ErrInvalid
	}
	if view.ActionDigest != "" {
		if !cliActionDigestPattern.MatchString(view.ActionDigest) ||
			subtle.ConstantTimeCompare([]byte(digest), []byte(view.ActionDigest)) != 1 {
			return decisionDraft{}, ErrInvalid
		}
	}
	view.ActionDigest = digest
	view.AgentRationale = SanitizeCliActionRationale(view.AgentRationale)
	view.TargetSummary = sanitizeCliActionRedactedText(view.TargetSummary, maxCliActionTargetSummaryRunes)
	view.CommandPreview = sanitizeCliActionRedactedText(view.CommandPreview, maxCliActionTargetSummaryRunes)
	if len(view.RiskFlags) > 0 {
		normalizedFlags := make([]string, 0, len(view.RiskFlags))
		seenFlags := make(map[string]struct{}, len(view.RiskFlags))
		for _, rawFlag := range view.RiskFlags {
			flag := strings.TrimSpace(rawFlag)
			if flag != CliActionRiskFlagSecurityDowngrade && flag != CliActionRiskFlagIrreversible {
				return decisionDraft{}, ErrInvalid
			}
			if _, dup := seenFlags[flag]; dup {
				continue
			}
			seenFlags[flag] = struct{}{}
			normalizedFlags = append(normalizedFlags, flag)
		}
		view.RiskFlags = normalizedFlags
	} else {
		view.RiskFlags = nil
	}
	if len(view.FrozenDiff) > maxCliActionDiffItems {
		return decisionDraft{}, ErrInvalid
	}
	if len(view.FrozenDiff) > 0 {
		diff := make([]CliActionDiffItem, 0, len(view.FrozenDiff))
		for _, item := range view.FrozenDiff {
			field := sanitizeCliActionPlainText(item.Field, maxCliActionDiffFieldRunes)
			if field == "" {
				return decisionDraft{}, ErrInvalid
			}
			diff = append(diff, CliActionDiffItem{
				Field:  field,
				Before: sanitizeCliActionRedactedText(item.Before, maxCliActionDiffValueRunes),
				After:  sanitizeCliActionRedactedText(item.After, maxCliActionDiffValueRunes),
			})
		}
		view.FrozenDiff = diff
	}
	view.CanRemember = false

	return decisionDraft{
		kind:     DecisionKindCliActionConfirmation,
		text:     "Approval needed: " + cliActionConfirmationTitle(view),
		request:  req,
		view:     view,
		lifetime: cliActionConfirmationTTL,
	}, nil
}

// ValidateCliActionDraft runs the production cli_action_confirmation draft
// validation and sanitization rules without persisting a decision.
func ValidateCliActionDraft(c CliActionConfirmationDecision) (CliActionConfirmationRequest, CliActionConfirmationView, error) {
	d, err := c.draft()
	if err != nil {
		return CliActionConfirmationRequest{}, CliActionConfirmationView{}, err
	}
	req, _ := d.request.(CliActionConfirmationRequest)
	view, _ := d.view.(CliActionConfirmationView)
	return req, view, nil
}

func cliActionConfirmationTitle(view CliActionConfirmationView) string {
	if view.TargetSummary != "" {
		return truncateRunes("Confirm "+view.ActionCode+" - "+view.TargetSummary, 240)
	}
	return "Confirm action: " + view.ActionCode
}

func cliActionConfirmationNoticeText(decisionID string, view CliActionConfirmationView, status, comment string, result decisionStoredResult) string {
	prefix := fmt.Sprintf("CLI action confirmation %s (%s): ", decisionID, view.ActionCode)
	switch status {
	case "succeeded":
		text := prefix + "the sponsor approved it and TeamHub ran it."
		if len(result.Data) > 0 && string(result.Data) != "null" {
			sanitized := SanitizeJSONHostPaths(result.Data)
			encoded, ok := sanitized.(json.RawMessage)
			if !ok {
				encoded = json.RawMessage(StripHostPaths(string(result.Data)))
			}
			text += "\nResult: " + truncateText(StripHostPaths(string(encoded)), 3000)
		}
		return text
	case "failed":
		return prefix + "the sponsor approved it, but it did not run: " + StripHostPaths(result.Outcome) + "\nNothing was changed by this call."
	case "unknown":
		return prefix + "the sponsor approved it, but its result is unknown: " + StripHostPaths(result.Outcome) + "\nCheck the target before submitting it again."
	case "denied":
		return deniedNotice(prefix+"the sponsor denied it, so it did not run.", comment)
	default:
		return prefix + "nobody decided it before the card expired, so it did not run."
	}
}

// reusePendingCliActionConfirmation returns an identical pending
// cli_action_confirmation card in the same Room so repeated calls do not flood
// the Sponsor's chat or Needs You inbox.
func reusePendingCliActionConfirmation(
	ctx context.Context, tx pgx.Tx, queries *store.Queries,
	tenantID, roomID, agentActorID, deciderActorID, actionDigest, alterEgoTaskID string,
) (CreateResult, bool, error) {
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "cli-action-confirmation|"+agentActorID+"|"+actionDigest); err != nil {
		return CreateResult{}, false, err
	}
	var (
		pending   CreateResult
		expiresAt pgtype.Timestamptz
	)
	err := tx.QueryRow(ctx, `SELECT message_id, id, expires_at FROM decisions
 WHERE tenant_id=$1 AND requested_by_actor_id=$2 AND decider_actor_id=$3
   AND kind='cli_action_confirmation' AND request->>'action_digest'=$4
   AND room_id=$5 AND status='pending' AND expires_at>clock_timestamp()
   AND alter_ego_task_id IS NOT DISTINCT FROM $6
 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
		tenantID, agentActorID, deciderActorID, actionDigest, roomID, optionalText(alterEgoTaskID),
	).Scan(&pending.MessageID, &pending.DecisionID, &expiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return CreateResult{}, false, nil
	}
	if err != nil {
		return CreateResult{}, false, err
	}
	if expiresAt.Valid {
		exp := expiresAt.Time.UTC()
		pending.ExpiresAt = &exp
	}
	pending.Status, pending.Replay = http.StatusOK, true
	return pending, true, nil
}

type cliActionOwnershipQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// VerifyCliActionExecutionOwnership re-verifies in PostgreSQL that
// sponsorActorID is still the active Sponsor of agentActorID in tenantID, and
// when computerID is set, that the Agent registration is still bound to
// computerID and the local_computers row still belongs to tenantID and
// sponsorActorID and is not removed.
func (s *Service) VerifyCliActionExecutionOwnership(
	ctx context.Context,
	tenantID, agentActorID, sponsorActorID, computerID string,
) error {
	if s == nil || s.pool == nil {
		return ErrForbidden
	}
	return verifyCliActionExecutionOwnership(ctx, s.pool, tenantID, agentActorID, sponsorActorID, computerID)
}

// ErrHumanConfirmationRoomUnavailable reports that the Human Computer owner has
// no active non-deleted Room in the workspace to host a confirmation card.
var ErrHumanConfirmationRoomUnavailable = errors.New("no active room available for human confirmation")

// HumanCliActionConfirmationResult describes a Tier C cli_action_confirmation
// card created or reused for a Human Computer owner.
type HumanCliActionConfirmationResult struct {
	DecisionID    string
	RoomID        string
	MessageID     string
	CardVersion   int64
	Status        string
	ExpiresAt     *time.Time
	PayloadDigest string
	View          CliActionConfirmationView
	Replay        bool
}

// CreateHumanCliActionConfirmation creates (or reuses an identical pending)
// Tier C cli_action_confirmation decision card owned and decided by the Human
// owner of computerID. Only HumanInitiatedCliActionCodeMcpToolsBaselineApprove
// is permitted on this human-initiated path; all other Tier C actions require
// an active Agent-Sponsor binding.
func (s *Service) CreateHumanCliActionConfirmation(
	ctx context.Context,
	tenantID, humanActorID, computerID string,
	confirmation CliActionConfirmationDecision,
) (HumanCliActionConfirmationResult, error) {
	if s == nil || s.pool == nil {
		return HumanCliActionConfirmationResult{}, ErrForbidden
	}
	tenantID = strings.TrimSpace(tenantID)
	humanActorID = strings.TrimSpace(humanActorID)
	computerID = strings.TrimSpace(computerID)
	if tenantID == "" || humanActorID == "" || computerID == "" {
		return HumanCliActionConfirmationResult{}, ErrInvalid
	}
	if confirmation.Request.ActionCode != HumanInitiatedCliActionCodeMcpToolsBaselineApprove {
		return HumanCliActionConfirmationResult{}, ErrForbidden
	}
	if subtle.ConstantTimeCompare([]byte(strings.TrimSpace(confirmation.Request.ComputerID)), []byte(computerID)) != 1 ||
		subtle.ConstantTimeCompare([]byte(strings.TrimSpace(confirmation.Request.SponsorActorID)), []byte(humanActorID)) != 1 {
		return HumanCliActionConfirmationResult{}, ErrForbidden
	}

	draft, err := confirmation.draft()
	if err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	cliReq, ok := draft.request.(CliActionConfirmationRequest)
	if !ok {
		return HumanCliActionConfirmationResult{}, ErrInvalid
	}
	cliView, ok := draft.view.(CliActionConfirmationView)
	if !ok {
		return HumanCliActionConfirmationResult{}, ErrInvalid
	}
	requestJSON, err := json.Marshal(cliReq)
	if err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	viewJSON, err := json.Marshal(cliView)
	if err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	sealedRequestJSON, payloadDigest, err := sealDecisionRequestEnvelope(
		draft.kind,
		viewJSON,
		requestJSON,
		TriggerSourceForeground,
	)
	if err != nil {
		return HumanCliActionConfirmationResult{}, err
	}

	tx, err := s.beginTx(ctx)
	if err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)

	if err := verifyHumanCliActionOwnership(ctx, tx, tenantID, humanActorID, computerID); err != nil {
		return HumanCliActionConfirmationResult{}, err
	}

	var (
		roomID          string
		humanActor      store.Actor
		excludedRoomIDs = []string{}
	)
	const maxRoomSelectionAttempts = 8
	for attempt := 0; attempt < maxRoomSelectionAttempts; attempt++ {
		var candidateRoomID string
		err = tx.QueryRow(ctx, `SELECT room.id
 FROM rooms room
 JOIN active_room_members member
   ON member.room_id = room.id
  AND member.tenant_id = room.tenant_id
 WHERE room.tenant_id = $1
   AND member.actor_id = $2
   AND room.deletion_started_at IS NULL
   AND room.deleted_at IS NULL
   AND room.archived_at IS NULL
   AND room.parent_room_id IS NULL
   AND room.side_chat_of_room_id IS NULL
   AND room_actor_participating(room.id, $2) IS TRUE
   AND (cardinality($3::text[]) = 0 OR NOT (room.id = ANY($3::text[])))
 ORDER BY (room.direct_human_actor_id IS NOT DISTINCT FROM $2 AND room.direct_agent_actor_id IS NOT NULL) DESC,
          room.created_at ASC,
          room.id ASC
 LIMIT 1`, tenantID, humanActorID, excludedRoomIDs).Scan(&candidateRoomID)
		if errors.Is(err, pgx.ErrNoRows) {
			return HumanCliActionConfirmationResult{}, ErrHumanConfirmationRoomUnavailable
		}
		if err != nil {
			return HumanCliActionConfirmationResult{}, err
		}

		// Isolate candidate room lock acquisition inside a savepoint so if
		// post-lock re-verification discovers a concurrent archive, leave,
		// removal, or deletion, rolling back the savepoint releases both
		// pg_advisory_xact_lock and FOR NO KEY UPDATE locks on the stale
		// candidate before advancing to the next room (preventing 40P01
		// lock-order inversion deadlocks with multi-room transactions).
		attemptTx, err := tx.Begin(ctx)
		if err != nil {
			return HumanCliActionConfirmationResult{}, err
		}
		attemptQueries := store.New(attemptTx)
		if err := attemptQueries.AcquireAdvisoryTransactionLock(ctx, "room-membership|"+candidateRoomID); err != nil {
			_ = attemptTx.Rollback(ctx)
			return HumanCliActionConfirmationResult{}, err
		}
		if err := attemptQueries.LockTenantDeliveryRooms(ctx, store.LockTenantDeliveryRoomsParams{
			TenantID: tenantID, RoomIds: []string{candidateRoomID},
		}); err != nil {
			_ = attemptTx.Rollback(ctx)
			return HumanCliActionConfirmationResult{}, err
		}
		// Re-verify all participation and lifecycle invariants under the room
		// lock so a concurrent archive, leave, removal, or deletion cannot
		// strand the confirmation card in an unusable Room.
		var stillEligible bool
		err = attemptTx.QueryRow(ctx, `SELECT EXISTS (
 SELECT 1
 FROM rooms room
 JOIN active_room_members member
   ON member.room_id = room.id
  AND member.tenant_id = room.tenant_id
 WHERE room.id = $1
   AND room.tenant_id = $2
   AND member.actor_id = $3
   AND room.deletion_started_at IS NULL
   AND room.deleted_at IS NULL
   AND room.archived_at IS NULL
   AND room.parent_room_id IS NULL
   AND room.side_chat_of_room_id IS NULL
   AND room_actor_participating(room.id, $3) IS TRUE
)`, candidateRoomID, tenantID, humanActorID).Scan(&stillEligible)
		if err != nil {
			_ = attemptTx.Rollback(ctx)
			return HumanCliActionConfirmationResult{}, err
		}
		if !stillEligible {
			if rbErr := attemptTx.Rollback(ctx); rbErr != nil {
				return HumanCliActionConfirmationResult{}, rbErr
			}
			excludedRoomIDs = append(excludedRoomIDs, candidateRoomID)
			continue
		}
		actorRow, actorErr := attemptQueries.GetHumanRoomMemberActor(ctx, store.GetHumanRoomMemberActorParams{
			RoomID: candidateRoomID, ActorID: humanActorID, TenantID: tenantID, Kind: "human",
		})
		if errors.Is(actorErr, pgx.ErrNoRows) {
			if rbErr := attemptTx.Rollback(ctx); rbErr != nil {
				return HumanCliActionConfirmationResult{}, rbErr
			}
			excludedRoomIDs = append(excludedRoomIDs, candidateRoomID)
			continue
		}
		if actorErr != nil {
			_ = attemptTx.Rollback(ctx)
			return HumanCliActionConfirmationResult{}, actorErr
		}
		if err := attemptTx.Commit(ctx); err != nil {
			return HumanCliActionConfirmationResult{}, err
		}
		roomID = candidateRoomID
		humanActor = actorRow
		break
	}
	if roomID == "" {
		return HumanCliActionConfirmationResult{}, ErrHumanConfirmationRoomUnavailable
	}

	if err := queries.AcquireAdvisoryTransactionLock(ctx, "cli-action-confirmation|"+humanActorID+"|"+cliReq.ActionDigest); err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	var (
		reused         HumanCliActionConfirmationResult
		reusedExpires  pgtype.Timestamptz
		reusedViewJSON json.RawMessage
		reusedReqJSON  json.RawMessage
	)
	err = tx.QueryRow(ctx, `SELECT decision.id, decision.room_id, decision.message_id, card.version, decision.status, decision.expires_at, decision.view, decision.request
 FROM decisions decision
 JOIN message_cards card ON card.message_id = decision.message_id
 WHERE decision.tenant_id = $1
   AND decision.requested_by_actor_id = $2
   AND decision.decider_actor_id = $2
   AND decision.kind = 'cli_action_confirmation'
   AND decision.request->>'action_digest' = $3
   AND decision.room_id = $4
   AND decision.status = 'pending'
   AND (decision.expires_at IS NULL OR decision.expires_at > clock_timestamp())
 ORDER BY decision.created_at DESC
 LIMIT 1`,
		tenantID, humanActorID, cliReq.ActionDigest, roomID,
	).Scan(
		&reused.DecisionID,
		&reused.RoomID,
		&reused.MessageID,
		&reused.CardVersion,
		&reused.Status,
		&reusedExpires,
		&reusedViewJSON,
		&reusedReqJSON,
	)
	if err == nil {
		if reusedExpires.Valid {
			exp := reusedExpires.Time.UTC()
			reused.ExpiresAt = &exp
		}
		if len(reusedViewJSON) > 0 {
			_ = json.Unmarshal(reusedViewJSON, &reused.View)
		} else {
			reused.View = cliView
		}
		if reusedDigest, _, ok := extractDecisionPayloadMetaStrict(reusedReqJSON); ok {
			reused.PayloadDigest = reusedDigest
		}
		reused.Replay = true
		if err := tx.Commit(ctx); err != nil {
			return HumanCliActionConfirmationResult{}, err
		}
		return reused, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return HumanCliActionConfirmationResult{}, err
	}

	content, err := messagecreation.Normalize([]messagecreation.Segment{
		{Type: "text", Content: draft.text},
	})
	if err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	message, err := messagecreation.Persist(ctx, queries, messagecreation.Draft{
		TenantID: tenantID,
		RoomID:   roomID,
		Author:   humanActor,
		Content:  content,
		Card: &messagecreation.Card{
			DecisionOwnerActorID: humanActor.ID,
			CardType:             "personal_notice",
			Intent:               "decision_requested",
		},
	})
	if err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	insert := store.InsertDecisionParams{
		ID:                 idgen.New("decision"),
		TenantID:           tenantID,
		RoomID:             roomID,
		MessageID:          message.Message.ID,
		Kind:               draft.kind,
		RequestedByActorID: humanActor.ID,
		DeciderActorID:     humanActor.ID,
		Request:            sealedRequestJSON,
		View:               viewJSON,
		LifetimeSeconds:    draft.lifetime.Seconds(),
	}
	expiresAt, err := queries.InsertDecision(ctx, insert)
	if err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	if expiresAt.Valid {
		if err := s.insertJobTx(ctx, tx, DecisionExpireArgs{DecisionID: insert.ID}, &river.InsertOpts{ScheduledAt: expiresAt.Time}); err != nil {
			return HumanCliActionConfirmationResult{}, err
		}
	}
	if _, err := publishCardMessage(ctx, queries, message); err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	var cardVersion int64
	if err := tx.QueryRow(ctx, `SELECT version FROM message_cards WHERE message_id=$1`, message.Message.ID).Scan(&cardVersion); err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	var expiresAtPtr *time.Time
	if expiresAt.Valid {
		exp := expiresAt.Time.UTC()
		expiresAtPtr = &exp
	}
	return HumanCliActionConfirmationResult{
		DecisionID:    insert.ID,
		RoomID:        roomID,
		MessageID:     message.Message.ID,
		CardVersion:   cardVersion,
		Status:        "pending",
		ExpiresAt:     expiresAtPtr,
		PayloadDigest: payloadDigest,
		View:          cliView,
	}, nil
}

func verifyHumanCliActionOwnership(
	ctx context.Context,
	q cliActionOwnershipQuerier,
	tenantID, humanActorID, computerID string,
) error {
	if q == nil ||
		strings.TrimSpace(tenantID) == "" ||
		strings.TrimSpace(humanActorID) == "" ||
		strings.TrimSpace(computerID) == "" {
		return ErrForbidden
	}
	var actorKind string
	err := q.QueryRow(ctx, `SELECT kind FROM actors WHERE id=$1 AND tenant_id=$2`,
		humanActorID, tenantID).Scan(&actorKind)
	if errors.Is(err, pgx.ErrNoRows) || actorKind != "human" {
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		return ErrForbidden
	}
	if err != nil {
		return err
	}
	var (
		ownerActorID string
		status       string
	)
	err = q.QueryRow(ctx, `SELECT owner_actor_id, status FROM local_computers
 WHERE computer_id=$1 AND owner_tenant_id=$2 AND removed_at IS NULL`,
		computerID, tenantID).Scan(&ownerActorID, &status)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrForbidden
	}
	if err != nil {
		return err
	}
	if status == "removed" || subtle.ConstantTimeCompare([]byte(ownerActorID), []byte(humanActorID)) != 1 {
		return ErrForbidden
	}
	return nil
}

func verifyCliActionExecutionOwnership(
	ctx context.Context,
	q cliActionOwnershipQuerier,
	tenantID, agentActorID, sponsorActorID, computerID string,
) error {
	if q == nil ||
		strings.TrimSpace(tenantID) == "" ||
		strings.TrimSpace(agentActorID) == "" ||
		strings.TrimSpace(sponsorActorID) == "" {
		return ErrForbidden
	}
	if subtle.ConstantTimeCompare([]byte(agentActorID), []byte(sponsorActorID)) == 1 {
		return verifyHumanCliActionOwnership(ctx, q, tenantID, sponsorActorID, computerID)
	}
	var (
		actualSponsor    string
		actualComputerID string
	)
	err := q.QueryRow(ctx, `SELECT created_by_actor_id, COALESCE(computer_id, '') FROM agent_registrations
 WHERE actor_id=$1 AND tenant_id=$2 AND status='active'`,
		agentActorID, tenantID).Scan(&actualSponsor, &actualComputerID)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrForbidden
	}
	if err != nil {
		return err
	}
	if subtle.ConstantTimeCompare([]byte(actualSponsor), []byte(sponsorActorID)) != 1 {
		return ErrForbidden
	}
	if strings.TrimSpace(computerID) == "" {
		return nil
	}
	if subtle.ConstantTimeCompare([]byte(actualComputerID), []byte(computerID)) != 1 {
		return ErrForbidden
	}
	var (
		ownerActorID string
		status       string
	)
	err = q.QueryRow(ctx, `SELECT owner_actor_id, status FROM local_computers
 WHERE computer_id=$1 AND owner_tenant_id=$2 AND removed_at IS NULL`,
		computerID, tenantID).Scan(&ownerActorID, &status)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrForbidden
	}
	if err != nil {
		return err
	}
	if status == "removed" || subtle.ConstantTimeCompare([]byte(ownerActorID), []byte(sponsorActorID)) != 1 {
		return ErrForbidden
	}
	return nil
}

func decisionMetaOfMessage(ctx context.Context, tx pgx.Tx, messageID string) (string, string, *time.Time, bool, json.RawMessage, error) {
	var (
		id        string
		status    string
		expiresAt pgtype.Timestamptz
		expired   bool
		view      json.RawMessage
	)
	err := tx.QueryRow(ctx, `SELECT id, status, expires_at, (expires_at IS NOT NULL AND expires_at <= clock_timestamp()) AS expired, view FROM decisions WHERE message_id=$1`, messageID).Scan(&id, &status, &expiresAt, &expired, &view)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", nil, false, nil, ErrIdempotencyConflict
	}
	if err != nil {
		return "", "", nil, false, nil, err
	}
	if expiresAt.Valid {
		exp := expiresAt.Time.UTC()
		return id, status, &exp, expired, view, nil
	}
	return id, status, nil, expired, view, nil
}

// LookupCliActionConfirmationReplay checks whether an existing room-agent or
// shared domain idempotency record already exists for (roomID,
// agentManagementID, idempotencyKey, sharedKey) without creating a decision
// card or mutating idempotency state.
//
// Lock ordering matches CreateDecision (room-membership -> room-agent
// idempotency key -> shared domain idempotency key) so concurrent retries
// serialize cleanly with in-flight card creation.
func (s *Service) LookupCliActionConfirmationReplay(
	ctx context.Context,
	roomID, agentManagementID, idempotencyKey string,
	requestHash []byte,
	principal *agentcredential.Principal,
	sharedKey *idempotency.Key,
) (CreateResult, bool, error) {
	if s == nil || strings.TrimSpace(idempotencyKey) == "" {
		return CreateResult{}, false, nil
	}
	if s.pool == nil && s.txBeginner == nil {
		return CreateResult{}, false, errors.New("typed card service is unavailable")
	}
	tx, err := s.beginTx(ctx)
	if err != nil {
		return CreateResult{}, false, err
	}
	defer tx.Rollback(ctx)

	operation := "createAgentMessage:" + roomID
	authority, replay, found, err := lockCreateReplayByRoomAgent(ctx, tx, roomID, agentManagementID, operation, idempotencyKey, requestHash)
	if err != nil {
		return CreateResult{}, false, err
	}
	if err := (DecisionCommand{Principal: principal}).revalidatePrincipal(ctx, tx, authority, agentManagementID, found); err != nil {
		return CreateResult{}, false, err
	}
	if found {
		var (
			status  string
			expired bool
		)
		if replay.DecisionID, status, replay.ExpiresAt, expired, replay.DecisionView, err = decisionMetaOfMessage(ctx, tx, replay.MessageID); err != nil {
			return CreateResult{}, false, err
		}
		if status != "pending" || expired {
			return CreateResult{}, false, ErrConflict
		}
		return replay, true, nil
	}
	if sharedKey != nil && sharedKey.Key != "" {
		if err := idempotency.Lock(ctx, tx, *sharedKey); err != nil {
			return CreateResult{}, false, err
		}
		sharedReplay, sharedFound, sharedErr := idempotency.Lookup(ctx, tx, *sharedKey, requestHash)
		if errors.Is(sharedErr, idempotency.ErrConflict) {
			return CreateResult{}, false, ErrIdempotencyConflict
		}
		if sharedErr != nil {
			return CreateResult{}, false, sharedErr
		}
		if sharedFound {
			var (
				status       string
				expired      bool
				decision     string
				expiresAt    *time.Time
				decisionView json.RawMessage
			)
			if decision, status, expiresAt, expired, decisionView, err = decisionMetaOfMessage(ctx, tx, sharedReplay.ResourceID); err != nil {
				return CreateResult{}, false, err
			}
			if status != "pending" || expired {
				return CreateResult{}, false, ErrConflict
			}
			return CreateResult{
				Status:       sharedReplay.Status,
				Body:         sharedReplay.Body,
				Replay:       true,
				MessageID:    sharedReplay.ResourceID,
				DecisionID:   decision,
				ExpiresAt:    expiresAt,
				DecisionView: decisionView,
			}, true, nil
		}
	}
	return CreateResult{}, false, nil
}
