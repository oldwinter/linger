package app

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

var cliOperationIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)

var (
	// ErrCliComputerNotBound reports that the authenticated Agent is not placed
	// on a Local Computer.
	ErrCliComputerNotBound = errors.New("agent is not placed on a local computer")
	// ErrCliComputerOwnershipForbidden reports that the Agent Sponsor does not
	// own the bound Local Computer or is not the deployment host owner.
	ErrCliComputerOwnershipForbidden = errors.New("agent sponsor does not own the bound computer or host")
	// ErrCliComputerUnavailable reports a transient failure resolving the
	// Agent's Local Computer or host ownership.
	ErrCliComputerUnavailable = errors.New("local computer service is temporarily unavailable")
)

// CliConfirmationSpec carries the server-side inputs required to open (or
// reuse) a Tier C cli_action_confirmation card and emit a unified
// pending_confirmation receipt.
type CliConfirmationSpec struct {
	ActionCode           string
	Domain               string
	RiskLevel            string
	ComputerID           string
	HostOwnerRequired    bool
	ExpectedStateVersion string
	Params               json.RawMessage
	FrozenDiff           []typedcard.CliActionDiffItem
	AgentRationale       string
	TargetSummary        string
	ActionSummary        string
	CommandPreview       string
	RiskFlags            []string
	OperationID          string
	SharedIdempotencyKey *idempotency.Key
	// RequestFingerprint optionally mixes caller-only request inputs (such as
	// raw pre-redaction rationale or caller-supplied expected_state_version)
	// into the idempotency request hash without altering the frozen execution
	// digest or sanitized Sponsor-facing card view.
	RequestFingerprint string
}

// CliPendingConfirmationResponse is the unified HTTP 200 receipt returned when
// a Tier C Agent CLI action posts or reuses a cli_action_confirmation card.
type CliPendingConfirmationResponse struct {
	Status            string `json:"status"`
	ApprovalRequestID string `json:"approval_request_id"`
	RoomID            string `json:"room_id"`
	MessageID         string `json:"message_id"`
	ExpiresAt         string `json:"expires_at"`
	ActionCode        string `json:"action_code"`
	ActionSummary     string `json:"action_summary"`
}

// authorizeCliFacadeAction extracts a strict Agent bearer credential, authorizes
// action through ActionPolicyTable, writes a structured audit record, and maps
// failures strictly onto canonical teamhubagentapi error envelopes (401/403/400/503).
func (a *App) authorizeCliFacadeAction(c *gin.Context, action string) (agentauth.Authorization, bool) {
	return a.authorizeCliFacadeActionWithContext(c.Request.Context(), c, action)
}

func (a *App) authorizeCliFacadeActionWithContext(authCtx context.Context, c *gin.Context, action string) (agentauth.Authorization, bool) {
	if authCtx == nil {
		authCtx = c.Request.Context()
	}
	token, ok := strictAgentBearer(c)
	if !ok {
		a.log().WarnContext(c.Request.Context(), "cli_facade.auth_denied",
			"request_id", requestIDOrNew(c),
			"action", action,
			"error_code", string(teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid),
		)
		a.writeAgentAPIError(c, http.StatusUnauthorized, teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid, "Agent credential is invalid or expired")
		return agentauth.Authorization{}, false
	}
	if a.agentAuth == nil {
		a.log().WarnContext(c.Request.Context(), "cli_facade.auth_unavailable",
			"request_id", requestIDOrNew(c),
			"action", action,
			"error_code", string(teamhubagentapi.AgentApiErrorCodeDependencyUnavailable),
		)
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Authorization service is temporarily unavailable")
		return agentauth.Authorization{}, false
	}
	auth, err := a.agentAuth.Authorize(authCtx, token, action)
	if err != nil {
		if c.Request.Context().Err() != nil {
			return agentauth.Authorization{}, false
		}
		a.writeCliFacadeAuthError(c, action, err)
		return agentauth.Authorization{}, false
	}
	if auth.Principal == nil {
		a.writeCliFacadeAuthError(c, action, agentauth.ErrForbidden)
		return agentauth.Authorization{}, false
	}
	a.log().InfoContext(c.Request.Context(), "cli_facade.authorized",
		"request_id", requestIDOrNew(c),
		"action", action,
		"tenant_id", auth.TenantID,
		"agent_actor_id", auth.AgentActorID,
		"agent_type", auth.AgentType,
		"policy_mode", auth.PolicyMode,
		"external_non_owner", auth.ExternalAttribution.ExternalNonOwner,
	)
	return auth, true
}

