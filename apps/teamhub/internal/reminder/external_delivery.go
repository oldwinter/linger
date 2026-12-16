package reminder

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	externalDeliveryJobKind      = "reminder.external_delivery"
	externalDeliveryMaxAttempts  = 4
	maxExternalTargetRunes       = 256
	maxExternalSummaryBodyRunes  = 3500
	maxExternalDeliveryDetailLen = 500

	externalRouteKindChannelBinding  = "channel_binding"
	externalRouteKindIMChannel       = "im_channel"
	externalRouteKindOAuthConnection = "oauth_connection"
)

var (
	linearIssueIdentifierPattern = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9]{0,15}-[1-9][0-9]*$`)
	externalTargetTokenPattern   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
	externalSecretLikePattern    = regexp.MustCompile(`(?i)^(xox[baprs]-|sk_[a-z0-9]+_|gh[pousr]_|lin_api_|whsec_|hooks\.slack\.com|bearer_)`)
)

// ExternalDeliveryBindingSnapshot pins the exact owner-authorized route,
// workspace, connection revision, and agent grant verified at Stage-1 so
// Routine Runs and Stage-2 re-verification never silently switch workspaces
// or channels.
type ExternalDeliveryBindingSnapshot struct {
	Version              int    `json:"version"`
	RouteKind            string `json:"route_kind"`
	Provider             string `json:"provider"`
	WorkspaceID          string `json:"workspace_id,omitempty"`
	ExternalChannelID    string `json:"external_channel_id"`
	MentionActorID       string `json:"mention_actor_id,omitempty"`
	BindingID            string `json:"binding_id,omitempty"`
	BindingAgentActorID  string `json:"binding_agent_actor_id,omitempty"`
	BindingRevision      int64  `json:"binding_revision,omitempty"`
	BindingUpdatedAt     string `json:"binding_updated_at,omitempty"`
	CredentialDigest     string `json:"credential_digest,omitempty"`
	ConnectionID         string `json:"connection_id,omitempty"`
	ConnectionRevision   int64  `json:"connection_revision,omitempty"`
	UpstreamConnectionID string `json:"upstream_connection_id,omitempty"`
	GrantID              string `json:"grant_id,omitempty"`
	GrantRevision        int64  `json:"grant_revision,omitempty"`
	GrantAgentActorID    string `json:"grant_agent_actor_id,omitempty"`
	OutboundRoomID       string `json:"outbound_room_id,omitempty"`
	BotActorID           string `json:"bot_actor_id,omitempty"`
	BotHandle            string `json:"bot_handle,omitempty"`
	UseBindingBotToken   bool   `json:"use_binding_bot_token,omitempty"`
}

// ExternalDeliveryRoute describes one verified, owner-authorized destination
// for an external results_to delivery.
type ExternalDeliveryRoute struct {
	RouteKind            string // "channel_binding", "im_channel", "oauth_connection"
	Provider             string // "slack", "linear", "im_channel"
	WorkspaceID          string // Slack team/workspace ID or Linear organization ID
	ExternalChannelID    string // Slack channel ID, IM channel binding ID, or Linear issue identifier
	MentionActorID       string // Routine mention_actor_id used for Stage-1/Stage-2 target resolution
	BindingID            string // external_channel_bindings.id or im_channel_bindings.id
	BindingAgentActorID  string // external_channel_bindings.agent_actor_id
	BindingRevision      int64  // external_channel_bindings.revision
	BindingUpdatedAt     string // RFC3339Nano UTC timestamp of external_channel_bindings.updated_at
	CredentialDigest     string // SHA-256 hex digest of sealed credentials_ciphertext / sealed_credentials
	ConnectionID         string // external_connections.id
	ConnectionRevision   int64  // external_connections.revision
	UpstreamConnectionID string // external_connections.upstream_connection_id
	GrantID              string // external_connection_agent_grants.id
	GrantRevision        int64  // external_connection_agent_grants.revision
	GrantAgentActorID    string // external_connection_agent_grants.agent_actor_id
	OutboundRoomID       string // im_channel_bindings.outbound_room_id
	BotActorID           string // external bot/user ID for anti-loop receipt and identity pinning
	BotHandle            string // external bot handle pinned on external_channel_bindings
	UseBindingBotToken   bool
	IdempotencyKey       string // Run-level idempotency key ("rdel:<routine_run_id>")
}

func (r ExternalDeliveryRoute) toSnapshot() ExternalDeliveryBindingSnapshot {
	return ExternalDeliveryBindingSnapshot{
		Version:              1,
		RouteKind:            r.RouteKind,
		Provider:             r.Provider,
		WorkspaceID:          r.WorkspaceID,
		ExternalChannelID:    r.ExternalChannelID,
		MentionActorID:       r.MentionActorID,
		BindingID:            r.BindingID,
		BindingAgentActorID:  r.BindingAgentActorID,
		BindingRevision:      r.BindingRevision,
		BindingUpdatedAt:     r.BindingUpdatedAt,
		CredentialDigest:     r.CredentialDigest,
		ConnectionID:         r.ConnectionID,
		ConnectionRevision:   r.ConnectionRevision,
		UpstreamConnectionID: r.UpstreamConnectionID,
		GrantID:              r.GrantID,
		GrantRevision:        r.GrantRevision,
		GrantAgentActorID:    r.GrantAgentActorID,
		OutboundRoomID:       r.OutboundRoomID,
		BotActorID:           r.BotActorID,
		BotHandle:            r.BotHandle,
		UseBindingBotToken:   r.UseBindingBotToken,
	}
}

func (r ExternalDeliveryRoute) matchesPinnedSnapshot(snap ExternalDeliveryBindingSnapshot) bool {
	return r.RouteKind == snap.RouteKind &&
		strings.EqualFold(r.Provider, snap.Provider) &&
		strings.TrimSpace(r.WorkspaceID) == strings.TrimSpace(snap.WorkspaceID) &&
		strings.TrimSpace(r.ExternalChannelID) == strings.TrimSpace(snap.ExternalChannelID) &&
		r.BindingID == snap.BindingID &&
		r.BindingAgentActorID == snap.BindingAgentActorID &&
		r.BindingRevision == snap.BindingRevision &&
		r.BindingUpdatedAt == snap.BindingUpdatedAt &&
		r.CredentialDigest == snap.CredentialDigest &&
		r.ConnectionID == snap.ConnectionID &&
		r.ConnectionRevision == snap.ConnectionRevision &&
		r.UpstreamConnectionID == snap.UpstreamConnectionID &&
		r.GrantID == snap.GrantID &&
		r.GrantRevision == snap.GrantRevision &&
		r.GrantAgentActorID == snap.GrantAgentActorID &&
		strings.TrimSpace(r.OutboundRoomID) == strings.TrimSpace(snap.OutboundRoomID) &&
		strings.TrimSpace(r.BotActorID) == strings.TrimSpace(snap.BotActorID) &&
		strings.TrimSpace(r.BotHandle) == strings.TrimSpace(snap.BotHandle) &&
		r.UseBindingBotToken == snap.UseBindingBotToken
}

func formatBindingUpdatedAt(ts time.Time, valid bool) string {
	if !valid || ts.IsZero() {
		return ""
	}
	return ts.UTC().Format(time.RFC3339Nano)
}

func marshalBindingSnapshot(snap ExternalDeliveryBindingSnapshot) ([]byte, error) {
	if snap.Version == 0 {
		snap.Version = 1
	}
	return json.Marshal(snap)
}

func parseBindingSnapshot(raw []byte) (ExternalDeliveryBindingSnapshot, error) {
	if len(bytes.TrimSpace(raw)) == 0 {
		return ExternalDeliveryBindingSnapshot{}, ErrExternalDeliveryForbidden
	}
	var snap ExternalDeliveryBindingSnapshot
	if err := json.Unmarshal(raw, &snap); err != nil {
		return ExternalDeliveryBindingSnapshot{}, ErrExternalDeliveryForbidden
	}
	if snap.Version != 1 || strings.TrimSpace(snap.RouteKind) == "" || strings.TrimSpace(snap.Provider) == "" || strings.TrimSpace(snap.ExternalChannelID) == "" {
		return ExternalDeliveryBindingSnapshot{}, ErrExternalDeliveryForbidden
	}
	return snap, nil
}

// ExternalDeliveryReceipt is returned by ExternalDeliveryDispatcher after a
// successful outbound send so LingerX records the anti-loop receipt.
type ExternalDeliveryReceipt struct {
	ExternalMessageID string
	BotActorID        string
}

// ExternalDeliveryDispatcher performs the actual outbound send to Slack or
// Linear using an already-verified ExternalDeliveryRoute.
type ExternalDeliveryDispatcher interface {
	DeliverToExternalChannel(ctx context.Context, tenantID, ownerAccountID string, route ExternalDeliveryRoute, text string) (ExternalDeliveryReceipt, error)
	DeliverToLinearIssue(ctx context.Context, tenantID, ownerAccountID string, route ExternalDeliveryRoute, issueIdentifier, body string) (ExternalDeliveryReceipt, error)
}

// ExternalDeliveryReconciler may optionally be implemented by a dispatcher to
// reconcile an uncertain "dispatching" delivery against the remote provider
// using its Run-level IdempotencyKey before deciding whether to complete or
// fail closed without resending duplicates.
type ExternalDeliveryReconciler interface {
	ReconcileExternalDelivery(
		ctx context.Context,
		tenantID, ownerAccountID string,
		route ExternalDeliveryRoute,
		idempotencyKey string,
	) (receipt ExternalDeliveryReceipt, found bool, confirmedNotSent bool, err error)
}

type outboundErrorMetaProvider interface {
	OutboundErrorMeta() (code string, httpStatus int, permanent bool, rateLimit bool)
}

type classifiedDeliveryError struct {
	code      string
	permanent bool
}

func (e *classifiedDeliveryError) Error() string {
	return "external delivery failed: " + e.code
}

// SetExternalDeliveryDispatcher configures the outbound dispatcher and network
// activity ledger used by cross-channel results_to deliveries.
func (s *Service) SetExternalDeliveryDispatcher(dispatcher ExternalDeliveryDispatcher, ledger *networkactivity.Ledger) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.externalDeliverer = dispatcher
	s.activityLedger = ledger
	s.mu.Unlock()
}

func (s *Service) getExternalDeliveryDeps() (ExternalDeliveryDispatcher, *networkactivity.Ledger) {
	if s == nil {
		return nil, nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.externalDeliverer, s.activityLedger
}

// NormalizeResultsToSpec validates and canonicalizes a (results_to_mode,
// results_to_target) pair. Local modes (room|thread|none) forbid a target;
// external_channel normalizes to "channel:<id>" or "channel:<scope>:<id>" and
// linear_issue normalizes to "linear:<TEAM-123>" or "linear:<scope>:<TEAM-123>".
func NormalizeResultsToSpec(mode string, rawTarget *string) (string, *string, error) {
	normMode, err := normalizeResultsToMode(&mode)
	if err != nil {
		return "", nil, err
	}
	var targetVal string
	if rawTarget != nil {
		targetVal = strings.TrimSpace(*rawTarget)
	}
	if !IsExternalResultsToMode(normMode) {
		if targetVal != "" {
			return "", nil, fmt.Errorf("%w: results_to_target is only allowed with external_channel or linear_issue", ErrExternalDeliveryInvalid)
		}
		return normMode, nil, nil
	}
	if targetVal == "" || !utf8.ValidString(targetVal) || utf8.RuneCountInString(targetVal) > maxExternalTargetRunes {
		return "", nil, fmt.Errorf("%w: results_to_target is required for %s", ErrExternalDeliveryInvalid, normMode)
	}
	for _, r := range targetVal {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return "", nil, fmt.Errorf("%w: results_to_target must not contain whitespace or control characters", ErrExternalDeliveryInvalid)
		}
	}

	switch normMode {
	case ResultsToExternalChannel:
		id := targetVal
		if len(id) >= 8 && strings.EqualFold(id[:8], "channel:") {
			id = id[8:]
		}
		id = strings.TrimPrefix(strings.TrimSpace(id), "#")
		if id == "" || strings.ContainsAny(id, "/\\") {
			return "", nil, fmt.Errorf("%w: invalid external channel target", ErrExternalDeliveryInvalid)
		}
		if scope, chanPart, hasColon := strings.Cut(id, ":"); hasColon {
			chanPart = strings.TrimPrefix(chanPart, "#")
			if strings.Contains(chanPart, ":") ||
				!isSafeExternalTargetToken(scope) ||
				!isSafeExternalTargetToken(chanPart) {
				return "", nil, fmt.Errorf("%w: invalid scoped external channel target", ErrExternalDeliveryInvalid)
			}
			id = scope + ":" + chanPart
		} else if !isSafeExternalTargetToken(id) {
			return "", nil, fmt.Errorf("%w: invalid external channel target", ErrExternalDeliveryInvalid)
		}
		canonical := "channel:" + id
		if utf8.RuneCountInString(canonical) > maxExternalTargetRunes {
			return "", nil, ErrExternalDeliveryInvalid
		}
		return normMode, &canonical, nil
	case ResultsToLinearIssue:
		rawIssue := targetVal
		if len(rawIssue) >= 7 && strings.EqualFold(rawIssue[:7], "linear:") {
			rawIssue = rawIssue[7:]
		}
		scope, normalizedIssue, ok := normalizeLinearTarget(rawIssue)
		if !ok {
			return "", nil, fmt.Errorf("%w: invalid Linear issue identifier (expected e.g. ENG-123)", ErrExternalDeliveryInvalid)
		}
		canonical := "linear:" + normalizedIssue
		if scope != "" {
			canonical = "linear:" + scope + ":" + normalizedIssue
		}
		if utf8.RuneCountInString(canonical) > maxExternalTargetRunes {
			return "", nil, ErrExternalDeliveryInvalid
		}
		return normMode, &canonical, nil
	default:
		return "", nil, ErrOrchestrationModeInvalid
	}
}

func isSafeExternalTargetToken(token string) bool {
	if !externalTargetTokenPattern.MatchString(token) {
		return false
	}
	if externalSecretLikePattern.MatchString(token) {
		return false
	}
	return redactRunTextSecrets(token) == token
}

// SanitizeExternalDeliveryTarget redacts secret-shaped or malformed target
// strings before exposing them in summaries, details, API responses, or UI.
func SanitizeExternalDeliveryTarget(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if strings.HasPrefix(strings.ToLower(trimmed), "channel:") {
		if _, canonical, err := NormalizeResultsToSpec(ResultsToExternalChannel, &trimmed); err == nil && canonical != nil {
			return *canonical
		}
		return "channel:[redacted]"
	}
	if strings.HasPrefix(strings.ToLower(trimmed), "linear:") {
		if _, canonical, err := NormalizeResultsToSpec(ResultsToLinearIssue, &trimmed); err == nil && canonical != nil {
			return *canonical
		}
		return "linear:[redacted]"
	}
	return redactRunTextSecrets(trimmed)
}

// ParseResultsToShorthand parses a CLI/agent `--results-to` string such as
// "room", "thread", "none", "channel:<id>", or "linear:<issue>" into
// (results_to_mode, results_to_target).
func ParseResultsToShorthand(raw string) (string, *string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ResultsToRoom, nil, nil
	}
	lower := strings.ToLower(trimmed)
	switch lower {
	case ResultsToRoom, ResultsToThread, ResultsToNone:
		return lower, nil, nil
	}
	if strings.HasPrefix(lower, "channel:") {
		t := trimmed
		return NormalizeResultsToSpec(ResultsToExternalChannel, &t)
	}
	if strings.HasPrefix(lower, "linear:") {
		t := trimmed
		return NormalizeResultsToSpec(ResultsToLinearIssue, &t)
	}
	return "", nil, fmt.Errorf("%w: unsupported results_to value", ErrOrchestrationModeInvalid)
}

func hasHTTPURLScheme(lower string) bool {
	if strings.HasPrefix(lower, "https://") {
		return true
	}
	return strings.HasPrefix(lower, "http://")
}

func normalizeLinearTarget(raw string) (scope string, issue string, ok bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", "", false
	}
	lower := strings.ToLower(trimmed)
	if hasHTTPURLScheme(lower) {
		ident, valid := normalizeLinearIssueIdentifier(trimmed)
		return "", ident, valid
	}
	if scopePart, issuePart, hasColon := strings.Cut(trimmed, ":"); hasColon {
		if strings.Contains(issuePart, ":") || !isSafeExternalTargetToken(scopePart) {
			return "", "", false
		}
		ident, valid := normalizeLinearIssueIdentifier(issuePart)
		if !valid {
			return "", "", false
		}
		return scopePart, ident, true
	}
	ident, valid := normalizeLinearIssueIdentifier(trimmed)
	return "", ident, valid
}

func normalizeLinearIssueIdentifier(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	lower := strings.ToLower(trimmed)
	if hasHTTPURLScheme(lower) {
		parsed, err := url.Parse(trimmed)
		if err != nil {
			return "", false
		}
		host := strings.ToLower(parsed.Hostname())
		if host != "linear.app" && host != "www.linear.app" {
			return "", false
		}
		parts := strings.Split(strings.Trim(parsed.Path, "/"), "/")
		if len(parts) >= 3 && strings.EqualFold(parts[1], "issue") {
			trimmed = parts[2]
		} else {
			return "", false
		}
	}
	if !linearIssueIdentifierPattern.MatchString(trimmed) {
		return "", false
	}
	return strings.ToUpper(trimmed), true
}

// authorizeExternalResultsToTx runs Stage-1 authorization at Routine Create /
// Update time: resolves the strict Human owner/Sponsor, verifies they own an
// unambiguous active binding or granted OAuth connection matching the requested
// external target and executing Agent, and returns the owner actor ID plus the
// serialized binding snapshot to persist on the Routine.
func authorizeExternalResultsToTx(
	ctx context.Context,
	queries *store.Queries,
	authority Authority,
	mentionActorID string,
	mode string,
	target *string,
	existingOwnerActorID string,
) (string, []byte, error) {
	if !IsExternalResultsToMode(mode) {
		return "", nil, nil
	}
	if target == nil || strings.TrimSpace(*target) == "" {
		return "", nil, ErrExternalDeliveryInvalid
	}
	if authority.ExternalNonOwner {
		return "", nil, ErrExternalDeliveryForbidden
	}
	if authority.Principal != nil && authority.RoomID != "" {
		linked, linkErr := hasActiveNonOwnerExternalLinkTx(ctx, queries, authority.TenantID, authority.ActorID, "", authority.RoomID)
		if linkErr != nil {
			return "", nil, linkErr
		}
		if linked {
			return "", nil, ErrExternalDeliveryForbidden
		}
	}
	ownerActorID, err := resolveEventListenerOwnerTx(ctx, queries, authority)
	if err != nil {
		return "", nil, ErrExternalDeliveryForbidden
	}
	if existingOwner := strings.TrimSpace(existingOwnerActorID); existingOwner != "" && existingOwner != ownerActorID {
		return "", nil, ErrExternalDeliveryForbidden
	}
	route, err := ResolveExternalDeliveryRouteTx(ctx, queries, authority.TenantID, ownerActorID, strings.TrimSpace(mentionActorID), mode, *target)
	if err != nil {
		return "", nil, err
	}
	snapshotBytes, err := marshalBindingSnapshot(route.toSnapshot())
	if err != nil {
		return "", nil, err
	}
	return ownerActorID, snapshotBytes, nil
}

// ResolveExternalDeliveryRouteTx performs strict Stage-1 target resolution:
//   - Slack bot bindings require an explicit, unmuted external_conversation_links
//     entry for the exact channel (never falling back to bindings[0]).
//   - Slack/Linear OAuth connections require an active external_connection_agent_grants
//     row for agentActorID and fail closed when multiple workspaces match unless
//     the caller scopes the target with "<connection_or_workspace_id>:<target>".
//   - IM channel targets require an exact enabled im_channel_bindings match.
func ResolveExternalDeliveryRouteTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID, agentActorID, mode, target string,
) (ExternalDeliveryRoute, error) {
	tenantID = strings.TrimSpace(tenantID)
	ownerActorID = strings.TrimSpace(ownerActorID)
	agentActorID = strings.TrimSpace(agentActorID)
	if tenantID == "" || ownerActorID == "" {
		return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
	}
	switch mode {
	case ResultsToExternalChannel:
		rawID := strings.TrimPrefix(strings.TrimSpace(target), "channel:")
		if rawID == "" {
			return ExternalDeliveryRoute{}, ErrExternalDeliveryInvalid
		}

		// Form 1: Explicit scoped "<binding_or_conn_or_workspace_id>:<channel_id>".
		if scopePrefix, chanPart, hasColon := strings.Cut(rawID, ":"); hasColon && scopePrefix != "" && chanPart != "" {
			if binding, bErr := queries.GetOwnerExternalChannelBindingByID(ctx, store.GetOwnerExternalChannelBindingByIDParams{
				ID:           scopePrefix,
				TenantID:     tenantID,
				OwnerActorID: ownerActorID,
			}); bErr == nil {
				if !strings.EqualFold(binding.Provider, "slack") || !hasBotTokenInMeta(binding.CredentialMetadataJson) {
					return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
				}
				linked, lErr := queries.HasActiveExternalConversationLinkForBindingChannel(ctx, store.HasActiveExternalConversationLinkForBindingChannelParams{
					TenantID:    tenantID,
					BindingID:   binding.ID,
					ChannelID:   chanPart,
					WorkspaceID: binding.WorkspaceID,
				})
				if lErr != nil {
					return ExternalDeliveryRoute{}, lErr
				}
				if !linked {
					return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
				}
				return ExternalDeliveryRoute{
					RouteKind:           externalRouteKindChannelBinding,
					Provider:            "slack",
					WorkspaceID:         strings.TrimSpace(binding.WorkspaceID),
					ExternalChannelID:   chanPart,
					MentionActorID:      agentActorID,
					BindingID:           binding.ID,
					BindingAgentActorID: binding.AgentActorID,
					BindingRevision:     binding.BindingRevision,
					BindingUpdatedAt:    formatBindingUpdatedAt(binding.BindingUpdatedAt.Time, binding.BindingUpdatedAt.Valid),
					CredentialDigest:    binding.CredentialDigest,
					BotActorID:          strings.TrimSpace(binding.ExternalBotID),
					BotHandle:           strings.TrimSpace(binding.ExternalBotHandle),
					UseBindingBotToken:  true,
				}, nil
			} else if !errors.Is(bErr, pgx.ErrNoRows) {
				return ExternalDeliveryRoute{}, bErr
			}

			if agentActorID == "" {
				return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
			}
			slackConns, err := queries.ListOwnerActiveGrantedExternalConnectionsByProvider(ctx, store.ListOwnerActiveGrantedExternalConnectionsByProviderParams{
				TenantID:     tenantID,
				OwnerActorID: ownerActorID,
				AgentActorID: agentActorID,
				Provider:     "slack",
			})
			if err != nil {
				return ExternalDeliveryRoute{}, err
			}
			matches := filterGrantedConnectionsByScope(slackConns, scopePrefix)
			if len(matches) != 1 {
				return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
			}
			return oauthRouteFromGrantRow("slack", chanPart, agentActorID, matches[0]), nil
		}

		// Form 2: Direct IM channel binding ID owned by ownerActorID.
		if imRow, imErr := queries.GetOwnerActiveIMChannelBindingByID(ctx, store.GetOwnerActiveIMChannelBindingByIDParams{
			ID:           rawID,
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		}); imErr == nil {
			if strings.TrimSpace(imRow.OutboundRoomID) == "" {
				return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
			}
			return ExternalDeliveryRoute{
				RouteKind:         externalRouteKindIMChannel,
				Provider:          "im_channel",
				ExternalChannelID: imRow.ID,
				MentionActorID:    agentActorID,
				BindingID:         imRow.ID,
				CredentialDigest:  imRow.CredentialDigest,
				OutboundRoomID:    strings.TrimSpace(imRow.OutboundRoomID),
			}, nil
		} else if !errors.Is(imErr, pgx.ErrNoRows) {
			return ExternalDeliveryRoute{}, imErr
		}

		// Form 3: Unqualified channel ID matched strictly through active,
		// unmuted external_conversation_links. Fails closed if ambiguous.
		links, err := queries.ListOwnerExternalChannelLinksForChannel(ctx, store.ListOwnerExternalChannelLinksForChannelParams{
			TenantID:     tenantID,
			ChannelID:    rawID,
			OwnerActorID: ownerActorID,
		})
		if err != nil {
			return ExternalDeliveryRoute{}, err
		}
		slackLinks := make([]store.ListOwnerExternalChannelLinksForChannelRow, 0, len(links))
		for _, link := range links {
			if strings.EqualFold(link.Provider, "slack") && hasBotTokenInMeta(link.CredentialMetadataJson) {
				slackLinks = append(slackLinks, link)
			}
		}
		if len(slackLinks) > 1 {
			return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
		}
		if len(slackLinks) == 1 {
			link := slackLinks[0]
			if agentActorID != "" {
				slackConns, connErr := queries.ListOwnerActiveGrantedExternalConnectionsByProvider(ctx, store.ListOwnerActiveGrantedExternalConnectionsByProviderParams{
					TenantID:     tenantID,
					OwnerActorID: ownerActorID,
					AgentActorID: agentActorID,
					Provider:     "slack",
				})
				if connErr != nil {
					return ExternalDeliveryRoute{}, connErr
				}
				for _, conn := range slackConns {
					if !strings.EqualFold(strings.TrimSpace(conn.WorkspaceID), strings.TrimSpace(link.WorkspaceID)) {
						return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
					}
				}
			}
			return ExternalDeliveryRoute{
				RouteKind:           externalRouteKindChannelBinding,
				Provider:            "slack",
				WorkspaceID:         strings.TrimSpace(link.WorkspaceID),
				ExternalChannelID:   rawID,
				MentionActorID:      agentActorID,
				BindingID:           link.BindingID,
				BindingAgentActorID: link.AgentActorID,
				BindingRevision:     link.BindingRevision,
				BindingUpdatedAt:    formatBindingUpdatedAt(link.BindingUpdatedAt.Time, link.BindingUpdatedAt.Valid),
				CredentialDigest:    link.CredentialDigest,
				BotActorID:          strings.TrimSpace(link.ExternalBotID),
				BotHandle:           strings.TrimSpace(link.ExternalBotHandle),
				UseBindingBotToken:  true,
			}, nil
		}

		// Form 4: Unambiguous single active granted Slack OAuth connection.
		// Never falls back to unlinked external_channel_bindings[0] or picks
		// between multiple workspaces.
		if agentActorID == "" {
			return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
		}
		slackConns, err := queries.ListOwnerActiveGrantedExternalConnectionsByProvider(ctx, store.ListOwnerActiveGrantedExternalConnectionsByProviderParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			AgentActorID: agentActorID,
			Provider:     "slack",
		})
		if err != nil {
			return ExternalDeliveryRoute{}, err
		}
		if len(slackConns) == 1 {
			return oauthRouteFromGrantRow("slack", rawID, agentActorID, slackConns[0]), nil
		}
		return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden

	case ResultsToLinearIssue:
		rawIssue := strings.TrimPrefix(strings.TrimSpace(target), "linear:")
		scopePrefix, issueIdent, ok := normalizeLinearTarget(rawIssue)
		if !ok {
			return ExternalDeliveryRoute{}, ErrExternalDeliveryInvalid
		}

		var linearConns []store.ListOwnerActiveGrantedExternalConnectionsByProviderRow
		if agentActorID != "" {
			var err error
			linearConns, err = queries.ListOwnerActiveGrantedExternalConnectionsByProvider(ctx, store.ListOwnerActiveGrantedExternalConnectionsByProviderParams{
				TenantID:     tenantID,
				OwnerActorID: ownerActorID,
				AgentActorID: agentActorID,
				Provider:     "linear",
			})
			if err != nil {
				return ExternalDeliveryRoute{}, err
			}
		}
		allBindings, err := queries.ListOwnerActiveExternalChannelBindings(ctx, store.ListOwnerActiveExternalChannelBindingsParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		})
		if err != nil {
			return ExternalDeliveryRoute{}, err
		}
		linearBindings := make([]store.ListOwnerActiveExternalChannelBindingsRow, 0, len(allBindings))
		for _, b := range allBindings {
			if strings.EqualFold(b.Provider, "linear") && hasBotTokenInMeta(b.CredentialMetadataJson) {
				linearBindings = append(linearBindings, b)
			}
		}

		if scopePrefix != "" {
			connMatches := filterGrantedConnectionsByScope(linearConns, scopePrefix)
			var bindingMatches []store.ListOwnerActiveExternalChannelBindingsRow
			for _, b := range linearBindings {
				if b.ID == scopePrefix || (strings.TrimSpace(b.WorkspaceID) != "" && strings.EqualFold(strings.TrimSpace(b.WorkspaceID), scopePrefix)) {
					bindingMatches = append(bindingMatches, b)
				}
			}
			if len(connMatches)+len(bindingMatches) != 1 {
				return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
			}
			if len(connMatches) == 1 {
				return oauthRouteFromGrantRow("linear", issueIdent, agentActorID, connMatches[0]), nil
			}
			b := bindingMatches[0]
			return ExternalDeliveryRoute{
				RouteKind:           externalRouteKindChannelBinding,
				Provider:            "linear",
				WorkspaceID:         strings.TrimSpace(b.WorkspaceID),
				ExternalChannelID:   issueIdent,
				MentionActorID:      agentActorID,
				BindingID:           b.ID,
				BindingAgentActorID: b.AgentActorID,
				BindingRevision:     b.BindingRevision,
				BindingUpdatedAt:    formatBindingUpdatedAt(b.BindingUpdatedAt.Time, b.BindingUpdatedAt.Valid),
				CredentialDigest:    b.CredentialDigest,
				BotActorID:          strings.TrimSpace(b.ExternalBotID),
				BotHandle:           strings.TrimSpace(b.ExternalBotHandle),
				UseBindingBotToken:  true,
			}, nil
		}

		// Unqualified linear:<TEAM-123>: fail closed unless exactly one active
		// granted Linear OAuth connection or Linear binding exists.
		if len(linearConns)+len(linearBindings) != 1 {
			return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
		}
		if len(linearConns) == 1 {
			return oauthRouteFromGrantRow("linear", issueIdent, agentActorID, linearConns[0]), nil
		}
		b := linearBindings[0]
		return ExternalDeliveryRoute{
			RouteKind:           externalRouteKindChannelBinding,
			Provider:            "linear",
			WorkspaceID:         strings.TrimSpace(b.WorkspaceID),
			ExternalChannelID:   issueIdent,
			MentionActorID:      agentActorID,
			BindingID:           b.ID,
			BindingAgentActorID: b.AgentActorID,
			BindingRevision:     b.BindingRevision,
			BindingUpdatedAt:    formatBindingUpdatedAt(b.BindingUpdatedAt.Time, b.BindingUpdatedAt.Valid),
			CredentialDigest:    b.CredentialDigest,
			BotActorID:          strings.TrimSpace(b.ExternalBotID),
			BotHandle:           strings.TrimSpace(b.ExternalBotHandle),
			UseBindingBotToken:  true,
		}, nil

	default:
		return ExternalDeliveryRoute{}, ErrOrchestrationModeInvalid
	}
}

func filterGrantedConnectionsByScope(
	conns []store.ListOwnerActiveGrantedExternalConnectionsByProviderRow,
	scope string,
) []store.ListOwnerActiveGrantedExternalConnectionsByProviderRow {
	scope = strings.TrimSpace(scope)
	if scope == "" {
		return nil
	}
	matches := make([]store.ListOwnerActiveGrantedExternalConnectionsByProviderRow, 0, len(conns))
	for _, conn := range conns {
		if conn.ID == scope || (strings.TrimSpace(conn.WorkspaceID) != "" && strings.EqualFold(strings.TrimSpace(conn.WorkspaceID), scope)) {
			matches = append(matches, conn)
		}
	}
	return matches
}

func oauthRouteFromGrantRow(
	provider, channelOrIssue, mentionActorID string,
	row store.ListOwnerActiveGrantedExternalConnectionsByProviderRow,
) ExternalDeliveryRoute {
	return ExternalDeliveryRoute{
		RouteKind:            externalRouteKindOAuthConnection,
		Provider:             provider,
		WorkspaceID:          strings.TrimSpace(row.WorkspaceID),
		ExternalChannelID:    channelOrIssue,
		MentionActorID:       mentionActorID,
		ConnectionID:         row.ID,
		ConnectionRevision:   row.ConnectionRevision,
		UpstreamConnectionID: row.UpstreamConnectionID,
		GrantID:              row.GrantID,
		GrantRevision:        row.GrantRevision,
		GrantAgentActorID:    row.GrantAgentActorID,
		BotActorID:           strings.TrimSpace(row.RemoteUserID),
	}
}

// VerifyBoundExternalDeliveryRouteTx runs strict Stage-2 re-verification against
// the exact pinned ExternalDeliveryBindingSnapshot stored on the Routine Run AND
// re-validates target uniqueness via ResolveExternalDeliveryRouteTx. If the
// pinned binding, bot identity, credentials/revision, channel link, workspace,
// OAuth connection, agent grant, or target uniqueness drifted, it fails closed
// with ErrExternalDeliveryForbidden and NEVER switches workspaces or bots.
func VerifyBoundExternalDeliveryRouteTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID, mode, target string,
	snap ExternalDeliveryBindingSnapshot,
) (ExternalDeliveryRoute, error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(ownerActorID) == "" {
		return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
	}
	if !IsExternalResultsToMode(mode) {
		return ExternalDeliveryRoute{}, ErrOrchestrationModeInvalid
	}
	normMode, normTarget, normErr := NormalizeResultsToSpec(mode, &target)
	if normErr != nil || normTarget == nil {
		return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
	}

	var verified ExternalDeliveryRoute
	switch snap.RouteKind {
	case externalRouteKindChannelBinding:
		if strings.TrimSpace(snap.BindingID) == "" ||
			!snap.UseBindingBotToken ||
			snap.BindingRevision < 1 ||
			strings.TrimSpace(snap.BindingUpdatedAt) == "" ||
			strings.TrimSpace(snap.CredentialDigest) == "" {
			return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
		}
		binding, err := queries.GetOwnerExternalChannelBindingByID(ctx, store.GetOwnerExternalChannelBindingByIDParams{
			ID:           snap.BindingID,
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
		}
		if err != nil {
			return ExternalDeliveryRoute{}, err
		}
		bindingUpdatedAt := formatBindingUpdatedAt(binding.BindingUpdatedAt.Time, binding.BindingUpdatedAt.Valid)
		if !strings.EqualFold(binding.Provider, snap.Provider) ||
			strings.TrimSpace(binding.WorkspaceID) != strings.TrimSpace(snap.WorkspaceID) ||
			binding.AgentActorID != snap.BindingAgentActorID ||
			strings.TrimSpace(binding.ExternalBotID) != strings.TrimSpace(snap.BotActorID) ||
			strings.TrimSpace(binding.ExternalBotHandle) != strings.TrimSpace(snap.BotHandle) ||
			binding.BindingRevision != snap.BindingRevision ||
			bindingUpdatedAt != snap.BindingUpdatedAt ||
			binding.CredentialDigest != snap.CredentialDigest ||
			!hasBotTokenInMeta(binding.CredentialMetadataJson) {
			return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
		}
		if strings.EqualFold(snap.Provider, "slack") {
			linked, lErr := queries.HasActiveExternalConversationLinkForBindingChannel(ctx, store.HasActiveExternalConversationLinkForBindingChannelParams{
				TenantID:    tenantID,
				BindingID:   binding.ID,
				ChannelID:   snap.ExternalChannelID,
				WorkspaceID: binding.WorkspaceID,
			})
			if lErr != nil {
				return ExternalDeliveryRoute{}, lErr
			}
			if !linked {
				return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
			}
		}
		verified = ExternalDeliveryRoute{
			RouteKind:           externalRouteKindChannelBinding,
			Provider:            strings.ToLower(strings.TrimSpace(binding.Provider)),
			WorkspaceID:         strings.TrimSpace(binding.WorkspaceID),
			ExternalChannelID:   snap.ExternalChannelID,
			MentionActorID:      snap.MentionActorID,
			BindingID:           binding.ID,
			BindingAgentActorID: binding.AgentActorID,
			BindingRevision:     binding.BindingRevision,
			BindingUpdatedAt:    bindingUpdatedAt,
			CredentialDigest:    binding.CredentialDigest,
			BotActorID:          strings.TrimSpace(binding.ExternalBotID),
			BotHandle:           strings.TrimSpace(binding.ExternalBotHandle),
			UseBindingBotToken:  true,
		}

	case externalRouteKindIMChannel:
		if mode != ResultsToExternalChannel ||
			strings.TrimSpace(snap.BindingID) == "" ||
			strings.TrimSpace(snap.OutboundRoomID) == "" ||
			strings.TrimSpace(snap.CredentialDigest) == "" {
			return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
		}
		imRow, err := queries.GetOwnerActiveIMChannelBindingByID(ctx, store.GetOwnerActiveIMChannelBindingByIDParams{
			ID:           snap.BindingID,
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
		}
		if err != nil {
			return ExternalDeliveryRoute{}, err
		}
		if strings.TrimSpace(imRow.OutboundRoomID) == "" ||
			strings.TrimSpace(imRow.OutboundRoomID) != strings.TrimSpace(snap.OutboundRoomID) ||
			imRow.CredentialDigest != snap.CredentialDigest {
			return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
		}
		verified = ExternalDeliveryRoute{
			RouteKind:         externalRouteKindIMChannel,
			Provider:          "im_channel",
			ExternalChannelID: imRow.ID,
			MentionActorID:    snap.MentionActorID,
			BindingID:         imRow.ID,
			CredentialDigest:  imRow.CredentialDigest,
			OutboundRoomID:    strings.TrimSpace(imRow.OutboundRoomID),
		}

	case externalRouteKindOAuthConnection:
		if strings.TrimSpace(snap.ConnectionID) == "" ||
			snap.ConnectionRevision < 1 ||
			strings.TrimSpace(snap.GrantID) == "" ||
			snap.GrantRevision < 1 ||
			strings.TrimSpace(snap.GrantAgentActorID) == "" ||
			strings.TrimSpace(snap.UpstreamConnectionID) == "" {
			return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
		}
		row, err := queries.GetOwnerActiveGrantedExternalConnectionByID(ctx, store.GetOwnerActiveGrantedExternalConnectionByIDParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			ConnectionID: snap.ConnectionID,
			GrantID:      snap.GrantID,
			AgentActorID: snap.GrantAgentActorID,
			Provider:     snap.Provider,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
		}
		if err != nil {
			return ExternalDeliveryRoute{}, err
		}
		if row.ConnectionRevision != snap.ConnectionRevision ||
			row.GrantRevision != snap.GrantRevision ||
			row.UpstreamConnectionID != snap.UpstreamConnectionID ||
			strings.TrimSpace(row.WorkspaceID) != strings.TrimSpace(snap.WorkspaceID) ||
			strings.TrimSpace(row.RemoteUserID) != strings.TrimSpace(snap.BotActorID) {
			return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
		}
		verified = ExternalDeliveryRoute{
			RouteKind:            externalRouteKindOAuthConnection,
			Provider:             strings.ToLower(strings.TrimSpace(snap.Provider)),
			WorkspaceID:          strings.TrimSpace(row.WorkspaceID),
			ExternalChannelID:    snap.ExternalChannelID,
			MentionActorID:       snap.MentionActorID,
			ConnectionID:         row.ID,
			ConnectionRevision:   row.ConnectionRevision,
			UpstreamConnectionID: row.UpstreamConnectionID,
			GrantID:              row.GrantID,
			GrantRevision:        row.GrantRevision,
			GrantAgentActorID:    row.GrantAgentActorID,
			BotActorID:           strings.TrimSpace(row.RemoteUserID),
		}

	default:
		return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
	}

	resolveAgentID := strings.TrimSpace(snap.MentionActorID)
	if resolveAgentID == "" {
		resolveAgentID = strings.TrimSpace(snap.GrantAgentActorID)
	}
	if resolveAgentID == "" {
		resolveAgentID = strings.TrimSpace(snap.BindingAgentActorID)
	}
	resolved, resolveErr := ResolveExternalDeliveryRouteTx(ctx, queries, tenantID, ownerActorID, resolveAgentID, normMode, *normTarget)
	if resolveErr != nil {
		if errors.Is(resolveErr, ErrExternalDeliveryForbidden) || errors.Is(resolveErr, ErrExternalDeliveryInvalid) || errors.Is(resolveErr, ErrOrchestrationModeInvalid) {
			return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
		}
		return ExternalDeliveryRoute{}, resolveErr
	}
	if !resolved.matchesPinnedSnapshot(snap) {
		return ExternalDeliveryRoute{}, ErrExternalDeliveryForbidden
	}
	return verified, nil
}

func hasBotTokenInMeta(raw []byte) bool {
	if len(raw) == 0 {
		return false
	}
	var meta struct {
		HasBotToken bool `json:"has_bot_token"`
	}
	if err := json.Unmarshal(raw, &meta); err != nil {
		return false
	}
	return meta.HasBotToken
}

// ExternalDeliveryArgs is the River job payload that delivers one succeeded
// Routine Run's final summary to its configured external destination.
type ExternalDeliveryArgs struct {
	TenantID     string `json:"tenant_id"`
	RoutineID    string `json:"routine_id"`
	RoutineRunID string `json:"routine_run_id"`
}

// Kind returns the River job kind for external Routine Run result deliveries.
func (ExternalDeliveryArgs) Kind() string { return externalDeliveryJobKind }

// InsertOpts configures River queue routing, retries, and deduplication for external delivery jobs.
func (ExternalDeliveryArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       jobs.QueueExternal,
		MaxAttempts: externalDeliveryMaxAttempts,
		UniqueOpts:  jobs.UniqueUnfinishedOrRetrying,
	}
}

// EnqueueExternalDeliveryTx records a pending routine_external_deliveries row
// strictly from the Run-level delivery snapshot persisted on routine_runs when
// the Run fired (NEVER from room_reminders's mutable current config), and
// schedules the River delivery job inside the caller's transaction.
func (s *Service) EnqueueExternalDeliveryTx(ctx context.Context, tx pgx.Tx, tenantID, routineID, routineRunID string) error {
	if s == nil || tx == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(routineID) == "" || strings.TrimSpace(routineRunID) == "" {
		return nil
	}
	queries := store.New(tx)
	run, err := queries.GetRoutineRunByID(ctx, store.GetRoutineRunByIDParams{
		ID:       routineRunID,
		TenantID: tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if run.RoutineID != routineID {
		return nil
	}
	if !run.ResultsToMode.Valid || !IsExternalResultsToMode(run.ResultsToMode.String) || !run.ResultsToTarget.Valid || !run.ResultsToOwnerActorID.Valid {
		return nil
	}
	snap, snapErr := parseBindingSnapshot(run.ResultsToBindingSnapshot)
	if snapErr != nil {
		return queries.UpdateRoutineRunExternalDeliveryStatus(ctx, store.UpdateRoutineRunExternalDeliveryStatusParams{
			ID:                     routineRunID,
			TenantID:               tenantID,
			ExternalDeliveryStatus: ExternalDeliveryBlockedForbidden,
			ExternalDeliveryDetail: "routine run is missing a verified external delivery binding snapshot",
		})
	}
	idempotencyKey := "rdel:" + routineRunID
	_, err = queries.InsertPendingRoutineExternalDelivery(ctx, store.InsertPendingRoutineExternalDeliveryParams{
		ID:                ids.New("rdel"),
		TenantID:          tenantID,
		RoutineID:         routineID,
		RoutineRunID:      routineRunID,
		OwnerActorID:      run.ResultsToOwnerActorID.String,
		DeliveryMode:      run.ResultsToMode.String,
		TargetRef:         run.ResultsToTarget.String,
		Provider:          snap.Provider,
		WorkspaceID:       snap.WorkspaceID,
		ExternalChannelID: snap.ExternalChannelID,
		BindingSnapshot:   run.ResultsToBindingSnapshot,
		IdempotencyKey:    idempotencyKey,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		// Delivery record already created for this routine_run_id (idempotent replay).
		return nil
	}
	if err != nil {
		return err
	}
	safeTarget := SanitizeExternalDeliveryTarget(run.ResultsToTarget.String)
	if err := queries.UpdateRoutineRunExternalDeliveryStatus(ctx, store.UpdateRoutineRunExternalDeliveryStatusParams{
		ID:                     routineRunID,
		TenantID:               tenantID,
		ExternalDeliveryStatus: ExternalDeliveryPending,
		ExternalDeliveryDetail: truncateExternalDetail("queued for delivery to " + safeTarget),
	}); err != nil {
		return err
	}
	return jobs.InsertTx(ctx, tx, ExternalDeliveryArgs{
		TenantID:     tenantID,
		RoutineID:    routineID,
		RoutineRunID: routineRunID,
	}, nil)
}

type externalDeliveryWorker struct {
	river.WorkerDefaults[ExternalDeliveryArgs]
	service *Service
	logger  *slog.Logger
}

func (w *externalDeliveryWorker) Timeout(*river.Job[ExternalDeliveryArgs]) time.Duration {
	return 45 * time.Second
}

func (w *externalDeliveryWorker) Work(ctx context.Context, job *river.Job[ExternalDeliveryArgs]) error {
	args := job.Args
	maxAttempts := job.MaxAttempts
	if maxAttempts <= 0 {
		maxAttempts = externalDeliveryMaxAttempts
	}
	err := w.service.DeliverExternalResultWithAttempt(ctx, args.TenantID, args.RoutineID, args.RoutineRunID, job.Attempt, maxAttempts)
	if err == nil {
		return nil
	}
	code, _, permanent, _ := classifyExternalDeliveryError(err)
	if w.logger != nil {
		w.logger.WarnContext(ctx, "routine external results_to delivery failed",
			"tenant_id", args.TenantID, "routine_id", args.RoutineID, "routine_run_id", args.RoutineRunID,
			"attempt", job.Attempt, "max_attempts", maxAttempts, "error_code", code, "permanent", permanent)
	}
	safeErr := &classifiedDeliveryError{code: code, permanent: permanent}
	if permanent {
		return river.JobCancel(safeErr)
	}
	// Never swallow final-attempt failure: return safeErr so River marks the job
	// failed/discarded and operators see the failure while DB state is persisted.
	return safeErr
}
