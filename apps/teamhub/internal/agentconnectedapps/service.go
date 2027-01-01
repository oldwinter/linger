package agentconnectedapps

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/outboundguard"
)

const (
	uncertainExecutionMessage = "The connected app tool result is uncertain and must not be retried automatically"
	// pinnedToolTTL is how long a fetched tool version is reused before
	// Composio is asked again whether it is still served.
	pinnedToolTTL = 10 * time.Minute
	// maxSearchLimit is the most tools Composio discovery returns per search.
	maxSearchLimit = 50
	// defaultSearchConcurrency bounds concurrent live connection status probes
	// and per-app tool searches within a single Search request.
	defaultSearchConcurrency = 6
	// statusCheckAttemptTimeout bounds each upstream connection status probe.
	statusCheckAttemptTimeout = 10 * time.Second
	// statusCheckRetryDelay is the pause before one bounded retry on transient
	// status-check failures.
	statusCheckRetryDelay = 250 * time.Millisecond
)

var (
	ErrInvalid          = errors.New("invalid Connected Apps request")
	errToolNotFound     = errors.New("connected app tool was not found")
	connectionIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`)
	toolSlugPattern     = regexp.MustCompile(`^[A-Z0-9][A-Z0-9_]{1,199}$`)
	toolVersionPattern  = regexp.MustCompile(`^[0-9]{8}_[0-9]{2}$`)
	operationIDPattern  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)
)

type connectionAuthority interface {
	ListGrantedAgentToolConnectionsInTx(context.Context, pgx.Tx, string, string, string, string) ([]externalsource.AgentToolConnection, error)
	LockGrantedAgentToolConnectionInTx(context.Context, pgx.Tx, string, string, string) (externalsource.AgentToolConnection, error)
	SetAutoRemindersTx(context.Context, pgx.Tx, string, string, bool) error
	ScheduleConnectionReconcile(context.Context, string, int64) error
}

type ToolProvider interface {
	SearchTools(context.Context, composio.ToolSearchRequest) ([]composio.Tool, error)
	GetTool(context.Context, string, string) (composio.Tool, error)
	ExecuteTool(context.Context, string, string, string, string, map[string]any) (composio.ToolExecution, error)
	GetConnectionStatusForToolkit(context.Context, string, string) (composio.ConnectionStatus, error)
	GetDiscordChannelGuild(context.Context, string, string) (string, error)
}

// ExternalAttribution describes whether the executing Agent's current Room or
// Task was triggered by a non-Owner external channel asker.
type ExternalAttribution struct {
	ExternalNonOwner bool
	AskerDisplayName string
	AgentDisplayName string
}

// ExternalAttributionResolver resolves active non-Owner external channel
// attribution for an Agent execution context and deterministically appends the
// attribution watermark to outbound write tool arguments.
type ExternalAttributionResolver interface {
	ResolveExternalAttribution(ctx context.Context, tenantID, agentActorID, roomID, taskID string) (ExternalAttribution, error)
	ApplyToolWatermark(toolSlug string, arguments map[string]any, askerName, agentName string) map[string]any
}

// EnterpriseAutoReviewLockChecker checks whether an organization's Enterprise
// Policy Lock forbids graduated autonomy or locks a connector action category.
type EnterpriseAutoReviewLockChecker func(
	ctx context.Context,
	tenantID, category string,
) (categoryLocked, autonomyDisabled bool)

type Service struct {
	canvasSource             CanvasSourceReader
	externalAttribution      ExternalAttributionResolver
	outboundGuard            *outboundguard.Service
	enterpriseAutoReviewLock EnterpriseAutoReviewLockChecker
	nativeSelectors          []NativeToolkitSelector
	pool                     *pgxpool.Pool
	contexts                 *agentauth.Service
	connections              connectionAuthority
	provider                 ToolProvider
	logger                   *slog.Logger
	statusCheckRetryDelay    time.Duration
	searchConcurrency        int
	discovery                discoveryBackoff
	// pinnedTools keeps fetched tool versions for pinnedToolTTL; every call
	// otherwise waits on the same Composio lookup before it runs.
	pinnedTools sync.Map
}

// RegisterNativeToolkitSelector registers a dynamic native toolkit selector
// consulted before the default provider (Composio) for matching (tenant,
// account, app) routes.
func (s *Service) RegisterNativeToolkitSelector(selector NativeToolkitSelector) {
	if s == nil || selector == nil {
		return
	}
	s.nativeSelectors = append(s.nativeSelectors, selector)
}

// SetOutboundGuard installs the per-tenant outbound rate-limit circuit breaker
// for external connector executions (LingerX Track T07).
func (s *Service) SetOutboundGuard(guard *outboundguard.Service) {
	if s == nil {
		return
	}
	s.outboundGuard = guard
}

// SetEnterpriseAutoReviewLock installs the Enterprise Policy Lock checker consulted
// when attaching graduated-autonomy metadata to connector approval cards.
func (s *Service) SetEnterpriseAutoReviewLock(checker EnterpriseAutoReviewLockChecker) {
	if s == nil {
		return
	}
	s.enterpriseAutoReviewLock = checker
}

// SetExternalAttributionResolver installs the resolver used to enforce Sponsor
// approval and deterministic attribution watermarking on non-Owner external
// channel triggers.
func (s *Service) SetExternalAttributionResolver(resolver ExternalAttributionResolver) {
	if s == nil {
		return
	}
	s.externalAttribution = resolver
}

type fetchedTool struct {
	tool    composio.Tool
	fetched time.Time
}

type ConnectedApp struct {
	ConnectionID string
	AppKey       string
	DisplayName  string
	Identity     string
}

type AppTool struct {
	ToolSlug             string
	ToolVersion          string
	Name                 string
	Description          string
	AppKey               string
	InputSchema          map[string]any
	AvailableConnections []ConnectedApp
}

type SearchInput struct {
	Query        string
	ConnectionID string
	AppKey       string
	Limit        int
}

type ExecuteInput struct {
	ConnectionID string
	ToolSlug     string
	ToolVersion  string
	Arguments    map[string]any
}

type Error struct {
	Code       string
	Message    string
	Retryable  bool
	RetryAfter time.Duration
	// Issues name the exact request field at fault, such as a pinned tool
	// version Composio no longer serves.
	Issues []Issue
	// Stage names the redacted internal phase where the operation failed
	// (such as "connection_status" or "tool_search") for structured diagnostics.
	Stage string
	// ConnectionCount records how many authorized connections were evaluated.
	ConnectionCount int
	// AppCount records how many distinct apps were evaluated.
	AppCount int
	cause    error
}

// Issue is one model-safe detail of an Error.
type Issue struct{ Path, Code, Message string }

func (err *Error) Error() string { return err.Message }
func (err *Error) Unwrap() error { return err.cause }

func New(pool *pgxpool.Pool, contexts *agentauth.Service, connections connectionAuthority, provider ToolProvider) *Service {
	return &Service{pool: pool, contexts: contexts, connections: connections, provider: provider, logger: slog.Default()}
}

func (s *Service) SetLogger(logger *slog.Logger) {
	if logger != nil {
		s.logger = logger
	}
}

type operationIDKey struct{}

type routeTenantIDKey struct{}

type routeWritePolicyKey struct{}

func withRouteTenantID(ctx context.Context, tenantID string) context.Context {
	trimmed := strings.TrimSpace(tenantID)
	if trimmed == "" {
		return ctx
	}
	return context.WithValue(ctx, routeTenantIDKey{}, trimmed)
}

func routeTenantID(ctx context.Context) string {
	tenantID, _ := ctx.Value(routeTenantIDKey{}).(string)
	return tenantID
}

func withRouteWritePolicy(ctx context.Context, writePolicy string) context.Context {
	trimmed := strings.TrimSpace(writePolicy)
	if trimmed == "" {
		return ctx
	}
	return context.WithValue(ctx, routeWritePolicyKey{}, trimmed)
}

func routeWritePolicy(ctx context.Context) string {
	policy, _ := ctx.Value(routeWritePolicyKey{}).(string)
	return strings.TrimSpace(policy)
}

// virtualNativeEligibleForAgent reports whether an Agent may fall back to
// Sponsor-level virtual Direct Google connections without an explicit active
// row in external_connection_agent_grants. Only AnotherMe (the Human owner's
// personal twin) is eligible; General Agents require an explicit per-Agent grant.
func virtualNativeEligibleForAgent(agentType string) bool {
	return strings.EqualFold(strings.TrimSpace(agentType), "anotherme")
}

type virtualAppGrantState struct {
	HasActiveGrant      bool
	HasRevokedGrant     bool
	ActiveWritePolicies []string
}

func strictestWritePolicy(policies []string) string {
	best := ""
	rank := func(p string) int {
		switch strings.TrimSpace(p) {
		case externalsource.WritePolicyAlwaysAsk:
			return 3
		case externalsource.WritePolicyAuto:
			return 2
		case externalsource.WritePolicyAlwaysAllow:
			return 1
		default:
			return 0
		}
	}
	for _, p := range policies {
		if rank(p) > rank(best) {
			best = strings.TrimSpace(p)
		}
	}
	if best == "" {
		return externalsource.WritePolicyAlwaysAsk
	}
	return best
}

// resolveVirtualNativeGrantPolicy enforces per-Agent authorization and write
// policy precedence for virtual Direct Google connections:
//   - General Agents are never silently granted Sponsor virtual connections.
//   - Explicit revocation (revoked grant with no active grant for that app)
//     blocks virtual fallback so revocations cannot be bypassed.
//   - When active grants exist for that app, the strictest persisted
//     write_policy (always_ask > auto > always_allow) is preserved.
//   - Otherwise (AnotherMe with no persisted grants for that app), safe
//     default WritePolicyAlwaysAsk applies.
func resolveVirtualNativeGrantPolicy(agentType string, state virtualAppGrantState) (bool, string) {
	if !virtualNativeEligibleForAgent(agentType) {
		return false, ""
	}
	if state.HasActiveGrant {
		return true, strictestWritePolicy(state.ActiveWritePolicies)
	}
	if state.HasRevokedGrant {
		return false, ""
	}
	return true, externalsource.WritePolicyAlwaysAsk
}

func lookupVirtualAppGrantStatesInTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, agentActorID string,
) (map[string]virtualAppGrantState, error) {
	states := make(map[string]virtualAppGrantState)
	if tx == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(agentActorID) == "" {
		return states, nil
	}
	rows, err := tx.Query(ctx, `
		SELECT connection.provider, delegation.status, delegation.write_policy
		FROM external_connection_agent_grants delegation
		JOIN external_connections connection ON connection.id = delegation.connection_id
		WHERE delegation.tenant_id = $1
		  AND delegation.agent_actor_id = $2
	`, tenantID, agentActorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var appKey, status, policy string
		if err := rows.Scan(&appKey, &status, &policy); err != nil {
			return nil, err
		}
		st := states[appKey]
		if status == "active" {
			st.HasActiveGrant = true
			st.ActiveWritePolicies = append(st.ActiveWritePolicies, policy)
		} else {
			st.HasRevokedGrant = true
		}
		states[appKey] = st
	}
	return states, rows.Err()
}

func filterVirtualNativeConnections(
	agentType string,
	states map[string]virtualAppGrantState,
	virtuals []externalsource.AgentToolConnection,
) []externalsource.AgentToolConnection {
	if !virtualNativeEligibleForAgent(agentType) {
		return nil
	}
	out := make([]externalsource.AgentToolConnection, 0, len(virtuals))
	for _, conn := range virtuals {
		allowed, policy := resolveVirtualNativeGrantPolicy(agentType, states[conn.AppKey])
		if !allowed {
			continue
		}
		conn.WritePolicy = policy
		out = append(out, conn)
	}
	return out
}

func (s *Service) selectNativeToolkit(ctx context.Context, connection externalsource.AgentToolConnection) (NativeToolkitSelection, error) {
	if s == nil || len(s.nativeSelectors) == 0 {
		return nil, nil
	}
	tenantID := routeTenantID(ctx)
	if tenantID == "" || strings.TrimSpace(connection.AccountID) == "" {
		return nil, nil
	}
	for _, selector := range s.nativeSelectors {
		selection, matched, err := selector.Select(ctx, tenantID, connection.AccountID, connection.AppKey, connection.ID)
		if err != nil {
			return nil, err
		}
		if matched && selection != nil {
			return selection, nil
		}
	}
	return nil, nil
}

func (s *Service) lookupSponsorAccountInTx(ctx context.Context, tx pgx.Tx, tenantID, sponsorActorID string) (string, error) {
	if tx == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(sponsorActorID) == "" {
		return "", nil
	}
	var accountID string
	err := tx.QueryRow(ctx, `
		SELECT account_id
		FROM public.actors
		WHERE tenant_id = $1 AND id = $2 AND kind = 'human'
		LIMIT 1
	`, tenantID, sponsorActorID).Scan(&accountID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return accountID, err
}

func (s *Service) lookupAgentSponsorAccountInTx(ctx context.Context, tx pgx.Tx, tenantID, agentActorID string) (string, string, error) {
	if tx == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(agentActorID) == "" {
		return "", "", nil
	}
	var accountID, agentType string
	err := tx.QueryRow(ctx, `
		SELECT a.account_id, r.agent_type
		FROM public.agent_registrations r
		JOIN public.actors a
		  ON a.tenant_id = r.tenant_id
		 AND a.id = r.created_by_actor_id
		 AND a.kind = 'human'
		WHERE r.tenant_id = $1
		  AND r.actor_id = $2
		  AND r.status = 'active'
		  AND r.agent_type = 'anotherme'
		FOR SHARE OF r, a
	`, tenantID, agentActorID).Scan(&accountID, &agentType)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", nil
	}
	return accountID, agentType, err
}

func (s *Service) mergeVirtualNativeConnections(
	ctx context.Context,
	tenantID, accountID, agentActorID, connectionID, appKey string,
	granted []externalsource.AgentToolConnection,
) ([]externalsource.AgentToolConnection, error) {
	return s.mergeVirtualNativeConnectionsWithPolicy(ctx, tenantID, accountID, agentActorID, "anotherme", connectionID, appKey, nil, granted)
}

func (s *Service) mergeVirtualNativeConnectionsWithPolicy(
	ctx context.Context,
	tenantID, accountID, agentActorID, agentType, connectionID, appKey string,
	grantStates map[string]virtualAppGrantState,
	granted []externalsource.AgentToolConnection,
) ([]externalsource.AgentToolConnection, error) {
	if s == nil || len(s.nativeSelectors) == 0 || tenantID == "" || accountID == "" || !virtualNativeEligibleForAgent(agentType) {
		return granted, nil
	}
	existingApps := make(map[string]bool, len(granted))
	existingIDs := make(map[string]bool, len(granted))
	for _, conn := range granted {
		existingApps[conn.AppKey] = true
		existingIDs[conn.ID] = true
	}
	merged := append([]externalsource.AgentToolConnection(nil), granted...)
	for _, selector := range s.nativeSelectors {
		virtuals, err := selector.ListConnections(ctx, tenantID, accountID, agentActorID, connectionID, appKey)
		if err != nil {
			return nil, attachSearchDiagnostics(
				mapToolError(&providerOperationError{phase: "virtual_connections", err: err}, "search"),
				"virtual_connections",
				len(granted),
				distinctAppCount(granted),
			)
		}
		for _, virt := range filterVirtualNativeConnections(agentType, grantStates, virtuals) {
			if existingIDs[virt.ID] {
				continue
			}
			// Avoid duplicating an app already exposed through a granted
			// external_connections row unless the caller explicitly asked for
			// the virtual connection ID.
			if connectionID == "" && existingApps[virt.AppKey] {
				continue
			}
			existingIDs[virt.ID] = true
			existingApps[virt.AppKey] = true
			merged = append(merged, virt)
		}
	}
	return merged, nil
}

func (s *Service) resolveVirtualNativeConnection(
	ctx context.Context,
	tenantID, accountID, agentActorID, connectionID string,
) (externalsource.AgentToolConnection, bool, error) {
	if s == nil || len(s.nativeSelectors) == 0 || tenantID == "" || accountID == "" {
		return externalsource.AgentToolConnection{}, false, nil
	}
	for _, selector := range s.nativeSelectors {
		conn, ok, err := selector.ResolveConnection(ctx, tenantID, accountID, agentActorID, connectionID)
		if err != nil {
			return externalsource.AgentToolConnection{}, false, err
		}
		if ok {
			return conn, true, nil
		}
	}
	return externalsource.AgentToolConnection{}, false, nil
}

// WithOperationID carries the CLI's operation ID into the call log.
func WithOperationID(ctx context.Context, operationID string) context.Context {
	if !operationIDPattern.MatchString(operationID) {
		return ctx
	}
	return context.WithValue(ctx, operationIDKey{}, operationID)
}

// logCall writes one line for each external call: which Agent used which
// account for what, and how it ended. It is an audit trail only: it neither
// deduplicates nor rate limits.
func (s *Service) logCall(ctx context.Context, call string, connection externalsource.AgentToolConnection, slug, version, outcome string, extra ...any) {
	operationID, _ := ctx.Value(operationIDKey{}).(string)
	logger := s.logger
	if logger == nil {
		logger = slog.Default()
	}
	logger.InfoContext(ctx, "connected app call", append([]any{
		"call", call, "agent_actor_id", connection.AgentActorID, "connection_id", connection.ID,
		"app_key", connection.AppKey, "tool_slug", slug, "tool_version", version,
		"operation_id", operationID, "outcome", outcome,
	}, extra...)...)
}

// resultOutcome names how a call ended for the call log. A held call has not
// run; whether its card was posted is the caller's to log.
func resultOutcome(result Result, err error) string {
	if err == nil && result.Confirmation != nil {
		return "held_for_confirmation"
	}
	return callOutcome(err)
}

// issueCodes adds a failed call's issue codes to the call log, so a reason
// such as an oversized response is visible without the provider's text.
func issueCodes(err error) []any {
	var domain *Error
	if !errors.As(err, &domain) || len(domain.Issues) == 0 {
		return nil
	}
	codes := make([]string, 0, len(domain.Issues))
	for _, issue := range domain.Issues {
		codes = append(codes, issue.Code)
	}
	return []any{"issue_codes", codes}
}

// callOutcome names how a call ended for the call log.
func callOutcome(err error) string {
	var domain *Error
	switch {
	case err == nil:
		return "succeeded"
	case errors.As(err, &domain):
		return domain.Code
	default:
		return "error"
	}
}

// List returns delegated and eligible virtual connected apps for the Agent.
func (s *Service) List(ctx context.Context, token string) ([]ConnectedApp, error) {
	if s == nil || s.pool == nil || s.contexts == nil || s.connections == nil {
		return nil, attachSearchDiagnostics(unavailableError(nil), "service_unavailable", 0, 0)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, wrapPreFilterDeadline(err, "load_connections")
	}
	defer tx.Rollback(ctx)
	authorization, err := s.contexts.AuthorizeInTx(ctx, tx, token, "list_connected_apps")
	if err != nil {
		return nil, wrapPreFilterDeadline(err, "authorize")
	}
	connections, err := s.connections.ListGrantedAgentToolConnectionsInTx(
		ctx, tx, authorization.AgentActorID, authorization.TenantID, "", "",
	)
	if err != nil {
		return nil, wrapPreFilterDeadline(err, "load_connections")
	}
	var sponsorAccountID string
	var grantStates map[string]virtualAppGrantState
	allowVirtual := len(s.nativeSelectors) > 0 && authorization.Principal != nil && virtualNativeEligibleForAgent(authorization.Principal.AgentType)
	if allowVirtual {
		sponsorAccountID, err = s.lookupSponsorAccountInTx(ctx, tx, authorization.TenantID, authorization.SponsorActorID)
		if err != nil {
			return nil, wrapPreFilterDeadline(err, "load_connections")
		}
		grantStates, err = lookupVirtualAppGrantStatesInTx(ctx, tx, authorization.TenantID, authorization.AgentActorID)
		if err != nil {
			return nil, wrapPreFilterDeadline(err, "load_connections")
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, wrapPreFilterDeadline(err, "load_connections")
	}
	if allowVirtual {
		merged, mergeErr := s.mergeVirtualNativeConnectionsWithPolicy(ctx, authorization.TenantID, sponsorAccountID, authorization.AgentActorID, authorization.Principal.AgentType, "", "", grantStates, connections)
		if mergeErr != nil {
			return nil, preserveOrMapStageError(mergeErr, "virtual_connections", "search", len(connections), distinctAppCount(connections))
		}
		connections = merged
	}
	result := make([]ConnectedApp, 0, len(connections))
	for _, connection := range connections {
		result = append(result, publicConnection(connection))
	}
	return result, nil
}

// ValidateSearchInput checks SearchInput field syntax and bounds without
// touching persistence or external providers.
func ValidateSearchInput(input SearchInput) error {
	query := strings.TrimSpace(input.Query)
	connectionID := strings.TrimSpace(input.ConnectionID)
	appKey := strings.TrimSpace(input.AppKey)
	limit := input.Limit
	if limit == 0 {
		limit = 20
	}
	if query == "" || utf8.RuneCountInString(query) > 200 || limit < 1 || limit > maxSearchLimit ||
		(connectionID != "" && !connectionIDPattern.MatchString(connectionID)) ||
		(appKey != "" && !composio.ValidAppKey(appKey)) {
		return ErrInvalid
	}
	return nil
}

// Search finds executable tools across the Agent's active connected apps.
func (s *Service) Search(ctx context.Context, token string, input SearchInput) ([]AppTool, error) {
	ctx, cancel := context.WithTimeout(ctx, 55*time.Second)
	defer cancel()
	input.Query = strings.TrimSpace(input.Query)
	input.ConnectionID = strings.TrimSpace(input.ConnectionID)
	input.AppKey = strings.TrimSpace(input.AppKey)
	if input.Limit == 0 {
		input.Limit = 20
	}
	if err := ValidateSearchInput(input); err != nil {
		return nil, err
	}
	if s == nil || s.pool == nil || s.contexts == nil || s.connections == nil || (s.provider == nil && len(s.nativeSelectors) == 0) {
		return nil, attachSearchDiagnostics(unavailableError(nil), "service_unavailable", 0, 0)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, wrapPreFilterDeadline(err, "load_connections")
	}
	defer tx.Rollback(ctx)
	authCtx := agentauth.WithConnectedAppKey(ctx, input.AppKey)
	authorization, err := s.contexts.AuthorizeInTx(authCtx, tx, token, "search_app_tools")
	if err != nil {
		return nil, wrapPreFilterDeadline(err, "authorize")
	}
	connections, err := s.connections.ListGrantedAgentToolConnectionsInTx(
		ctx, tx, authorization.AgentActorID, authorization.TenantID,
		input.ConnectionID, input.AppKey,
	)
	if err != nil {
		return nil, wrapPreFilterDeadline(err, "load_connections")
	}
	var sponsorAccountID string
	var grantStates map[string]virtualAppGrantState
	allowVirtual := len(s.nativeSelectors) > 0 && authorization.Principal != nil && virtualNativeEligibleForAgent(authorization.Principal.AgentType)
	if allowVirtual {
		sponsorAccountID, err = s.lookupSponsorAccountInTx(ctx, tx, authorization.TenantID, authorization.SponsorActorID)
		if err != nil {
			return nil, wrapPreFilterDeadline(err, "load_connections")
		}
		grantStates, err = lookupVirtualAppGrantStatesInTx(ctx, tx, authorization.TenantID, authorization.AgentActorID)
		if err != nil {
			return nil, wrapPreFilterDeadline(err, "load_connections")
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, wrapPreFilterDeadline(err, "load_connections")
	}
	if allowVirtual {
		merged, mergeErr := s.mergeVirtualNativeConnectionsWithPolicy(ctx, authorization.TenantID, sponsorAccountID, authorization.AgentActorID, authorization.Principal.AgentType, input.ConnectionID, input.AppKey, grantStates, connections)
		if mergeErr != nil {
			return nil, preserveOrMapStageError(mergeErr, "virtual_connections", "search", len(connections), distinctAppCount(connections))
		}
		connections = merged
	}
	if len(connections) == 0 {
		return nil, &Error{Code: "app_not_connected", Message: "No active delegated connected app matches this search"}
	}

	connectionCount := len(connections)
	appCount := distinctAppCount(connections)
	ctx = withRouteTenantID(ctx, authorization.TenantID)
	activeConnections, err := s.filterActiveConnections(ctx, connections)
	if err != nil {
		return nil, attachSearchDiagnostics(err, "connection_status", connectionCount, appCount)
	}
	tools, err := s.searchTools(ctx, activeConnections, input.Query, input.Limit)
	if err != nil {
		return nil, attachSearchDiagnostics(err, "tool_search", len(activeConnections), distinctAppCount(activeConnections))
	}
	return tools, nil
}

func (s *Service) liveConnectionStatus(ctx context.Context, connection externalsource.AgentToolConnection) (composio.ConnectionStatus, error) {
	selection, selectionErr := s.selectNativeToolkit(ctx, connection)
	if selectionErr != nil {
		return "", selectionErr
	}
	if selection != nil {
		status, statusErr := selection.ConnectionStatus(ctx, connection.UpstreamConnectionID)
		if statusErr != nil {
			return "", statusErr
		}
		return status, nil
	}
	if s.provider == nil {
		return "", attachSearchDiagnostics(unavailableError(nil), "connection_status", 1, 1)
	}
	retryDelay := s.statusCheckRetryDelay
	if retryDelay <= 0 {
		retryDelay = statusCheckRetryDelay
	}
	var status composio.ConnectionStatus
	var err error
	for attempt := range 2 {
		attemptCtx, cancel := context.WithTimeout(ctx, statusCheckAttemptTimeout)
		status, err = s.provider.GetConnectionStatusForToolkit(attemptCtx, connection.UpstreamConnectionID, connection.ToolkitSlug)
		cancel()
		if err == nil {
			break
		}
		if attempt == 0 && ctx.Err() == nil && isTransientConnectionStatusError(err) {
			timer := time.NewTimer(retryDelay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return "", ctx.Err()
			case <-timer.C:
			}
			continue
		}
		break
	}
	if err != nil {
		if externalsource.IsTerminalConnectionStatusError(err) {
			s.scheduleConnectionReconcile(ctx, connection)
		}
		return "", err
	}
	if status != composio.ConnectionActive {
		s.scheduleConnectionReconcile(ctx, connection)
	}
	return status, nil
}

// isTransientConnectionStatusError reports whether one bounded retry is safe.
func isTransientConnectionStatusError(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) || externalsource.IsTerminalConnectionStatusError(err) {
		return false
	}
	var rateLimit *composio.RateLimitError
	if errors.As(err, &rateLimit) {
		return false
	}
	if status, ok := composio.ErrorStatus(err); ok {
		return status == http.StatusRequestTimeout || status >= http.StatusInternalServerError
	}
	return true
}

func (s *Service) effectiveSearchConcurrency() int {
	if s != nil && s.searchConcurrency > 0 {
		return s.searchConcurrency
	}
	return defaultSearchConcurrency
}

func (s *Service) filterActiveConnections(ctx context.Context, connections []externalsource.AgentToolConnection) ([]externalsource.AgentToolConnection, error) {
	if len(connections) == 0 {
		return nil, &Error{Code: "app_not_connected", Message: "No active delegated connected app matches this search"}
	}
	statuses := make([]composio.ConnectionStatus, len(connections))
	if chosen := runOrderedConcurrent(ctx, len(connections), s.effectiveSearchConcurrency(), func(itemCtx context.Context, idx int) error {
		status, statusErr := s.liveConnectionStatus(itemCtx, connections[idx])
		if statusErr != nil {
			return statusErr
		}
		statuses[idx] = status
		return nil
	}); chosen != nil {
		return nil, attachSearchDiagnostics(
			mapToolError(&providerOperationError{phase: "connection_status", err: chosen}, "search"),
			"connection_status",
			len(connections),
			distinctAppCount(connections),
		)
	}

	activeConnections := make([]externalsource.AgentToolConnection, 0, len(connections))
	for idx, connection := range connections {
		if statuses[idx] == composio.ConnectionActive {
			activeConnections = append(activeConnections, connection)
		}
	}
	if len(activeConnections) == 0 {
		return nil, &Error{Code: "app_not_connected", Message: "No active delegated connected app matches this search"}
	}
	return activeConnections, nil
}

func (s *Service) scheduleConnectionReconcile(ctx context.Context, connection externalsource.AgentToolConnection) {
	if s == nil || s.connections == nil {
		return
	}
	if err := s.connections.ScheduleConnectionReconcile(ctx, connection.ID, connection.Revision); err != nil {
		logger := s.logger
		if logger == nil {
			logger = slog.Default()
		}
		logger.WarnContext(ctx, "schedule external connection reconcile failed",
			"connection_id", connection.ID,
			"revision", connection.Revision,
			"error_class", sanitizedErrorClass(err))
	}
}

// Execute runs one tool call, or holds a write that needs the sponsor's
// confirmation and returns its card instead (see classifyTool).
func (s *Service) Execute(ctx context.Context, token string, input ExecuteInput) (Result, error) {
	input.ConnectionID = strings.TrimSpace(input.ConnectionID)
	input.ToolSlug = strings.TrimSpace(input.ToolSlug)
	input.ToolVersion = strings.TrimSpace(input.ToolVersion)
	if !connectionIDPattern.MatchString(input.ConnectionID) || !toolSlugPattern.MatchString(input.ToolSlug) ||
		!toolVersionPattern.MatchString(input.ToolVersion) || input.Arguments == nil {
		return Result{}, ErrInvalid
	}
	if s == nil || s.pool == nil || s.contexts == nil || s.connections == nil || (s.provider == nil && len(s.nativeSelectors) == 0) {
		return Result{}, attachSearchDiagnostics(unavailableError(nil), "service_unavailable", 0, 0)
	}
	var attribution ExternalAttribution
	var tenantID string
	authorize := func(callCtx context.Context) (externalsource.AgentToolConnection, error) {
		conn, attr, resolvedTenantID, err := s.authorizeExecutionWithDetails(callCtx, token, input.ConnectionID)
		if err == nil {
			attribution = attr
			tenantID = resolvedTenantID
		}
		return conn, err
	}
	connection, err := authorize(ctx)
	if err != nil {
		return Result{}, wrapPreFilterDeadline(err, "authorize")
	}
	ctx = withRouteTenantID(ctx, tenantID)
	reauthorized := false
	return s.executeWithAttribution(ctx, input, &attribution, func(callCtx context.Context) (externalsource.AgentToolConnection, error) {
		if !reauthorized {
			reauthorized = true
			return connection, nil
		}
		return authorize(callCtx)
	})
}

// execute runs a validated call under the Agent's current authority over the
// connection, which authorize checks.
func (s *Service) execute(ctx context.Context, input ExecuteInput, authorize func(context.Context) (externalsource.AgentToolConnection, error)) (Result, error) {
	return s.executeWithAttribution(ctx, input, nil, authorize)
}

func (s *Service) executeWithAttribution(
	ctx context.Context,
	input ExecuteInput,
	attribution *ExternalAttribution,
	authorize func(context.Context) (externalsource.AgentToolConnection, error),
) (result Result, err error) {
	connection, err := authorize(ctx)
	if err != nil {
		return Result{}, wrapPreFilterDeadline(err, "authorize")
	}
	defer func() {
		s.logCall(ctx, "tools/execute", connection, input.ToolSlug, input.ToolVersion, resultOutcome(result, err), issueCodes(err)...)
	}()
	selection, err := s.selectNativeToolkit(ctx, connection)
	if err != nil {
		return Result{}, attachSearchDiagnostics(mapToolError(&providerOperationError{phase: "select_toolkit", err: err}, "execute"), "select_toolkit", 1, 1)
	}
	guardTenant := routeTenantID(ctx)
	activeGuardTarget := s.connectorGuardTargetPreCheck(connection, selection, input.ToolSlug, input.ToolVersion, input.Arguments)
	var activeGuardCheck outboundguard.CheckResult
	guardSettled := false
	defer func() {
		if !guardSettled && s.outboundGuard != nil && activeGuardTarget != "" && activeGuardCheck.HalfOpenProbe {
			s.outboundGuard.ReleaseProbe(guardTenant, activeGuardTarget, activeGuardCheck.Epoch)
		}
	}()
	if s.outboundGuard != nil && activeGuardTarget != "" {
		activeGuardCheck = s.outboundGuard.CheckAndConsume(guardTenant, activeGuardTarget)
		if !activeGuardCheck.Allowed {
			return Result{}, outboundCircuitOpenError(activeGuardCheck)
		}
	}
	if err := s.checkConnectionActive(ctx, connection); err != nil {
		if s.recordConnectorPreFlightFailure(guardTenant, activeGuardTarget, activeGuardCheck, err) {
			guardSettled = true
		}
		return Result{}, err
	}
	tool, err := s.pinnedTool(ctx, connection, input.ToolSlug, input.ToolVersion, "execute")
	if err != nil {
		if s.recordConnectorPreFlightFailure(guardTenant, activeGuardTarget, activeGuardCheck, err) {
			guardSettled = true
		}
		return Result{}, err
	}
	tier := classifyTool(tool, input.Arguments)
	if selection != nil {
		if nativeTier := selection.ClassifyTool(tool.Slug, input.Arguments); nativeTier < tier {
			tier = nativeTier
		}
	}
	if tier == tierReadOnly {
		inScope, err := s.discordReadInScope(ctx, connection, input.ToolSlug, input.Arguments)
		if err != nil {
			return Result{}, attachSearchDiagnostics(err, "discord_channel_lookup", 1, 1)
		}
		if !inScope {
			tier = tierConfirmStrict
		}
	}
	// Hard Security Rule (Section 3.3): Trigger vs Approval Separation +
	// Deterministic Attribution Watermark. Any non-read-only external tool call
	// triggered by a non-Owner external asker MUST require explicit Sponsor
	// confirmation (never bypassed by always_allow) and carry the deterministic
	// "asked by <name> via <agent>" watermark in its outbound text fields.
	if attribution != nil && attribution.ExternalNonOwner && tier != tierReadOnly {
		tier = tierConfirmStrict
		if s.externalAttribution != nil {
			input.Arguments = s.externalAttribution.ApplyToolWatermark(
				tool.Slug,
				input.Arguments,
				attribution.AskerDisplayName,
				attribution.AgentDisplayName,
			)
		}
	}
	writePolicy := connection.WritePolicy
	if writePolicy == "" {
		writePolicy = externalsource.WritePolicyAuto
	}
	var hold, canRemember bool
	switch tier {
	case tierReadOnly:
		hold = false
	case tierDirectWrite:
		hold = writePolicy == externalsource.WritePolicyAlwaysAsk
	case tierWorkspaceWrite:
		if writePolicy != externalsource.WritePolicyAlwaysAllow {
			hold = true
			canRemember = writePolicy == externalsource.WritePolicyAuto
		}
	case tierConfirmStrict:
		hold = true
		canRemember = false
	}
	if tier != tierReadOnly {
		irreversible, catLocked, disableAutonomy := s.evaluateConnectorAutonomyBeforeExecute(
			ctx,
			connection,
			confirmationAction{ToolSlug: input.ToolSlug, ToolVersion: input.ToolVersion, Arguments: input.Arguments},
			tier,
			canRemember,
		)
		if irreversible {
			hold = true
			canRemember = false
		}
		if catLocked || disableAutonomy {
			if catLocked || tier != tierDirectWrite || writePolicy == externalsource.WritePolicyAlwaysAllow {
				hold = true
			}
			canRemember = false
		}
	}
	if hold {
		return s.prepareConfirmation(ctx, connection, confirmationAction{
			ToolSlug: input.ToolSlug, ToolVersion: input.ToolVersion, Arguments: input.Arguments,
		}, tier, canRemember)
	}
	// Revalidate Agent authority immediately before admission, including the exact connection
	// revision that was checked upstream. No network call holds database locks.
	current, err := authorize(ctx)
	if err != nil {
		return Result{}, attachSearchDiagnostics(wrapPreFilterDeadline(err, "authorize"), "authorize", 1, 1)
	}
	if current != connection {
		return Result{}, mapToolError(externalsource.ErrNotActive, "execute")
	}
	if err := ctx.Err(); err != nil {
		return Result{}, attachSearchDiagnostics(wrapPreFilterDeadline(err, "authorize"), "authorize", 1, 1)
	}
	guardTarget := connectorGuardTargetForTier(connection.AppKey, connection.ToolkitSlug, input.ToolSlug, tier)
	if s.outboundGuard != nil && guardTarget != "" && guardTarget != activeGuardTarget {
		if activeGuardTarget != "" && activeGuardCheck.HalfOpenProbe {
			s.outboundGuard.ReleaseProbe(guardTenant, activeGuardTarget, activeGuardCheck.Epoch)
		}
		activeGuardTarget = ""
		activeGuardCheck = outboundguard.CheckResult{}
		guardCheck := s.outboundGuard.CheckAndConsume(guardTenant, guardTarget)
		if !guardCheck.Allowed {
			return Result{}, outboundCircuitOpenError(guardCheck)
		}
		activeGuardTarget = guardTarget
		activeGuardCheck = guardCheck
	}
	var execution composio.ToolExecution
	if selection != nil {
		execution, err = selection.ExecuteTool(
			withRouteWritePolicy(ctx, writePolicy), connection.UpstreamConnectionID,
			input.ToolSlug, input.ToolVersion, input.Arguments,
		)
	} else {
		if s.provider == nil {
			return Result{}, attachSearchDiagnostics(unavailableError(nil), "execute_tool", 1, 1)
		}
		execution, err = s.provider.ExecuteTool(
			ctx, connection.UpstreamConnectionID, connection.UserID,
			input.ToolSlug, input.ToolVersion, input.Arguments,
		)
	}
	if s.outboundGuard != nil && activeGuardTarget != "" {
		s.recordConnectorOutboundStatus(guardTenant, activeGuardTarget, activeGuardCheck, execution, err)
		guardSettled = true
	}
	// A native tool refuses malformed arguments, or a connection whose
	// authorization no longer works, before it calls its provider.
	if errors.Is(err, externalsource.ErrInvalid) || errors.Is(err, externalsource.ErrNotActive) ||
		errors.Is(err, errToolNotFound) || errors.Is(err, directgoogle.ErrBridgeUnavailable) {
		return Result{}, attachSearchDiagnostics(mapToolError(&providerOperationError{phase: "execute_tool", err: err}, "execute"), "execute_tool", 1, 1)
	}
	if err != nil {
		return Result{}, attachSearchDiagnostics(dispatchedError(err), "execute_tool", 1, 1)
	}
	if !execution.Successful {
		// Still uncertain, since the CLI must not replay it, but with the
		// provider's own reason; the CLI shows issues, not messages.
		uncertain := uncertainExecutionError(nil)
		if detail := providerErrorText(execution.Error); detail != "" {
			uncertain.Message += ". The connected application reported: " + detail
			uncertain.Issues = []Issue{{Path: "provider", Code: "provider_error", Message: detail}}
		}
		return Result{}, uncertain
	}
	return Result{Data: sanitizeValue(execution.Data)}, nil
}

// pinnedTool fetches the exact tool version a caller pinned. Callers never
// switch to another version, so a version Composio no longer serves or has
// deprecated is reported as such: the CLI's version pin needs an upgrade.
func (s *Service) pinnedTool(ctx context.Context, connection externalsource.AgentToolConnection, slug, version, operation string) (composio.Tool, error) {
	selection, selErr := s.selectNativeToolkit(ctx, connection)
	if selErr != nil {
		return composio.Tool{}, attachSearchDiagnostics(mapToolError(&providerOperationError{phase: "select_toolkit", err: selErr}, operation), "select_toolkit", 1, 1)
	}
	var tool composio.Tool
	var err error
	if selection != nil {
		tool, err = selection.GetTool(ctx, slug, version)
	} else {
		tool, err = s.fetchTool(ctx, slug, version)
	}
	if status, ok := composio.ErrorStatus(err); ok && status == http.StatusNotFound {
		return composio.Tool{}, versionUnavailableError(slug, version, err)
	}
	if err != nil {
		var domain *Error
		if errors.As(err, &domain) {
			return composio.Tool{}, attachSearchDiagnostics(err, "get_tool", 1, 1)
		}
		return composio.Tool{}, attachSearchDiagnostics(mapToolError(&providerOperationError{phase: "get_tool", err: err}, operation), "get_tool", 1, 1)
	}
	if tool.Slug != slug || tool.Toolkit.Slug != connection.ToolkitSlug || !appAllowsTool(connection.AppKey, slug) {
		return composio.Tool{}, mapToolError(errToolNotFound, operation)
	}
	if tool.IsDeprecated || tool.Version != version {
		return composio.Tool{}, versionUnavailableError(slug, version, nil)
	}
	return tool, nil
}

// fetchTool reads one tool version, reusing a fetch younger than
// pinnedToolTTL; failed fetches are not kept.
func (s *Service) fetchTool(ctx context.Context, slug, version string) (composio.Tool, error) {
	if s.provider == nil {
		return composio.Tool{}, attachSearchDiagnostics(unavailableError(nil), "get_tool", 1, 1)
	}
	key := slug + "@" + version
	if cached, ok := s.pinnedTools.Load(key); ok && time.Since(cached.(fetchedTool).fetched) < pinnedToolTTL {
		return cached.(fetchedTool).tool, nil
	}
	tool, err := s.provider.GetTool(ctx, slug, version)
	if err == nil {
		s.pinnedTools.Store(key, fetchedTool{tool: tool, fetched: time.Now()})
	}
	return tool, err
}

// versionUnavailableError keeps tool_not_found, which the CLI records as a
// rejected operation, and says which pin to upgrade.
func versionUnavailableError(slug, version string, cause error) *Error {
	message := fmt.Sprintf("The pinned version %s of %s is no longer available; upgrade the CLI connector version pin", version, slug)
	return &Error{Code: "tool_not_found", Message: message, Issues: []Issue{{Path: "tool_version", Code: "tool_version_unavailable", Message: message}}, cause: cause}
}

func (s *Service) authorizeExecution(ctx context.Context, token string, connectionID string) (externalsource.AgentToolConnection, error) {
	conn, _, _, err := s.authorizeExecutionWithDetails(ctx, token, connectionID)
	return conn, err
}

// Commit is the admission boundary. Revocation blocks later admissions; an
// admitted external operation may already have effects and must not be replayed.
func (s *Service) authorizeExecutionWithDetails(ctx context.Context, token string, connectionID string) (externalsource.AgentToolConnection, ExternalAttribution, string, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return externalsource.AgentToolConnection{}, ExternalAttribution{}, "", wrapPreFilterDeadline(err, "authorize")
	}
	defer tx.Rollback(ctx)
	authorization, err := s.contexts.AuthorizeInTx(ctx, tx, token, "execute_app_tool")
	if err != nil {
		return externalsource.AgentToolConnection{}, ExternalAttribution{}, "", wrapPreFilterDeadline(err, "authorize")
	}
	connection, err := s.connections.LockGrantedAgentToolConnectionInTx(ctx, tx, authorization.AgentActorID, authorization.TenantID, connectionID)
	resolveVirtual := false
	var sponsorAccountID string
	var grantStates map[string]virtualAppGrantState
	if errors.Is(err, externalsource.ErrNotFound) && len(s.nativeSelectors) > 0 && authorization.Principal != nil && virtualNativeEligibleForAgent(authorization.Principal.AgentType) {
		sponsorAccountID, err = s.lookupSponsorAccountInTx(ctx, tx, authorization.TenantID, authorization.SponsorActorID)
		if err != nil {
			return externalsource.AgentToolConnection{}, ExternalAttribution{}, "", wrapPreFilterDeadline(err, "authorize")
		}
		if sponsorAccountID != "" {
			grantStates, err = lookupVirtualAppGrantStatesInTx(ctx, tx, authorization.TenantID, authorization.AgentActorID)
			if err != nil {
				return externalsource.AgentToolConnection{}, ExternalAttribution{}, "", wrapPreFilterDeadline(err, "authorize")
			}
			resolveVirtual = true
		}
	} else if err != nil {
		return externalsource.AgentToolConnection{}, ExternalAttribution{}, "", attachSearchDiagnostics(mapToolError(&providerOperationError{phase: "authorize", err: err}, "execute"), "authorize", 0, 0)
	}
	if err := tx.Commit(ctx); err != nil {
		return externalsource.AgentToolConnection{}, ExternalAttribution{}, "", wrapPreFilterDeadline(err, "authorize")
	}
	if resolveVirtual {
		virtualConn, ok, virtErr := s.resolveVirtualNativeConnection(ctx, authorization.TenantID, sponsorAccountID, authorization.AgentActorID, connectionID)
		if virtErr != nil {
			return externalsource.AgentToolConnection{}, ExternalAttribution{}, "", attachSearchDiagnostics(mapToolError(&providerOperationError{phase: "virtual_connections", err: virtErr}, "execute"), "virtual_connections", 0, 0)
		}
		if !ok {
			return externalsource.AgentToolConnection{}, ExternalAttribution{}, "", mapToolError(externalsource.ErrNotFound, "execute")
		}
		allowed, policy := resolveVirtualNativeGrantPolicy(authorization.Principal.AgentType, grantStates[virtualConn.AppKey])
		if !allowed {
			return externalsource.AgentToolConnection{}, ExternalAttribution{}, "", mapToolError(externalsource.ErrNotFound, "execute")
		}
		virtualConn.WritePolicy = policy
		connection = virtualConn
	}
	attribution, err := s.resolveExecutionAttribution(ctx, authorization)
	if err != nil {
		return externalsource.AgentToolConnection{}, ExternalAttribution{}, "", err
	}
	return connection, attribution, authorization.TenantID, nil
}

func (s *Service) resolveExecutionAttribution(ctx context.Context, authorization agentauth.Authorization) (ExternalAttribution, error) {
	if authorization.ExternalAttribution.ExternalNonOwner {
		// Immutable Run Token / Run-level external non-Owner attribution is
		// authoritative even if external_conversation_links was muted mid-Run.
		return ExternalAttribution{
			ExternalNonOwner: true,
			AskerDisplayName: authorization.ExternalAttribution.AskerDisplayName,
			AgentDisplayName: authorization.ExternalAttribution.AgentDisplayName,
		}, nil
	}
	if s.externalAttribution == nil {
		return ExternalAttribution{}, nil
	}
	resolved, attrErr := s.externalAttribution.ResolveExternalAttribution(
		ctx,
		authorization.TenantID,
		authorization.AgentActorID,
		authorization.RoomID,
		authorization.ParticipantTaskID,
	)
	if attrErr != nil {
		return ExternalAttribution{}, attachSearchDiagnostics(unavailableError(attrErr), "external_attribution", 1, 1)
	}
	return resolved, nil
}

const (
	discoveryTimeoutThreshold = 3
	discoveryCooldown         = time.Minute
	maxDiscoveryScopes        = 4096
)

// discoveryScope identifies the granted source used for one optional search.
// Virtual connections can share IDs across tenants and Agents.
type discoveryScope struct {
	tenant, agent, account, app, connection, upstream string
}

type discoveryState struct {
	timeouts int
	inFlight int
	retryAt  time.Time
}

// discoveryBackoff holds no grants, tool results or query text.
type discoveryBackoff struct {
	mu     sync.Mutex
	states map[discoveryScope]*discoveryState
	clock  func() time.Time
}

func (d *discoveryBackoff) now() time.Time {
	if d.clock != nil {
		return d.clock()
	}
	return time.Now()
}

// begin permits parallel healthy searches but only one probe after cooldown.
func (d *discoveryBackoff) begin(key discoveryScope) *discoveryState {
	d.mu.Lock()
	defer d.mu.Unlock()
	state := d.states[key]
	if state == nil {
		if d.states == nil {
			d.states = make(map[discoveryScope]*discoveryState)
		}
		if len(d.states) >= maxDiscoveryScopes {
			// Reclaim an idle entry without evicting a live cooldown
			// or a probe. At capacity a new source can still search.
			now := d.now()
			for k, entry := range d.states {
				if entry.inFlight == 0 && !now.Before(entry.retryAt) {
					delete(d.states, k)
					break
				}
			}
		}
		state = &discoveryState{}
		if len(d.states) < maxDiscoveryScopes {
			d.states[key] = state
		}
	}
	if !state.retryAt.IsZero() && (state.inFlight > 0 || d.now().Before(state.retryAt)) {
		return nil
	}
	state.inFlight++
	return state
}

func (d *discoveryBackoff) finish(key discoveryScope, state *discoveryState, err error) {
	timedOut := discoveryTimedOut(err)
	canceled := errors.Is(err, context.Canceled)
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.states[key] != state {
		return // A late result from before the trip cannot settle a new probe.
	}
	state.inFlight--
	switch {
	case timedOut:
		state.timeouts++
		if state.timeouts >= discoveryTimeoutThreshold {
			d.states[key] = &discoveryState{timeouts: discoveryTimeoutThreshold, retryAt: d.now().Add(discoveryCooldown)}
		}
	case !canceled:
		// Sibling cancellation carries no information about this provider.
		state.timeouts = 0
	}
	if state.timeouts == 0 && state.inFlight == 0 {
		delete(d.states, key)
	}
}

func discoveryTimedOut(err error) bool {
	if err == nil {
		return false
	}
	if status, ok := composio.ErrorStatus(err); ok {
		return status == http.StatusRequestTimeout || status == http.StatusGatewayTimeout
	}
	return errors.Is(err, context.DeadlineExceeded) || errors.Is(err, directgoogle.ErrRPCTimeout) || isNetTimeoutError(err)
}

// searchTools searches once per app, not per toolkit: two apps can share a
// toolkit (Outlook and Outlook Calendar) yet offer different tools.
func (s *Service) searchTools(ctx context.Context, connections []externalsource.AgentToolConnection, query string, limit int) ([]AppTool, error) {
	byApp := make(map[string][]externalsource.AgentToolConnection)
	apps := make([]string, 0, len(connections))
	for _, connection := range connections {
		if _, ok := byApp[connection.AppKey]; !ok {
			apps = append(apps, connection.AppKey)
		}
		byApp[connection.AppKey] = append(byApp[connection.AppKey], connection)
	}
	sort.Strings(apps)
	if len(apps) == 0 {
		return []AppTool{}, nil
	}

	perAppTools := make([][]AppTool, len(apps))
	if chosen := runOrderedConcurrent(ctx, len(apps), s.effectiveSearchConcurrency(), func(itemCtx context.Context, idx int) (err error) {
		app := apps[idx]
		appConns := byApp[app]
		connection := appConns[0]
		key := discoveryScope{
			tenant: routeTenantID(itemCtx), agent: connection.AgentActorID, account: connection.AccountID,
			app: app, connection: connection.ID, upstream: connection.UpstreamConnectionID,
		}
		attempt := s.discovery.begin(key)
		if attempt == nil {
			return nil
		}
		defer func() { s.discovery.finish(key, attempt, err) }()
		toolkit := connection.ToolkitSlug
		searchLimit := limit
		if _, scoped := appToolScopes[app]; scoped {
			// Part of what the toolkit returns falls outside the app.
			searchLimit = maxSearchLimit
		}
		selection, selErr := s.selectNativeToolkit(itemCtx, connection)
		if selErr != nil {
			return selErr
		}
		var found []composio.Tool
		if selection != nil {
			found, err = selection.SearchTools(itemCtx, query, searchLimit)
		} else {
			if s.provider == nil {
				return unavailableError(nil)
			}
			found, err = s.provider.SearchTools(itemCtx, composio.ToolSearchRequest{
				UserID: connection.UserID, ConnectedAccountID: connection.UpstreamConnectionID,
				ToolkitSlug: toolkit, Query: query, Limit: searchLimit,
			})
		}
		if err != nil {
			return err
		}
		available := make([]ConnectedApp, 0, len(appConns))
		for _, conn := range appConns {
			available = append(available, publicConnection(conn))
		}
		filtered := make([]AppTool, 0, min(len(found), limit))
		for _, tool := range found {
			if len(filtered) >= limit {
				break
			}
			if tool.IsDeprecated || tool.Toolkit.Slug != toolkit || !toolSlugPattern.MatchString(tool.Slug) ||
				!toolVersionPattern.MatchString(tool.Version) || !appAllowsTool(app, tool.Slug) {
				continue
			}
			filtered = append(filtered, AppTool{
				ToolSlug: tool.Slug, ToolVersion: tool.Version, Name: tool.Name,
				Description: tool.Description, AppKey: app,
				InputSchema:          sanitizeMap(tool.InputParameters),
				AvailableConnections: slices.Clone(available),
			})
		}
		perAppTools[idx] = filtered
		return nil
	}); chosen != nil {
		var domain *Error
		if errors.As(chosen, &domain) {
			return nil, attachSearchDiagnostics(chosen, "tool_search", len(connections), len(apps))
		}
		return nil, attachSearchDiagnostics(
			mapToolError(&providerOperationError{phase: "tool_search", err: chosen}, "search"),
			"tool_search",
			len(connections),
			len(apps),
		)
	}

	tools := make([]AppTool, 0, limit)
	for index := 0; len(tools) < limit; index++ {
		added := false
		for appIdx := range apps {
			if index >= len(perAppTools[appIdx]) {
				continue
			}
			tools = append(tools, perAppTools[appIdx][index])
			added = true
			if len(tools) == limit {
				break
			}
		}
		if !added {
			break
		}
	}
	return tools, nil
}

func distinctAppCount(connections []externalsource.AgentToolConnection) int {
	apps := make(map[string]struct{}, len(connections))
	for _, connection := range connections {
		apps[connection.AppKey] = struct{}{}
	}
	return len(apps)
}

func cloneDomainError(domain *Error) *Error {
	cloned := *domain
	if domain.Issues != nil {
		cloned.Issues = slices.Clone(domain.Issues)
	}
	return &cloned
}

func attachSearchDiagnostics(err error, stage string, connectionCount, appCount int) error {
	var domain *Error
	if !errors.As(err, &domain) {
		return err
	}
	needsStage := domain.Stage == "" && stage != ""
	needsConns := domain.ConnectionCount == 0 && connectionCount != 0
	needsApps := domain.AppCount == 0 && appCount != 0
	if !needsStage && !needsConns && !needsApps {
		return err
	}
	// Clone before decorating so concurrent requests sharing a provider *Error
	// never mutate it in place.
	cloned := cloneDomainError(domain)
	cloned.cause = err
	if needsStage {
		cloned.Stage = stage
	}
	if needsConns {
		cloned.ConnectionCount = connectionCount
	}
	if needsApps {
		cloned.AppCount = appCount
	}
	return cloned
}

func preserveOrMapStageError(err error, stage, operation string, connectionCount, appCount int) error {
	var domain *Error
	if errors.As(err, &domain) {
		return attachSearchDiagnostics(err, stage, connectionCount, appCount)
	}
	return attachSearchDiagnostics(
		mapToolError(&providerOperationError{phase: stage, err: err}, operation),
		stage,
		connectionCount,
		appCount,
	)
}

func wrapPreFilterDeadline(err error, stage string) error {
	if err == nil || !errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	var domain *Error
	if errors.As(err, &domain) {
		return attachSearchDiagnostics(err, stage, 0, 0)
	}
	return &Error{
		Code:      "internal_error",
		Message:   "TeamHub could not complete the connected app operation",
		Retryable: true,
		Stage:     stage,
		cause:     err,
	}
}

func publicConnection(connection externalsource.AgentToolConnection) ConnectedApp {
	return ConnectedApp{
		ConnectionID: connection.ID, AppKey: connection.AppKey,
		DisplayName: connection.DisplayName, Identity: connection.IdentityLabel,
	}
}

type providerOperationError struct {
	phase string
	err   error
}

func (err *providerOperationError) Error() string { return err.err.Error() }
func (err *providerOperationError) Unwrap() error { return err.err }

func uncertainExecutionError(cause error) *Error {
	return &Error{Code: "tool_execution_failed", Message: uncertainExecutionMessage, cause: cause}
}

// dispatchedError is a failed execution after dispatch. An oversized response
// names its reason, since asking for fewer items at a time avoids it.
func dispatchedError(cause error) *Error {
	err := uncertainExecutionError(cause)
	if errors.Is(cause, composio.ErrResponseTooLarge) {
		err.Issues = []Issue{{Path: "provider", Code: "response_too_large",
			Message: "The connected application's response is larger than TeamHub reads; request fewer items at a time"}}
	}
	return err
}

func unavailableError(cause error) *Error {
	return &Error{Code: "provider_unavailable", Message: "Connected app tools are unavailable", Retryable: true, cause: cause}
}

func mapToolError(err error, operation string) *Error {
	mapped := mapToolErrorDetail(err, operation)
	var providerErr *providerOperationError
	if errors.As(err, &providerErr) && providerErr.phase != "" && mapped.Stage == "" {
		mapped.Stage = providerErr.phase
	}
	return mapped
}

func mapToolErrorDetail(err error, operation string) *Error {
	switch {
	case errors.Is(err, ErrInvalid), errors.Is(err, externalsource.ErrInvalid):
		return &Error{Code: "invalid_input", Message: "Connected app tool input is invalid", cause: err}
	case errors.Is(err, externalsource.ErrNotFound):
		return &Error{Code: "connection_not_found", Message: "The selected connected app was not found", cause: err}
	case errors.Is(err, externalsource.ErrNotActive):
		return &Error{Code: "connection_not_active", Message: "The selected connected app is not active", cause: err}
	case errors.Is(err, composio.ErrToolDiscovery):
		return unavailableError(err)
	case errors.Is(err, errToolNotFound):
		return &Error{Code: "tool_not_found", Message: "The selected connected app tool was not found", cause: err}
	case errors.Is(err, directgoogle.ErrBridgeUnavailable),
		errors.Is(err, directgoogle.ErrHostOffline),
		errors.Is(err, directgoogle.ErrRPCTimeout):
		return unavailableError(err)
	case errors.Is(err, directgoogle.ErrDaemonUnsupported):
		return &Error{Code: "provider_unavailable", Message: err.Error(), Retryable: false, cause: err}
	case errors.Is(err, directgoogle.ErrNotConfigured),
		errors.Is(err, directgoogle.ErrNotConnected),
		errors.Is(err, directgoogle.ErrTokenRevoked):
		return &Error{Code: "provider_auth_failed", Message: "Direct Google OAuth authorization is no longer valid", cause: err}
	}
	var providerErr *providerOperationError
	_ = errors.As(err, &providerErr)
	var rateLimit *composio.RateLimitError
	if errors.As(err, &rateLimit) {
		return &Error{
			Code:       "provider_rate_limited",
			Message:    "The connected app provider rate limited this request",
			Retryable:  true,
			RetryAfter: rateLimit.RetryAfter,
			cause:      err,
		}
	}
	if status, ok := composio.ErrorStatus(err); ok {
		if retryAfter, rateLimited := structuredRateLimitDetails(err, status); rateLimited {
			return &Error{
				Code:       "provider_rate_limited",
				Message:    "The connected app provider rate limited this request",
				Retryable:  true,
				RetryAfter: retryAfter,
				cause:      err,
			}
		}
		switch {
		case providerErr != nil && providerErr.phase == "connection_status" &&
			(status == http.StatusUnauthorized || status == http.StatusForbidden || status == http.StatusNotFound || status == http.StatusGone):
			return &Error{Code: "provider_auth_failed", Message: "The connected app authorization is no longer valid", cause: err}
		case status == http.StatusNotFound && operation != "execute":
			return &Error{Code: "tool_not_found", Message: "The selected connected app tool was not found", cause: err}
		case operation == "execute" && (status == http.StatusBadRequest || status == http.StatusUnprocessableEntity):
			return &Error{Code: "invalid_tool_arguments", Message: "The connected app tool arguments are invalid", cause: err}
		case operation == "execute" && (status == http.StatusUnauthorized || status == http.StatusForbidden || status == http.StatusGone):
			return &Error{Code: "provider_auth_failed", Message: "The connected app authorization is no longer valid", cause: err}
		case status == http.StatusTooManyRequests:
			return &Error{Code: "provider_rate_limited", Message: "The connected app provider rate limited this request", Retryable: true, cause: err}
		case status == http.StatusRequestTimeout || status >= 500:
			return &Error{Code: "provider_unavailable", Message: "The connected app provider is unavailable", Retryable: true, cause: err}
		case operation == "execute":
			return &Error{Code: "tool_execution_failed", Message: "The connected app tool did not complete successfully", cause: err}
		default:
			return unavailableError(err)
		}
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) || isNetTimeoutError(err) {
		return &Error{Code: "provider_unavailable", Message: "The connected app provider is unavailable", Retryable: true, cause: err}
	}
	return &Error{Code: "internal_error", Message: "TeamHub could not complete the connected app operation", Retryable: true, cause: err}
}

func sanitizeMap(value map[string]any) map[string]any {
	if value == nil {
		return map[string]any{}
	}
	sanitized, _ := sanitizeValue(value).(map[string]any)
	return sanitized
}

func sanitizeValue(value any) any {
	switch typed := value.(type) {
	case map[string]any:
		result := make(map[string]any, len(typed))
		for key, item := range typed {
			if sensitiveKey(key) {
				continue
			}
			result[key] = sanitizeValue(item)
		}
		return result
	case []any:
		result := make([]any, len(typed))
		for index, item := range typed {
			result[index] = sanitizeValue(item)
		}
		return result
	default:
		return value
	}
}

func sensitiveKey(key string) bool {
	normalized := strings.Map(func(character rune) rune {
		if character >= 'A' && character <= 'Z' {
			return character + ('a' - 'A')
		}
		if character >= 'a' && character <= 'z' || character >= '0' && character <= '9' {
			return character
		}
		return -1
	}, key)
	switch normalized {
	case "connectedaccount", "connectedaccountid", "authconfig", "authconfigid", "apikey", "accesstoken", "refreshtoken", "oauthtoken",
		"bearertoken", "authorization", "credential", "credentials", "clientsecret", "password":
		return true
	default:
		return false
	}
}