func (a *App) writeCliFacadeAuthError(c *gin.Context, action string, err error) {
	ctx := c.Request.Context()
	reqID := requestIDOrNew(c)
	switch {
	case errors.Is(err, agentauth.ErrCredentialInvalid):
		a.log().WarnContext(ctx, "cli_facade.auth_denied", "request_id", reqID, "action", action, "error_code", string(teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid))
		a.writeAgentAPIError(c, http.StatusUnauthorized, teamhubagentapi.AgentApiErrorCodeAgentCredentialInvalid, "Agent credential is invalid or expired")
	case errors.Is(err, agentauth.ErrInvalid):
		a.log().WarnContext(ctx, "cli_facade.auth_denied", "request_id", reqID, "action", action, "error_code", string(teamhubagentapi.AgentApiErrorCodeInvalidRequest))
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Agent command target is invalid")
	case errors.Is(err, agentauth.ErrReadOnlySweepForbidden):
		a.log().WarnContext(ctx, "cli_facade.auth_denied", "request_id", reqID, "action", action, "error_code", string(teamhubagentapi.AgentApiErrorCodeOperationForbidden), "reason", "read_only_sweep")
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Operation is forbidden under read_only_sweep policy")
	case errors.Is(err, agentauth.ErrExternalNonOwnerForbidden):
		a.log().WarnContext(ctx, "cli_facade.auth_denied", "request_id", reqID, "action", action, "error_code", string(teamhubagentapi.AgentApiErrorCodeOperationForbidden), "reason", "external_non_owner")
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Operation is forbidden in an external non-Owner context")
	case errors.Is(err, agentauth.ErrTaskContextForbidden):
		a.log().WarnContext(ctx, "cli_facade.auth_denied", "request_id", reqID, "action", action, "error_code", string(teamhubagentapi.AgentApiErrorCodeOperationForbidden), "reason", "task_context")
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, agentauth.TaskContextForbiddenMessage)
	case errors.Is(err, agentauth.ErrForbidden):
		a.log().WarnContext(ctx, "cli_facade.auth_denied", "request_id", reqID, "action", action, "error_code", string(teamhubagentapi.AgentApiErrorCodeOperationForbidden))
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Agent operation is not allowed")
	default:
		if ctx.Err() != nil {
			return
		}
		a.log().ErrorContext(ctx, "cli_facade.auth_error", "request_id", reqID, "action", action, "error_type", fmt.Sprintf("%T", err))
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Authorization service is temporarily unavailable")
	}
}

// resolveAgentOwnedComputer resolves the Agent's bound LocalComputer strictly
// from server-side placement records (never trusting caller-supplied computerId
// or tenantId), verifies Computer Owner == SponsorActorID, and when
// requireHostOwner is true verifies SponsorAccountID matches the deployment
// host owner account ID.
func (a *App) resolveAgentOwnedComputer(
	ctx context.Context,
	auth agentauth.Authorization,
	requireHostOwner bool,
) (agentruntimestate.LocalComputer, error) {
	if auth.Principal == nil ||
		strings.TrimSpace(auth.TenantID) == "" ||
		strings.TrimSpace(auth.AgentActorID) == "" ||
		strings.TrimSpace(auth.SponsorActorID) == "" {
		return agentruntimestate.LocalComputer{}, ErrCliComputerOwnershipForbidden
	}
	computerID, ownerActorID, err := a.resolveAgentLocalComputerPlacement(ctx, auth.TenantID, auth.AgentActorID)
	if errors.Is(err, pgx.ErrNoRows) {
		return agentruntimestate.LocalComputer{}, ErrCliComputerNotBound
	}
	if err != nil {
		return agentruntimestate.LocalComputer{}, fmt.Errorf("%w: %w", ErrCliComputerUnavailable, err)
	}
	if strings.TrimSpace(computerID) == "" ||
		subtle.ConstantTimeCompare([]byte(ownerActorID), []byte(auth.SponsorActorID)) != 1 {
		return agentruntimestate.LocalComputer{}, ErrCliComputerOwnershipForbidden
	}
	computer, err := a.lookupLocalComputer(ctx, computerID)
	if errors.Is(err, agentruntimestate.ErrNotFound) {
		return agentruntimestate.LocalComputer{}, ErrCliComputerNotBound
	}
	if err != nil {
		return agentruntimestate.LocalComputer{}, fmt.Errorf("%w: %w", ErrCliComputerUnavailable, err)
	}
	if computer.Status == "removed" ||
		computer.Owner.TenantID != auth.TenantID ||
		subtle.ConstantTimeCompare([]byte(computer.Owner.OwnerActorID), []byte(auth.SponsorActorID)) != 1 {
		return agentruntimestate.LocalComputer{}, ErrCliComputerOwnershipForbidden
	}
	if requireHostOwner {
		if strings.TrimSpace(auth.SponsorAccountID) == "" {
			return agentruntimestate.LocalComputer{}, ErrCliComputerOwnershipForbidden
		}
		hostOwnerAccountID, err := a.resolveDeploymentHostOwnerAccountID(ctx)
		if errors.Is(err, pgx.ErrNoRows) {
			return agentruntimestate.LocalComputer{}, ErrCliComputerOwnershipForbidden
		}
		if err != nil {
			return agentruntimestate.LocalComputer{}, fmt.Errorf("%w: %w", ErrCliComputerUnavailable, err)
		}
		if strings.TrimSpace(hostOwnerAccountID) == "" ||
			subtle.ConstantTimeCompare([]byte(auth.SponsorAccountID), []byte(hostOwnerAccountID)) != 1 {
			return agentruntimestate.LocalComputer{}, ErrCliComputerOwnershipForbidden
		}
	}
	return computer, nil
}

func (a *App) resolveAgentLocalComputerPlacement(ctx context.Context, tenantID, agentActorID string) (string, string, error) {
	if a.agentPlacementResolver != nil {
		return a.agentPlacementResolver(ctx, tenantID, agentActorID)
	}
	if a.agents == nil {
		return "", "", errors.New("agent registry service is unavailable")
	}
	return a.agents.LocalComputerPlacement(ctx, tenantID, agentActorID)
}

func (a *App) lookupLocalComputer(ctx context.Context, computerID string) (agentruntimestate.LocalComputer, error) {
	if a.localComputerGetter != nil {
		return a.localComputerGetter(ctx, computerID)
	}
	if a.agentRuntimeState == nil {
		return agentruntimestate.LocalComputer{}, errors.New("agent runtime state service is unavailable")
	}
	return a.agentRuntimeState.GetLocalComputer(ctx, computerID)
}

// authorizeUserArtifactOwnerAction authorizes an Agent CLI action scoped to a
// bound Human's personal artifacts (Personal Wiki, Personal Memory, Life
// Alchemy, Live Studio, Pinned Widgets, Needs You inbox). It strictly requires
// a bound UserArtifactOwnerActorID and UserArtifactOwnerAccountID and fails
// closed on unbound General Agents or cross-Human Sponsor/owner conflicts.
func (a *App) authorizeUserArtifactOwnerAction(
	c *gin.Context,
	action, domainLabel string,
) (agentauth.Authorization, string, string, bool) {
	auth, ok := a.authorizeCliFacadeAction(c, action)
	if !ok {
		return agentauth.Authorization{}, "", "", false
	}
	if auth.Principal == nil || strings.TrimSpace(auth.TenantID) == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, domainLabel+" requires a bound Human owner")
		return agentauth.Authorization{}, "", "", false
	}
	ownerActorID := strings.TrimSpace(auth.UserArtifactOwnerActorID)
	sponsorActorID := strings.TrimSpace(auth.SponsorActorID)
	ownerAccountID := strings.TrimSpace(auth.UserArtifactOwnerAccountID)
	if ownerActorID == "" || (sponsorActorID != "" && ownerActorID != sponsorActorID) || ownerAccountID == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, domainLabel+" requires a bound Human owner")
		return agentauth.Authorization{}, "", "", false
	}
	return auth, ownerActorID, ownerAccountID, true
}

var (
	agentSensitiveSecretPatterns = agentruntimestate.SensitiveSecretPatterns()
	agentURLSignedParamPattern   = regexp.MustCompile(`(?i)[?#&;](?:x-amz-signature|x-amz-credential|x-amz-security-token|x-amz-algorithm|x-goog-signature|x-goog-credential|googleaccessid|sig|signature|access_token|id_token|refresh_token|auth_token|download_token|token|api_key|apikey|secret)=`)
	// Match signed/token key followed by any unicode.IsSpace characters and '='.
	// Trailing whitespace after '=' is skipped in Go so consecutive empty
	// assignments (e.g. sig=\u2028token="fixture") never consume the next key.
	agentSignedParamKeyEqPattern = regexp.MustCompile(`(?i)(?:x-amz-signature|x-amz-credential|x-amz-security-token|x-amz-algorithm|x-goog-signature|x-goog-credential|googleaccessid|sig|signature|access_token|id_token|refresh_token|auth_token|download_token|token|api_key|apikey|secret)[\s\p{Z}\v\x{0085}]*=`)
)

func isASCIIAlphaNum(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9')
}

func isSignedParamKeyChar(b byte) bool {
	return isASCIIAlphaNum(b) || b == '_' || b == '-'
}

func isLineBreakRune(r rune) bool {
	return r == '\n' || r == '\r' || r == '\u2028' || r == '\u2029'
}

func signedParamWrapperClose(open byte) (byte, bool) {
	switch open {
	case '"':
		return '"', true
	case '\'':
		return '\'', true
	case '`':
		return '`', true
	case '{':
		return '}', true
	case '[':
		return ']', true
	case '<':
		return '>', true
	case '(':
		return ')', true
	default:
		return 0, false
	}
}

func signedParamQuoteSlot(quote byte) int {
	switch quote {
	case '"':
		return 0
	case '\'':
		return 1
	default:
		return 2
	}
}

type signedParamMatch struct {
	keyStart int
	eqEnd    int
	valStart int
}

type signedParamScanState struct {
	bracketClosersBuilt bool
	bracketClosers      map[int]int
	noCloserUntil       [3]int
	signedValStarts     map[int]struct{}
}

func isQuotedSignedValOpener(value string, quotePos int, quote rune) bool {
	nextPos := quotePos + utf8.RuneLen(quote)
	if nextPos >= len(value) {
		return false
	}
	nextR, _ := utf8.DecodeRuneInString(value[nextPos:])
	return unicode.IsLetter(nextR) || unicode.IsDigit(nextR) || nextR == '_'
}

func signedParamHasDirectValue(
	value string,
	valStart int,
	state *signedParamScanState,
	seenQuoteOnLine [3]bool,
) bool {
	if valStart >= len(value) {
		return false
	}
	if closeDelim, wrapped := signedParamWrapperClose(value[valStart]); wrapped {
		openDelim := value[valStart]
		if openDelim != closeDelim {
			if !state.bracketClosersBuilt {
				state.bracketClosers = buildSignedParamBracketClosers(value)
				state.bracketClosersBuilt = true
			}
			if _, ok := state.bracketClosers[valStart]; ok {
				return true
			}
		} else if slot := signedParamQuoteSlot(openDelim); slot >= 0 && slot < len(seenQuoteOnLine) && seenQuoteOnLine[slot] {
			return true
		}
		if valStart+1 >= len(value) {
			return false
		}
		r, _ := utf8.DecodeRuneInString(value[valStart+1:])
		return !unicode.IsSpace(r) && r >= 0x20 && r != 0x7f && r != '&' && r != ';' && r != ','
	}
	r, _ := utf8.DecodeRuneInString(value[valStart:])
	if unicode.IsSpace(r) || r < 0x20 || r == 0x7f {
		return false
	}
	switch r {
	case '&', ';', ',', '\'', '"', '`', '(', ')', '[', ']', '{', '}', '<', '>':
		return false
	}
	return true
}

func buildSignedParamBracketClosers(value string) map[int]int {
	closers := make(map[int]int)
	var braceStack, bracketStack, angleStack, parenStack []int
	for i := 0; i < len(value); {
		r, size := utf8.DecodeRuneInString(value[i:])
		if isLineBreakRune(r) {
			braceStack = braceStack[:0]
			bracketStack = bracketStack[:0]
			angleStack = angleStack[:0]
			parenStack = parenStack[:0]
			i += size
			continue
		}
		switch r {
		case '{':
			braceStack = append(braceStack, i)
		case '}':
			if n := len(braceStack); n > 0 {
				closers[braceStack[n-1]] = i
				braceStack = braceStack[:n-1]
			}
		case '[':
			bracketStack = append(bracketStack, i)
		case ']':
			if n := len(bracketStack); n > 0 {
				closers[bracketStack[n-1]] = i
				bracketStack = bracketStack[:n-1]
			}
		case '<':
			angleStack = append(angleStack, i)
		case '>':
			if n := len(angleStack); n > 0 {
				closers[angleStack[n-1]] = i
				angleStack = angleStack[:n-1]
			}
		case '(':
			parenStack = append(parenStack, i)
		case ')':
			if n := len(parenStack); n > 0 {
				closers[parenStack[n-1]] = i
				parenStack = parenStack[:n-1]
			}
		}
		i += size
	}
	return closers
}

func scanSignedParamValue(value string, valStart int, state *signedParamScanState) int {
	if valStart >= len(value) {
		return valStart
	}
	if closeDelim, wrapped := signedParamWrapperClose(value[valStart]); wrapped {
		openDelim := value[valStart]
		if openDelim != closeDelim {
			if !state.bracketClosersBuilt {
				state.bracketClosers = buildSignedParamBracketClosers(value)
				state.bracketClosersBuilt = true
			}
			if closer, ok := state.bracketClosers[valStart]; ok {
				return closer + 1
			}
		} else {
			quoteIdx := signedParamQuoteSlot(openDelim)
			if quoteIdx >= 0 && quoteIdx < len(state.noCloserUntil) && valStart >= state.noCloserUntil[quoteIdx] {
				stoppedEarly := false
				for j := valStart + 1; j < len(value); {
					r, size := utf8.DecodeRuneInString(value[j:])
					if isLineBreakRune(r) {
						state.noCloserUntil[quoteIdx] = j
						stoppedEarly = true
						break
					}
					if r == rune(closeDelim) {
						if _, isNextValStart := state.signedValStarts[j]; isNextValStart && isQuotedSignedValOpener(value, j, r) {
							// This quote opens the next signed parameter's value, not ours.
							stoppedEarly = true
							break
						}
						return j + size
					}
					j += size
				}
				if !stoppedEarly {
					state.noCloserUntil[quoteIdx] = len(value)
				}
			}
		}
		// Unclosed wrapper fallback: scan until whitespace/Unicode space or &, ;, ,
		j := valStart + 1
		for j < len(value) {
			r, size := utf8.DecodeRuneInString(value[j:])
			if unicode.IsSpace(r) || r < 0x20 || r == 0x7f || r == '&' || r == ';' || r == ',' {
				break
			}
			j += size
		}
		if j > valStart+1 {
			return j
		}
		return valStart
	}

	// Unquoted value: stop at whitespace/Unicode spaces or wrapping/delimiter punctuation.
	j := valStart
	for j < len(value) {
		r, size := utf8.DecodeRuneInString(value[j:])
		if unicode.IsSpace(r) || r < 0x20 || r == 0x7f {
			break
		}
		switch r {
		case '&', ';', ',', '\'', '"', '`', '(', ')', '[', ']', '{', '}', '<', '>':
			return j
		}
		j += size
	}
	return j
}

func redactSignedParams(value string) string {
	rawMatches := agentSignedParamKeyEqPattern.FindAllStringIndex(value, -1)
	if len(rawMatches) == 0 {
		return value
	}
	validMatches := make([]signedParamMatch, 0, len(rawMatches))
	for _, loc := range rawMatches {
		keyStart, eqEnd := loc[0], loc[1]
		if keyStart > 0 && isSignedParamKeyChar(value[keyStart-1]) {
			// Compound identifier such as show-token=false or my_sig=1; leave intact.
			continue
		}
		valStart := eqEnd
		for valStart < len(value) {
			r, size := utf8.DecodeRuneInString(value[valStart:])
			if !unicode.IsSpace(r) {
				break
			}
			valStart += size
		}
		validMatches = append(validMatches, signedParamMatch{
			keyStart: keyStart,
			eqEnd:    eqEnd,
			valStart: valStart,
		})
	}
	if len(validMatches) == 0 {
		return value
	}
	state := signedParamScanState{
		signedValStarts: make(map[int]struct{}, len(validMatches)),
	}
	skipEmpty := make([]bool, len(validMatches))
	hasDirectValue := make([]bool, len(validMatches))
	contiguousChainHasDirectValue := make([]bool, len(validMatches))
	hasAnyRedaction := make([]bool, len(validMatches))
	cursor := len(value)
	var seenQuoteOnLine [3]bool
	for i := len(validMatches) - 1; i >= 0; i-- {
		m := validMatches[i]
		targetCursor := m.valStart + 1
		if targetCursor > len(value) {
			targetCursor = len(value)
		}
		for cursor > targetCursor {
			r, size := utf8.DecodeLastRuneInString(value[:cursor])
			cursor -= size
			if isLineBreakRune(r) {
				seenQuoteOnLine = [3]bool{}
				continue
			}
			if r == '"' || r == '\'' || r == '`' {
				if slot := signedParamQuoteSlot(byte(r)); slot >= 0 && slot < len(seenQuoteOnLine) {
					seenQuoteOnLine[slot] = true
				}
			}
		}
		contiguousLink := i+1 < len(validMatches) && m.eqEnd == validMatches[i+1].keyStart
		spacedLink := !contiguousLink && i+1 < len(validMatches) && m.valStart == validMatches[i+1].keyStart
		if !contiguousLink && !spacedLink {
			hasDirectValue[i] = signedParamHasDirectValue(value, m.valStart, &state, seenQuoteOnLine)
		}
		if hasDirectValue[i] {
			contiguousChainHasDirectValue[i] = true
		} else if contiguousLink {
			contiguousChainHasDirectValue[i] = contiguousChainHasDirectValue[i+1]
		}
		if contiguousLink {
			skipEmpty[i] = contiguousChainHasDirectValue[i+1]
		} else if spacedLink {
			skipEmpty[i] = hasAnyRedaction[i+1]
		}
		hasAnyRedaction[i] = hasDirectValue[i] || skipEmpty[i] || contiguousLink
		if !skipEmpty[i] && hasDirectValue[i] && m.valStart < len(value) {
			if closeDelim, wrapped := signedParamWrapperClose(value[m.valStart]); wrapped && closeDelim == value[m.valStart] {
				state.signedValStarts[m.valStart] = struct{}{}
			}
		}
	}
	var out strings.Builder
	out.Grow(len(value))
	pos := 0
	for i, m := range validMatches {
		if m.keyStart < pos {
			continue
		}
		if skipEmpty[i] {
			// Empty assignment immediately followed by another signed assignment
			// with a real value (e.g. sig=\u2028token="fixture"): leave this key=
			// intact so the next assignment redacts its full value cleanly.
			continue
		}
		valEnd := scanSignedParamValue(value, m.valStart, &state)
		if valEnd <= m.valStart {
			out.WriteString(value[pos:m.eqEnd])
			pos = m.eqEnd
			continue
		}
		out.WriteString(value[pos:m.keyStart])
		out.WriteString("[REDACTED]")
		pos = valEnd
	}
	out.WriteString(value[pos:])
	return out.String()
}

func httpSchemeLenAt(value string, pos int) int {
	if pos > 0 && isASCIIAlphaNum(value[pos-1]) {
		return 0
	}
	rest := value[pos:]
	if len(rest) >= 8 && strings.EqualFold(rest[:8], "https://") {
		return 8
	}
	if len(rest) >= 7 && strings.EqualFold(rest[:7], "http://") {
		return 7
	}
	return 0
}

func scanBoundedURLCandidate(value string, start, schemeLen int) int {
	j := start + schemeLen
	parenDepth := 0
	for j < len(value) {
		r, size := utf8.DecodeRuneInString(value[j:])
		if unicode.IsSpace(r) || r < 0x20 || r == 0x7f {
			break
		}
		switch r {
		case '<', '>', '"', '\'', '`', '[', ']', '{', '}':
			goto trimTrailing
		case '(':
			parenDepth++
		case ')':
			if parenDepth == 0 {
				goto trimTrailing
			}
			parenDepth--
		}
		j += size
	}
trimTrailing:
	end := j
	for end > start+schemeLen {
		switch value[end-1] {
		case '.', ',', ';', ':', '!', '?':
			end--
		default:
			return end
		}
	}
	return end
}

func redactSignedDownloadURLs(value string) string {
	var out strings.Builder
	out.Grow(len(value))
	for i := 0; i < len(value); {
		schemeLen := httpSchemeLenAt(value, i)
		if schemeLen == 0 {
			out.WriteByte(value[i])
			i++
			continue
		}
		end := scanBoundedURLCandidate(value, i, schemeLen)
		candidate := value[i:end]
		if agentURLSignedParamPattern.MatchString(candidate) {
			out.WriteString("[REDACTED_URL]")
		} else {
			out.WriteString(candidate)
		}
		i = end
	}
	return redactSignedParams(out.String())
}

// SanitizeAgentSensitiveText strips NUL/invalid UTF-8 bytes, signed download
// URLs/tokens, local host filesystem paths, and embedded credentials/secrets
// from Agent-visible text.
func SanitizeAgentSensitiveText(value string) string {
	if value == "" {
		return ""
	}
	cleaned := strings.ReplaceAll(strings.ToValidUTF8(value, ""), "\x00", "")
	cleaned = redactSignedDownloadURLs(cleaned)
	cleaned = StripHostPaths(cleaned)
	cleaned = agentruntimestate.RedactRoutineRunText(cleaned)
	for _, pat := range agentSensitiveSecretPatterns {
		cleaned = pat.ReplaceAllString(cleaned, "[REDACTED]")
	}
	if webhook.RedactAgentText(cleaned) == webhook.RedactedPreviewValue {
		return webhook.RedactedPreviewValue
	}
	return cleaned
}

// SanitizeAgentRationale strips ASCII/C1 control characters and Unicode bidi
// override/isolate characters, redacts signed download URLs, host paths,
// file:// URLs, and embedded credentials/secrets, collapses whitespace to
// single spaces, trims, and performs the sole final truncation to at most 240
// runes.
func SanitizeAgentRationale(raw string) string {
	if raw == "" {
		return ""
	}
	// Strip control and bidi override runes without truncating first so
	// directional controls cannot split path or secret patterns and path
	// redaction expansion cannot clip trailing signed URLs before redaction.
	cleaned := typedcard.StripControlAndBidi(raw)
	cleaned = SanitizeAgentSensitiveText(cleaned)
	return typedcard.SanitizeCliActionRationale(cleaned)
}

// StripHostPaths redacts local host filesystem paths (/Users/..., /home/...,
// /private/..., home dotdirs/Library, file:// URLs, C:\Users\...) before
// returning data to Agents or confirmation card views.
func StripHostPaths(value string) string {
	return typedcard.StripHostPaths(value)
}

// SanitizeJSONHostPaths recursively redacts host filesystem paths and file://
// URLs from any JSON-compatible Go value (strings, slices, maps,
// json.RawMessage, and JSON-serializable structs).
func SanitizeJSONHostPaths(v any) any {
	return typedcard.SanitizeJSONHostPaths(v)
}

// ResolveEffectiveRedact resolves whether sensitive fields must be redacted
// in a CLI facade response. Redaction defaults to true, and requesting
// redact=false is permitted only for anotherme Agents outside read_only_sweep,
// external non-Owner taint, and Task alter_ego contexts.
func ResolveEffectiveRedact(auth agentauth.Authorization, requested *bool) (bool, error) {
	if requested == nil || *requested {
		return true, nil
	}
	if auth.Principal == nil || auth.AgentType != "anotherme" {
		return true, agentauth.ErrForbidden
	}
	if auth.IsReadOnlySweep() {
		return true, agentauth.ErrReadOnlySweepForbidden
	}
	if auth.ExternalAttribution.ExternalNonOwner {
		return true, agentauth.ErrExternalNonOwnerForbidden
	}
	if auth.ParticipantTaskID != "" {
		return true, agentauth.ErrTaskContextForbidden
	}
	return false, nil
}

// createAndWriteCliConfirmation enforces hard pre-card security gates, creates
// (or reuses an identical pending) Sponsor-locked cli_action_confirmation card,
// emits an audit log, and writes the unified HTTP 200 pending_confirmation
// receipt.
func (a *App) createAndWriteCliConfirmation(
	c *gin.Context,
	auth agentauth.Authorization,
	spec CliConfirmationSpec,
) bool {
	ctx := c.Request.Context()
	// Hard pre-card security gates: external non-Owner, read_only_sweep, and
	// alter_ego Task contexts must fail closed with HTTP 403 and NEVER open a card.
	if auth.ExternalAttribution.ExternalNonOwner {
		a.writeCliFacadeAuthError(c, spec.ActionCode, agentauth.ErrExternalNonOwnerForbidden)
		return false
	}
	if auth.IsReadOnlySweep() {
		a.writeCliFacadeAuthError(c, spec.ActionCode, agentauth.ErrReadOnlySweepForbidden)
		return false
	}
	if auth.ParticipantTaskID != "" {
		a.writeCliFacadeAuthError(c, spec.ActionCode, agentauth.ErrTaskContextForbidden)
		return false
	}
	if auth.Principal == nil || strings.TrimSpace(auth.SponsorActorID) == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Confirmation requires a Human Sponsor")
		return false
	}
	if spec.HostOwnerRequired {
		if strings.TrimSpace(auth.SponsorAccountID) == "" {
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Confirmation requires the deployment host owner")
			return false
		}
		hostOwnerAccountID, err := a.resolveDeploymentHostOwnerAccountID(ctx)
		if errors.Is(err, pgx.ErrNoRows) {
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Confirmation requires the deployment host owner")
			return false
		}
		if err != nil {
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Confirmation is temporarily unavailable")
			return false
		}
		if strings.TrimSpace(hostOwnerAccountID) == "" ||
			subtle.ConstantTimeCompare([]byte(auth.SponsorAccountID), []byte(hostOwnerAccountID)) != 1 {
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Confirmation requires the deployment host owner")
			return false
		}
	}

	roomID, err := a.resolveCliConfirmationRoom(ctx, auth)
	if err != nil || strings.TrimSpace(roomID) == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeForbidden, "Run this command from a chat its sponsor can see to request confirmation")
		return false
	}

	req := typedcard.CliActionConfirmationRequest{
		ActionCode:           spec.ActionCode,
		Domain:               spec.Domain,
		ComputerID:           spec.ComputerID,
		HostOwnerRequired:    spec.HostOwnerRequired,
		ExpectedStateVersion: spec.ExpectedStateVersion,
		SponsorActorID:       auth.SponsorActorID,
		SponsorAccountID:     auth.SponsorAccountID,
		Params:               spec.Params,
	}
	digest, err := typedcard.ComputeCliActionDigest(req)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Confirmation request parameters are invalid")
		return false
	}
	req.ActionDigest = digest

	sanitizedRationale := SanitizeAgentRationale(spec.AgentRationale)
	sanitizedTarget := SanitizeAgentRationale(spec.TargetSummary)
	sanitizedSummary := SanitizeAgentRationale(spec.ActionSummary)
	if sanitizedSummary == "" {
		if sanitizedTarget != "" {
			sanitizedSummary = sanitizedTarget
		} else {
			sanitizedSummary = req.ActionCode
		}
	}
	var sanitizedDiff []typedcard.CliActionDiffItem
	if len(spec.FrozenDiff) > 0 {
		sanitizedDiff = make([]typedcard.CliActionDiffItem, 0, len(spec.FrozenDiff))
		for _, item := range spec.FrozenDiff {
			sanitizedDiff = append(sanitizedDiff, typedcard.CliActionDiffItem{
				Field:  sanitizeDryRunFieldText(item.Field, 120),
				Before: sanitizeDryRunFieldText(item.Before, 500),
				After:  sanitizeDryRunFieldText(item.After, 500),
			})
		}
	}
	view := typedcard.CliActionConfirmationView{
		ActionCode:     req.ActionCode,
		Domain:         req.Domain,
		RiskLevel:      spec.RiskLevel,
		FrozenDiff:     sanitizedDiff,
		AgentRationale: sanitizedRationale,
		TargetSummary:  sanitizedTarget,
		ActionDigest:   digest,
		CanRemember:    false,
		CommandPreview: SanitizeAgentRationale(spec.CommandPreview),
		RiskFlags:      spec.RiskFlags,
	}

	var runID string
	if a.typedCards != nil && a.cliCreateDecision == nil {
		claimedRun, runErr := a.typedCards.RunClaim(ctx, auth.TenantID, auth.AgentActorID, auth.RoomID)
		if runErr != nil {
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Confirmation is temporarily unavailable")
			return false
		}
		runID = claimedRun.String
	}

	key := strings.TrimSpace(spec.OperationID)
	if key == "" {
		key = strings.TrimSpace(c.GetHeader("X-TeamHub-Operation-Id"))
	}
	if key != "" && (!utf8.ValidString(key) || !cliOperationIDPattern.MatchString(key)) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "operation_id must be 1 to 128 ASCII identifier characters without NUL or control bytes")
		return false
	}
	if key == "" {
		key = "cli-action-confirmation-" + idgen.New("request")
	}
	hashInput := roomID + "\x00" + digest
	if spec.RequestFingerprint != "" {
		hashInput += "\x00" + spec.RequestFingerprint
	}
	hash := sha256.Sum256([]byte(hashInput))
	cardCtx := messagecreation.WithRunClaim(ctx, "")
	card, err := a.createCliConfirmationDecision(cardCtx, roomID, auth.AgentID, key, hash[:], typedcard.DecisionCommand{
		Principal:            auth.Principal,
		DeciderActorID:       auth.SponsorActorID,
		RunID:                runID,
		AlterEgoTaskID:       auth.ParticipantTaskID,
		SharedIdempotencyKey: spec.SharedIdempotencyKey,
		CliActionConfirmation: &typedcard.CliActionConfirmationDecision{
			Request: req,
			View:    view,
		},
	})
	if errors.Is(err, typedcard.ErrInvalid) && !errors.Is(err, typedcard.ErrAssigneeNotMember) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Confirmation request is invalid")
		return false
	}
	if a.writeDecisionRequestError(c, err) {
		return false
	}

	expiresAt := ""
	if card.ExpiresAt != nil && !card.ExpiresAt.IsZero() {
		expiresAt = card.ExpiresAt.UTC().Format(time.RFC3339)
	}
	a.log().InfoContext(ctx, "cli_action_confirmation.issued",
		"request_id", requestIDOrNew(c),
		"decision_id", card.DecisionID,
		"room_id", roomID,
		"message_id", card.MessageID,
		"tenant_id", auth.TenantID,
		"agent_actor_id", auth.AgentActorID,
		"sponsor_actor_id", auth.SponsorActorID,
		"action_code", req.ActionCode,
		"domain", req.Domain,
		"risk_level", view.RiskLevel,
		"action_digest", digest,
		"computer_id", req.ComputerID,
		"host_owner_required", req.HostOwnerRequired,
		"replay", card.Replay,
	)

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, CliPendingConfirmationResponse{
		Status:            "pending_confirmation",
		ApprovalRequestID: card.DecisionID,
		RoomID:            roomID,
		MessageID:         card.MessageID,
		ExpiresAt:         expiresAt,
		ActionCode:        req.ActionCode,
		ActionSummary:     sanitizedSummary,
	})
	return true
}

func (a *App) resolveCliConfirmationRoom(ctx context.Context, auth agentauth.Authorization) (string, error) {
	if a.cliConfirmationRoom != nil {
		return a.cliConfirmationRoom(ctx, auth)
	}
	if a.typedCards == nil {
		return "", errors.New("typed card service is unavailable")
	}
	return a.sponsorConfirmationRoom(ctx, auth)
}

func (a *App) createCliConfirmationDecision(
	ctx context.Context,
	roomID, agentID, key string,
	digest []byte,
	command typedcard.DecisionCommand,
) (typedcard.CreateResult, error) {
	if a.cliCreateDecision != nil {
		return a.cliCreateDecision(ctx, roomID, agentID, key, digest, command)
	}
	if a.typedCards == nil {
		return typedcard.CreateResult{}, errors.New("typed card service is unavailable")
	}
	return a.typedCards.CreateDecision(ctx, roomID, agentID, key, digest, command)
}
