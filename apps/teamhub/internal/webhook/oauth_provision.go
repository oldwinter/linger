package webhook

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// Redacted public status constants returned when LingerX automatically
// provisions or reuses a managed GitHub/Linear OAuth webhook.
const (
	ProvisionStatusActive           = "active"
	ProvisionStatusReused           = "reused"
	ProvisionStatusManualRequired   = "manual_required"
	ProvisionStatusAirGappedBlocked = "air_gapped_blocked"
)

// OAuthWebhookProvider encapsulates the outbound OAuth API operations used to
// create and delete managed GitHub and Linear webhooks.
type OAuthWebhookProvider interface {
	composio.RemoteWebhookDeleter
	CreateGitHubRepoWebhook(ctx context.Context, connectedAccountID, owner, repo, callbackURL, secret string, events []string) (composio.GitHubRepoWebhook, error)
	ResolveLinearTeam(ctx context.Context, connectedAccountID, teamRef string) (composio.LinearTeam, error)
	CreateLinearWebhook(ctx context.Context, connectedAccountID, callbackURL, secret, label, teamID string, resourceTypes []string) (composio.LinearWebhook, error)
}

// ProvisionRequest describes one automatic OAuth webhook provisioning attempt
// scoped strictly to one (Tenant, Owner, Provider, TargetScope).
type ProvisionRequest struct {
	TenantID       string
	OwnerActorID   string
	OwnerAccountID string
	Provider       string // "github" or "linear"
	TargetScope    string // GitHub "owner/repo" or Linear team key / "*"
}

// ProvisioningSummary is the strictly redacted status returned to callers and
// Agents. It NEVER exposes webhook IDs (wh_...), ingest paths, secrets, secret
// hashes, or external webhook tokens.
type ProvisioningSummary struct {
	Provider string `json:"provider"`
	Target   string `json:"target"`
	Status   string `json:"status"`
	Hint     string `json:"hint"`
}

// SetOAuthProvisioning configures the upstream OAuth provider client, public
// callback origin, and network activity ledger used for automatic webhook
// provisioning and air-gap enforcement.
func (s *Service) SetOAuthProvisioning(provider OAuthWebhookProvider, publicWebURL string, ledger *networkactivity.Ledger) {
	if s == nil {
		return
	}
	s.oauthMu.Lock()
	s.oauthProvider = provider
	s.publicWebURL = strings.TrimSpace(publicWebURL)
	s.activityLedger = ledger
	s.oauthMu.Unlock()
}

func (s *Service) oauthConfig() (OAuthWebhookProvider, string, *networkactivity.Ledger, bool) {
	if s == nil {
		return nil, "", nil, false
	}
	s.oauthMu.RLock()
	defer s.oauthMu.RUnlock()
	return s.oauthProvider, s.publicWebURL, s.activityLedger, s.allowLoopbackCallbackForTst
}

// ProvisionForCadence idempotently ensures managed OAuth webhooks for every
// GitHub or Linear target referenced by an event_listener or once_wait Routine.
// It always returns strictly redacted summaries and never fails Routine writes
// when permissions or public callback origins are unavailable.
func (s *Service) ProvisionForCadence(ctx context.Context, tenantID, ownerActorID, ownerAccountID string, cadence reminder.Cadence) []ProvisioningSummary {
	if s == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(ownerActorID) == "" {
		return nil
	}
	targets := extractProvisionTargetsFromCadence(cadence)
	if len(targets) == 0 {
		return nil
	}
	results := make([]ProvisioningSummary, 0, len(targets))
	for _, target := range targets {
		results = append(results, s.EnsureManagedOAuthWebhook(ctx, ProvisionRequest{
			TenantID:       tenantID,
			OwnerActorID:   ownerActorID,
			OwnerAccountID: ownerAccountID,
			Provider:       target.provider,
			TargetScope:    target.scope,
		}))
	}
	return results
}

type provisionTarget struct {
	provider string
	scope    string
}

func extractProvisionTargetsFromCadence(cadence reminder.Cadence) []provisionTarget {
	var out []provisionTarget
	add := func(provider, scope string) {
		p := strings.ToLower(strings.TrimSpace(provider))
		sc := strings.ToLower(strings.TrimSpace(scope))
		if (p != "github" && p != "linear") || sc == "" {
			return
		}
		item := provisionTarget{provider: p, scope: sc}
		if !slices.Contains(out, item) {
			out = append(out, item)
		}
	}

	switch cadence.Kind {
	case "event_listener":
		for _, rule := range cadence.EventRules {
			switch strings.ToLower(strings.TrimSpace(rule.Source)) {
			case "github":
				addedScope := false
				for _, repo := range rule.In {
					if owner, name, ok := splitGitHubRepoScope(repo); ok {
						add("github", owner+"/"+name)
						addedScope = true
					}
				}
				if !addedScope && rule.Subject != "" {
					if repoPart, _, ok := strings.Cut(rule.Subject, "#"); ok {
						if owner, name, ok := splitGitHubRepoScope(repoPart); ok {
							add("github", owner+"/"+name)
						}
					}
				}
			case "linear":
				if len(rule.In) > 0 {
					for _, team := range rule.In {
						add("linear", team)
					}
				} else if rule.Subject != "" {
					if team, _, ok := strings.Cut(rule.Subject, "-"); ok && strings.TrimSpace(team) != "" {
						add("linear", team)
					} else {
						add("linear", "*")
					}
				} else {
					add("linear", "*")
				}
			}
		}
	case "once_wait":
		switch strings.ToLower(strings.TrimSpace(cadence.WaitEventSource)) {
		case "github":
			if repoPart, _, ok := strings.Cut(cadence.WaitEventKey, "#"); ok {
				if owner, name, ok := splitGitHubRepoScope(repoPart); ok {
					add("github", owner+"/"+name)
				}
			}
		case "linear":
			if team, _, ok := strings.Cut(cadence.WaitEventKey, "-"); ok && strings.TrimSpace(team) != "" {
				add("linear", team)
			}
		}
	}
	return out
}

var (
	githubRepoSegmentPattern = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9._-]{0,99})$`)
	linearTeamScopePattern   = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,127}$`)
)

func splitGitHubRepoScope(raw string) (string, string, bool) {
	cleaned := strings.ToLower(strings.TrimSpace(raw))
	owner, repo, ok := strings.Cut(cleaned, "/")
	if !ok || owner == "" || repo == "" || strings.Contains(repo, "/") {
		return "", "", false
	}
	if !githubRepoSegmentPattern.MatchString(owner) || !githubRepoSegmentPattern.MatchString(repo) {
		return "", "", false
	}
	if RedactAgentText(cleaned, "") != cleaned {
		return "", "", false
	}
	return owner, repo, true
}

func isValidLinearTargetScope(raw string) bool {
	cleaned := strings.ToLower(strings.TrimSpace(raw))
	if cleaned == "*" {
		return true
	}
	if !linearTeamScopePattern.MatchString(cleaned) {
		return false
	}
	return RedactAgentText(cleaned, "") == cleaned
}

func sanitizeProvisioningTarget(provider, targetScope string) string {
	cleaned := strings.ToLower(strings.TrimSpace(targetScope))
	if cleaned == "" {
		return ""
	}
	switch provider {
	case "github":
		if owner, repo, ok := splitGitHubRepoScope(cleaned); ok {
			return owner + "/" + repo
		}
		return "[redacted]"
	case "linear":
		if isValidLinearTargetScope(cleaned) {
			return cleaned
		}
		return "[redacted]"
	default:
		return RedactAgentText(cleaned, "")
	}
}

// EnsureManagedOAuthWebhook idempotently checks and creates or reuses a
// managed GitHub or Linear webhook for (tenant, owner, connection, provider,
// targetScope). It enforces Air-Gapped Mode, public HTTPS callback validation,
// strict redaction, staged disabled activation fenced by connection revision,
// and durable orphan-free cleanup on any failure or concurrent disconnect.
func (s *Service) EnsureManagedOAuthWebhook(ctx context.Context, req ProvisionRequest) ProvisioningSummary {
	provider := strings.ToLower(strings.TrimSpace(req.Provider))
	targetScope := strings.ToLower(strings.TrimSpace(req.TargetScope))
	if provider == "linear" && targetScope == "" {
		targetScope = "*"
	}
	safeProvider := provider
	if safeProvider != "github" && safeProvider != "linear" {
		safeProvider = RedactAgentText(safeProvider, "")
	}
	safeTarget := sanitizeProvisioningTarget(provider, targetScope)
	makeSummary := func(status, hint string) ProvisioningSummary {
		return ProvisioningSummary{
			Provider: safeProvider,
			Target:   safeTarget,
			Status:   status,
			Hint:     RedactAgentText(hint, ""),
		}
	}

	if provider != "github" && provider != "linear" {
		return makeSummary(ProvisionStatusManualRequired, "Automatic OAuth webhook provisioning is only supported for GitHub and Linear.")
	}
	if provider == "github" {
		if _, _, ok := splitGitHubRepoScope(targetScope); !ok {
			return makeSummary(ProvisionStatusManualRequired, "Specify a valid GitHub repository scope (in=owner/repo) to auto-provision a managed webhook, or configure one manually.")
		}
	}
	if provider == "linear" && !isValidLinearTargetScope(targetScope) {
		return makeSummary(ProvisionStatusManualRequired, "Specify a valid Linear team scope (or *) to auto-provision a managed webhook, or configure one manually.")
	}

	oauthClient, publicWebURL, ledger, allowLoopback := s.oauthConfig()

	ownerScope := strings.TrimSpace(req.OwnerAccountID)
	if ownerScope == "" && s != nil && s.pool != nil && strings.TrimSpace(req.TenantID) != "" && strings.TrimSpace(req.OwnerActorID) != "" {
		if acctID, err := store.New(s.pool).GetOwnerAccountIDByActor(ctx, store.GetOwnerAccountIDByActorParams{
			ActorID:  strings.TrimSpace(req.OwnerActorID),
			TenantID: strings.TrimSpace(req.TenantID),
		}); err == nil && strings.TrimSpace(acctID) != "" {
			ownerScope = strings.TrimSpace(acctID)
		}
	}
	if ownerScope == "" {
		ownerScope = strings.TrimSpace(req.OwnerActorID)
	}

	// Hard Air-Gapped Mode block: never dial outbound OAuth webhook APIs.
	if airgap.Enabled() {
		airgap.RecordBlocked(ledger, networkactivity.Scope{Owner: ownerScope}, networkactivity.SourceSync, "oauth_webhook_provision", oauthProviderHost(provider))
		return makeSummary(ProvisionStatusAirGappedBlocked, "Air-Gapped Mode is active: outbound OAuth webhook registration is blocked. Disable Air-Gapped Mode or configure the webhook manually.")
	}

	callbackOrigin, originErr := validatePublicWebhookOrigin(publicWebURL, allowLoopback)
	if originErr != nil {
		return makeSummary(ProvisionStatusManualRequired, "A public HTTPS callback URL (LINGER_PUBLIC_WEB_URL) is required for automatic OAuth webhook provisioning; configure the webhook manually or expose a public HTTPS URL.")
	}

	if s == nil || s.pool == nil || s.box == nil || oauthClient == nil {
		return makeSummary(ProvisionStatusManualRequired, "OAuth webhook auto-provisioning is unavailable in this environment; configure the webhook manually in Settings.")
	}

	queries := store.New(s.pool)
	connections, err := queries.ListOwnerActiveOAuthConnectionsForProvider(ctx, store.ListOwnerActiveOAuthConnectionsForProviderParams{
		TenantID:     req.TenantID,
		OwnerActorID: req.OwnerActorID,
		Provider:     provider,
	})
	if err != nil {
		return makeSummary(ProvisionStatusManualRequired, "Could not inspect connected OAuth accounts; configure the webhook manually.")
	}
	if len(connections) == 0 {
		return makeSummary(ProvisionStatusManualRequired, fmt.Sprintf("No active %s OAuth connection found for your account. Connect %s in Apps or configure a webhook manually.", providerDisplayName(provider), providerDisplayName(provider)))
	}
	if len(connections) > 1 {
		return makeSummary(ProvisionStatusManualRequired, ambiguousOAuthHint(provider))
	}
	conn := connections[0]

	// Step 1: fast idempotent reuse check under scope advisory lock.
	if reused, checkErr := s.hasActiveManagedWebhook(ctx, req.TenantID, req.OwnerActorID, conn.ID, provider, targetScope); checkErr == nil && reused {
		return makeSummary(ProvisionStatusReused, fmt.Sprintf("Reusing active managed %s OAuth webhook for %s.", providerDisplayName(provider), targetScope))
	}

	// Step 2: stage a dedicated local managed webhook_endpoints row DISABLED
	// (managed=true, enabled=false) with a fresh random signing secret sealed in
	// secretbox. It will only be enabled inside activateManagedWebhook after
	// locking the external_connections row and verifying status='active' at the
	// exact expected revision.
	adapter := AdapterGitHub
	if provider == "linear" {
		adapter = AdapterLinear
	}
	createdByActorID := strings.TrimSpace(req.OwnerActorID)
	enabledFlag := false
	created, err := s.createEndpoint(ctx, Authority{
		TenantID:         req.TenantID,
		OwnerActorID:     req.OwnerActorID,
		CreatedByActorID: createdByActorID,
	}, CreateInput{
		Name:    managedWebhookDisplayName(provider, safeTarget),
		Adapter: adapter,
		Enabled: &enabledFlag,
	}, true)
	if err != nil {
		return makeSummary(ProvisionStatusManualRequired, "Could not create a local managed webhook endpoint; configure the webhook manually.")
	}

	cleanupLocal := func() {
		stagedCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		// Only remove staged disabled managed endpoints that have no active
		// managed_oauth_webhooks row and no unreconciled (in_flight/uncertain)
		// provision ledger entry so ON DELETE CASCADE can never drop an
		// unreconciled remote webhook provision.
		_, _ = store.New(s.pool).DeleteStagedDisabledManagedWebhookEndpoint(stagedCtx, created.Endpoint.ID)
	}

	callbackURL := callbackOrigin + "/hooks/v1/" + created.Endpoint.ID

	// Step 2b: Atomically lock external_connections (FOR UPDATE) -> scope lock,
	// verify the connection is still active at expected revision, re-check
	// idempotent reuse, and durably register an in-flight provisioning ledger
	// entry (including callbackURL) BEFORE issuing any remote GitHub/Linear HTTP
	// create request. Concurrent Disconnect/Reauth cleanup jobs wait until all
	// in-flight rows settle and reconcile uncertain/expired provisions by
	// callbackURL before revoking the OAuth token.
	provisionID, reusedBeforeHTTP, connStaleBeforeHTTP, regErr := s.registerInflightManagedWebhookProvision(
		ctx,
		req.TenantID,
		req.OwnerActorID,
		conn.AccountID,
		conn.ID,
		conn.Revision,
		conn.UpstreamConnectionID,
		created.Endpoint.ID,
		provider,
		targetScope,
		callbackURL,
	)
	if regErr != nil {
		cleanupLocal()
		return makeSummary(ProvisionStatusManualRequired, "Could not register in-flight managed OAuth webhook setup; configure the webhook manually.")
	}
	if connStaleBeforeHTTP {
		cleanupLocal()
		return makeSummary(ProvisionStatusManualRequired, fmt.Sprintf("Connected %s OAuth account changed or disconnected during webhook setup; reconnect %s or configure a webhook manually.", providerDisplayName(provider), providerDisplayName(provider)))
	}
	if reusedBeforeHTTP {
		cleanupLocal()
		return makeSummary(ProvisionStatusReused, fmt.Sprintf("Reusing active managed %s OAuth webhook for %s.", providerDisplayName(provider), safeTarget))
	}

	setProvisionStatus := func(status string) {
		statusCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		_ = store.New(s.pool).UpdateManagedOAuthWebhookProvisionStatus(statusCtx, store.UpdateManagedOAuthWebhookProvisionStatusParams{
			Status: status,
			ID:     provisionID,
		})
	}
	abortInflight := func() { setProvisionStatus("aborted") }
	markUncertain := func() { setProvisionStatus("uncertain") }

	// Attach network activity owner scope for transparent outbound logging.
	callCtx := ctx
	if ledger != nil {
		callCtx = ledger.WithScope(ctx, networkactivity.Scope{Owner: ownerScope}, nil)
	}
	callCtx, cancel := context.WithTimeout(callCtx, 20*time.Second)
	defer cancel()

	var remoteWebhookID string
	switch provider {
	case "github":
		owner, repo, _ := splitGitHubRepoScope(targetScope)
		hook, provErr := oauthClient.CreateGitHubRepoWebhook(callCtx, conn.UpstreamConnectionID, owner, repo, callbackURL, created.Secret, composio.DefaultGitHubManagedWebhookEvents)
		if provErr != nil {
			if isDefiniteRemoteWebhookCreateRejection(provErr) {
				abortInflight()
				cleanupLocal()
			} else {
				// Lost response / timeout / 5xx: preserve uncertain provision
				// ledger row and disabled local endpoint so cleanup reconciles
				// any remote orphan hook by callback URL before revoking OAuth.
				markUncertain()
			}
			if errors.Is(provErr, airgap.ErrBlocked) {
				return makeSummary(ProvisionStatusAirGappedBlocked, "Air-Gapped Mode blocked outbound GitHub webhook registration.")
			}
			if composio.IsWebhookPermissionError(provErr) {
				return makeSummary(ProvisionStatusManualRequired, fmt.Sprintf("GitHub OAuth lacks admin:repo_hook permission on %s; re-authorize GitHub with webhook access or configure the webhook manually.", safeTarget))
			}
			return makeSummary(ProvisionStatusManualRequired, fmt.Sprintf("Automatic GitHub webhook provisioning failed for %s; configure the webhook manually.", safeTarget))
		}
		remoteWebhookID = hook.ID
	case "linear":
		var linearTeamID string
		if targetScope != "*" {
			team, teamErr := oauthClient.ResolveLinearTeam(callCtx, conn.UpstreamConnectionID, targetScope)
			if teamErr != nil {
				abortInflight()
				cleanupLocal()
				if errors.Is(teamErr, airgap.ErrBlocked) {
					return makeSummary(ProvisionStatusAirGappedBlocked, "Air-Gapped Mode blocked outbound Linear webhook registration.")
				}
				if composio.IsLinearPermissionError(teamErr) {
					return makeSummary(ProvisionStatusManualRequired, "Linear OAuth lacks webhook or team read permission; re-authorize Linear or configure the webhook manually.")
				}
				return makeSummary(ProvisionStatusManualRequired, fmt.Sprintf("Could not resolve Linear team %s for automatic webhook provisioning; configure the webhook manually.", safeTarget))
			}
			linearTeamID = team.ID
		}
		hook, provErr := oauthClient.CreateLinearWebhook(callCtx, conn.UpstreamConnectionID, callbackURL, created.Secret, managedWebhookDisplayName("linear", safeTarget), linearTeamID, composio.DefaultLinearManagedWebhookResources)
		if provErr != nil {
			if isDefiniteRemoteWebhookCreateRejection(provErr) {
				abortInflight()
				cleanupLocal()
			} else {
				// Lost response / timeout / 5xx: preserve uncertain provision
				// ledger row and disabled local endpoint so cleanup reconciles
				// any remote orphan hook by callback URL before revoking OAuth.
				markUncertain()
			}
			if errors.Is(provErr, airgap.ErrBlocked) {
				return makeSummary(ProvisionStatusAirGappedBlocked, "Air-Gapped Mode blocked outbound Linear webhook registration.")
			}
			if composio.IsLinearPermissionError(provErr) {
				return makeSummary(ProvisionStatusManualRequired, "Linear OAuth lacks admin/webhook permission; re-authorize Linear with webhook permissions or configure the webhook manually.")
			}
			return makeSummary(ProvisionStatusManualRequired, fmt.Sprintf("Automatic Linear webhook provisioning failed for %s; configure the webhook manually.", safeTarget))
		}
		remoteWebhookID = hook.ID
	}

	remoteWebhookID = strings.TrimSpace(remoteWebhookID)
	if remoteWebhookID == "" {
		// Remote provider returned success without an ID; preserve the
		// uncertain provision row so callback-URL reconciliation can clean up
		// any orphaned remote hook instead of activating an un-deletable row.
		markUncertain()
		return makeSummary(ProvisionStatusManualRequired, fmt.Sprintf("Automatic %s webhook provisioning returned an incomplete response for %s; configure the webhook manually.", providerDisplayName(provider), safeTarget))
	}

	// Step 3: atomically lock external_connections (FOR UPDATE) -> scope lock,
	// re-verify the connection is still active at expected revision, and either
	// enable the staged local managed endpoint + mark provision 'completed' OR
	// atomically hand off remoteWebhookID to managed_oauth_webhook_cleanups and
	// mark provision 'aborted' in the EXACT same transaction so disconnect cleanup
	// never observes a gap before revoking the upstream OAuth token.
	reusedByRace, connStale, cleanupID, saveErr := s.activateManagedWebhook(
		ctx,
		provisionID,
		req.TenantID,
		req.OwnerActorID,
		conn.AccountID,
		conn.ID,
		conn.Revision,
		conn.UpstreamConnectionID,
		created.Endpoint.ID,
		provider,
		targetScope,
		remoteWebhookID,
	)
	if saveErr != nil {
		if handoffErr := s.enqueueAndAttemptRemoteCleanup(ctx, provisionID, req.TenantID, req.OwnerActorID, conn.ID, conn.UpstreamConnectionID, provider, targetScope, remoteWebhookID); handoffErr == nil {
			cleanupLocal()
		} else {
			// Cleanup handoff did not commit: keep the disabled staged endpoint
			// and mark the provision uncertain so reconciliation removes the
			// remote webhook by callback URL before OAuth revocation instead of
			// cascade-deleting the provision ledger row via ON DELETE CASCADE.
			markUncertain()
		}
		return makeSummary(ProvisionStatusManualRequired, "Could not persist managed OAuth webhook metadata; configure the webhook manually.")
	}
	if connStale {
		if cleanupID != "" {
			cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			_ = s.ProcessManagedWebhookCleanup(cleanupCtx, cleanupID)
			cancel()
			cleanupLocal()
		} else if strings.TrimSpace(remoteWebhookID) == "" {
			cleanupLocal()
		} else {
			markUncertain()
		}
		return makeSummary(ProvisionStatusManualRequired, fmt.Sprintf("Connected %s OAuth account changed or disconnected during webhook setup; reconnect %s or configure a webhook manually.", providerDisplayName(provider), providerDisplayName(provider)))
	}
	if reusedByRace {
		// Another concurrent request registered the webhook first: clean up our extra copy.
		if cleanupID != "" {
			cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			_ = s.ProcessManagedWebhookCleanup(cleanupCtx, cleanupID)
			cancel()
			cleanupLocal()
		} else if strings.TrimSpace(remoteWebhookID) == "" {
			cleanupLocal()
		} else {
			markUncertain()
		}
		return makeSummary(ProvisionStatusReused, fmt.Sprintf("Reusing active managed %s OAuth webhook for %s.", providerDisplayName(provider), safeTarget))
	}

	return makeSummary(ProvisionStatusActive, fmt.Sprintf("Managed %s OAuth webhook automatically provisioned for %s.", providerDisplayName(provider), safeTarget))
}

func (s *Service) hasActiveManagedWebhook(ctx context.Context, tenantID, ownerActorID, connID, provider, targetScope string) (bool, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := store.New(tx)
	if err := q.LockManagedOAuthWebhookScope(ctx, store.LockManagedOAuthWebhookScopeParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		Provider:     provider,
		TargetScope:  targetScope,
	}); err != nil {
		return false, err
	}
	_, err = q.GetActiveManagedOAuthWebhook(ctx, store.GetActiveManagedOAuthWebhookParams{
		TenantID:             tenantID,
		OwnerActorID:         ownerActorID,
		ExternalConnectionID: connID,
		Provider:             provider,
		TargetScope:          targetScope,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}

func isDefiniteRemoteWebhookCreateRejection(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, airgap.ErrBlocked) || errors.Is(err, composio.ErrNotConfigured) || errors.Is(err, composio.ErrConnectionScope) {
		return true
	}
	var rateErr *composio.RateLimitError
	if errors.As(err, &rateErr) {
		return true
	}
	if status, ok := composio.ErrorStatus(err); ok {
		return status >= 400 && status < 500 && status != http.StatusRequestTimeout
	}
	var gqlErr *composio.LinearGraphQLError
	if errors.As(err, &gqlErr) {
		if gqlErr.StatusCode >= 400 && gqlErr.StatusCode < 500 && gqlErr.StatusCode != http.StatusRequestTimeout {
			return true
		}
		switch composio.SafeLinearErrorCode(gqlErr.Code, gqlErr.Type) {
		case "provider_permission_denied", "provider_target_not_found", "provider_rate_limited", "linear_invalid_input", "linear_conflict":
			return true
		}
	}
	return false
}

const inflightManagedWebhookProvisionTTL = 2 * time.Minute

func (s *Service) registerInflightManagedWebhookProvision(
	ctx context.Context,
	tenantID, ownerActorID, expectedAccountID, connID string,
	expectedRevision int64,
	expectedUpstream, endpointID, provider, targetScope, callbackURL string,
) (provisionID string, reused bool, connStale bool, err error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", false, false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := store.New(tx)

	lockedConn, lockErr := q.LockExternalConnectionForOAuthProvision(ctx, store.LockExternalConnectionForOAuthProvisionParams{
		OwnerActorID: ownerActorID,
		TenantID:     tenantID,
		ConnectionID: connID,
	})
	if errors.Is(lockErr, pgx.ErrNoRows) {
		return "", false, true, nil
	}
	if lockErr != nil {
		return "", false, false, lockErr
	}
	if lockedConn.Status != "active" ||
		lockedConn.Revision != expectedRevision ||
		lockedConn.UpstreamConnectionID != expectedUpstream ||
		lockedConn.AccountID != expectedAccountID ||
		!strings.EqualFold(lockedConn.Provider, provider) {
		return "", false, true, nil
	}

	if err := q.LockManagedOAuthWebhookScope(ctx, store.LockManagedOAuthWebhookScopeParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		Provider:     provider,
		TargetScope:  targetScope,
	}); err != nil {
		return "", false, false, err
	}
	if _, err := q.GetActiveManagedOAuthWebhook(ctx, store.GetActiveManagedOAuthWebhookParams{
		TenantID:             tenantID,
		OwnerActorID:         ownerActorID,
		ExternalConnectionID: connID,
		Provider:             provider,
		TargetScope:          targetScope,
	}); err == nil {
		return "", true, false, nil
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return "", false, false, err
	}

	id := ids.New("mwhp")
	if _, err := q.InsertManagedOAuthWebhookProvision(ctx, store.InsertManagedOAuthWebhookProvisionParams{
		ID:                   id,
		TenantID:             tenantID,
		OwnerActorID:         ownerActorID,
		ExternalConnectionID: connID,
		ConnectionRevision:   expectedRevision,
		UpstreamConnectionID: expectedUpstream,
		WebhookEndpointID:    endpointID,
		Provider:             provider,
		TargetScope:          targetScope,
		CallbackUrl:          callbackURL,
		ExpiresAt:            pgtype.Timestamptz{Time: time.Now().UTC().Add(inflightManagedWebhookProvisionTTL), Valid: true},
	}); err != nil {
		return "", false, false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return "", false, false, err
	}
	return id, false, false, nil
}

func (s *Service) activateManagedWebhook(
	ctx context.Context,
	provisionID, tenantID, ownerActorID, expectedAccountID, connID string,
	expectedRevision int64,
	expectedUpstream, endpointID, provider, targetScope, remoteWebhookID string,
) (reusedByRace bool, connStale bool, cleanupID string, err error) {
	persistCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	tx, err := s.pool.Begin(persistCtx)
	if err != nil {
		return false, false, "", err
	}
	defer func() { _ = tx.Rollback(persistCtx) }()
	q := store.New(tx)

	enqueueCleanupAndAbortInTx := func() (string, error) {
		var cid string
		if strings.TrimSpace(expectedUpstream) != "" && strings.TrimSpace(remoteWebhookID) != "" {
			row, cerr := q.InsertManagedOAuthWebhookCleanup(persistCtx, store.InsertManagedOAuthWebhookCleanupParams{
				ID:                   ids.New("mwhc"),
				TenantID:             tenantID,
				OwnerActorID:         ownerActorID,
				ExternalConnectionID: pgtype.Text{String: connID, Valid: strings.TrimSpace(connID) != ""},
				UpstreamConnectionID: expectedUpstream,
				Provider:             provider,
				TargetScope:          targetScope,
				RemoteWebhookID:      remoteWebhookID,
			})
			if cerr != nil {
				return "", cerr
			}
			if jerr := jobs.InsertTx(persistCtx, tx, RemoteWebhookCleanupArgs{CleanupID: row.ID}, nil); jerr != nil {
				return "", jerr
			}
			cid = row.ID
		}
		if strings.TrimSpace(provisionID) != "" {
			if uerr := q.UpdateManagedOAuthWebhookProvisionStatus(persistCtx, store.UpdateManagedOAuthWebhookProvisionStatusParams{
				Status: "aborted",
				ID:     provisionID,
			}); uerr != nil {
				return "", uerr
			}
		}
		if cerr := tx.Commit(persistCtx); cerr != nil {
			return "", cerr
		}
		return cid, nil
	}

	// Canonical lock order: lock external_connections FOR UPDATE BEFORE
	// LockManagedOAuthWebhookScope so concurrent Disconnect cannot deadlock
	// or commit an active managed webhook onto an inactive connection.
	lockedConn, lockErr := q.LockExternalConnectionForOAuthProvision(persistCtx, store.LockExternalConnectionForOAuthProvisionParams{
		OwnerActorID: ownerActorID,
		TenantID:     tenantID,
		ConnectionID: connID,
	})
	if errors.Is(lockErr, pgx.ErrNoRows) {
		cid, cerr := enqueueCleanupAndAbortInTx()
		return false, true, cid, cerr
	}
	if lockErr != nil {
		return false, false, "", lockErr
	}
	if lockedConn.Status != "active" ||
		lockedConn.Revision != expectedRevision ||
		lockedConn.UpstreamConnectionID != expectedUpstream ||
		lockedConn.AccountID != expectedAccountID ||
		!strings.EqualFold(lockedConn.Provider, provider) {
		cid, cerr := enqueueCleanupAndAbortInTx()
		return false, true, cid, cerr
	}

	if err := q.LockManagedOAuthWebhookScope(persistCtx, store.LockManagedOAuthWebhookScopeParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		Provider:     provider,
		TargetScope:  targetScope,
	}); err != nil {
		return false, false, "", err
	}
	if _, err := q.GetActiveManagedOAuthWebhook(persistCtx, store.GetActiveManagedOAuthWebhookParams{
		TenantID:             tenantID,
		OwnerActorID:         ownerActorID,
		ExternalConnectionID: connID,
		Provider:             provider,
		TargetScope:          targetScope,
	}); err == nil {
		cid, cerr := enqueueCleanupAndAbortInTx()
		return true, false, cid, cerr
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return false, false, "", err
	}

	// Defense-in-depth: if a stale managed_oauth_webhooks row for an older
	// revision still exists for this scope, enqueue cleanup for its old remote
	// webhook ID and settle/delete its old local endpoint before replacing it.
	if existing, existErr := q.GetManagedOAuthWebhookByScope(persistCtx, store.GetManagedOAuthWebhookByScopeParams{
		TenantID:             tenantID,
		OwnerActorID:         ownerActorID,
		ExternalConnectionID: connID,
		Provider:             provider,
		TargetScope:          targetScope,
	}); existErr == nil {
		if strings.TrimSpace(existing.RemoteWebhookID) != "" && existing.RemoteWebhookID != remoteWebhookID {
			oldCleanup, cerr := q.InsertManagedOAuthWebhookCleanup(persistCtx, store.InsertManagedOAuthWebhookCleanupParams{
				ID:                   ids.New("mwhc"),
				TenantID:             existing.TenantID,
				OwnerActorID:         existing.OwnerActorID,
				ExternalConnectionID: pgtype.Text{String: connID, Valid: true},
				UpstreamConnectionID: expectedUpstream,
				Provider:             existing.Provider,
				TargetScope:          existing.TargetScope,
				RemoteWebhookID:      existing.RemoteWebhookID,
			})
			if cerr != nil {
				return false, false, "", cerr
			}
			if jerr := jobs.InsertTx(persistCtx, tx, RemoteWebhookCleanupArgs{CleanupID: oldCleanup.ID}, nil); jerr != nil {
				return false, false, "", jerr
			}
		}
		if existing.WebhookEndpointID != "" && existing.WebhookEndpointID != endpointID {
			if serr := SettleEndpointsTx(persistCtx, tx, q, []string{existing.WebhookEndpointID}, true, "canceled: managed OAuth webhook replaced", "managed OAuth webhook replaced"); serr != nil {
				return false, false, "", serr
			}
			if _, derr := q.DeleteWebhookEndpointsByIDs(persistCtx, []string{existing.WebhookEndpointID}); derr != nil {
				return false, false, "", derr
			}
		}
	} else if !errors.Is(existErr, pgx.ErrNoRows) {
		return false, false, "", existErr
	}

	if _, err := q.EnableManagedWebhookEndpoint(persistCtx, store.EnableManagedWebhookEndpointParams{
		ID:           endpointID,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	}); err != nil {
		return false, false, "", err
	}
	if _, err := q.UpsertManagedOAuthWebhook(persistCtx, store.UpsertManagedOAuthWebhookParams{
		ID:                   ids.New("mwh"),
		TenantID:             tenantID,
		OwnerActorID:         ownerActorID,
		ExternalConnectionID: connID,
		ConnectionRevision:   expectedRevision,
		WebhookEndpointID:    endpointID,
		Provider:             provider,
		TargetScope:          targetScope,
		RemoteWebhookID:      remoteWebhookID,
	}); err != nil {
		return false, false, "", err
	}
	if strings.TrimSpace(provisionID) != "" {
		if err := q.UpdateManagedOAuthWebhookProvisionStatus(persistCtx, store.UpdateManagedOAuthWebhookProvisionStatusParams{
			Status: "completed",
			ID:     provisionID,
		}); err != nil {
			return false, false, "", err
		}
	}
	return false, false, "", tx.Commit(persistCtx)
}

const (
	remoteWebhookCleanupKind        = "webhook.remote_oauth_cleanup"
	remoteWebhookCleanupMaxAttempts = 5
)

// RemoteWebhookCleanupArgs is the durable River job payload that removes a
// remote GitHub or Linear managed OAuth webhook after local deletion or race
// rollback so transient errors or crashes never leave orphaned remote hooks.
type RemoteWebhookCleanupArgs struct {
	CleanupID string `json:"cleanup_id"`
}

// Kind returns the River job kind for remote managed webhook cleanup.
func (RemoteWebhookCleanupArgs) Kind() string { return remoteWebhookCleanupKind }

// InsertOpts configures queue, retry budget, and uniqueness for remote webhook cleanup jobs.
func (RemoteWebhookCleanupArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       jobs.QueueExternal,
		MaxAttempts: remoteWebhookCleanupMaxAttempts,
		UniqueOpts:  jobs.UniqueUnfinished,
	}
}

type remoteWebhookCleanupWorker struct {
	river.WorkerDefaults[RemoteWebhookCleanupArgs]
	service *Service
	logger  *slog.Logger
}

func (*remoteWebhookCleanupWorker) Timeout(*river.Job[RemoteWebhookCleanupArgs]) time.Duration {
	return 30 * time.Second
}

func (w *remoteWebhookCleanupWorker) Work(ctx context.Context, job *river.Job[RemoteWebhookCleanupArgs]) error {
	if w.service == nil {
		return nil
	}
	err := w.service.ProcessManagedWebhookCleanup(ctx, job.Args.CleanupID)
	if err != nil && w.logger != nil {
		w.logger.WarnContext(ctx, "managed OAuth remote webhook cleanup retry",
			"cleanup_id", job.Args.CleanupID, "attempt", job.Attempt)
	}
	return err
}

// AddJobWorkers registers background River workers owned by the webhook gateway.
func AddJobWorkers(workers *river.Workers, service *Service, logger *slog.Logger) {
	if workers == nil || service == nil {
		return
	}
	river.AddWorker(workers, &remoteWebhookCleanupWorker{service: service, logger: logger})
}

func (s *Service) enqueueAndAttemptRemoteCleanup(
	ctx context.Context,
	provisionID, tenantID, ownerActorID, connID, upstreamConnectionID, provider, targetScope, remoteWebhookID string,
) error {
	if s == nil || s.pool == nil || strings.TrimSpace(upstreamConnectionID) == "" || strings.TrimSpace(remoteWebhookID) == "" {
		return errors.New("managed OAuth remote webhook cleanup handoff prerequisites missing")
	}
	cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	tx, err := s.pool.Begin(cleanupCtx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(cleanupCtx) }()
	q := store.New(tx)
	row, err := q.InsertManagedOAuthWebhookCleanup(cleanupCtx, store.InsertManagedOAuthWebhookCleanupParams{
		ID:                   ids.New("mwhc"),
		TenantID:             tenantID,
		OwnerActorID:         ownerActorID,
		ExternalConnectionID: pgtype.Text{String: connID, Valid: strings.TrimSpace(connID) != ""},
		UpstreamConnectionID: upstreamConnectionID,
		Provider:             provider,
		TargetScope:          targetScope,
		RemoteWebhookID:      remoteWebhookID,
	})
	if err != nil {
		return err
	}
	if err := jobs.InsertTx(cleanupCtx, tx, RemoteWebhookCleanupArgs{CleanupID: row.ID}, nil); err != nil {
		return err
	}
	if strings.TrimSpace(provisionID) != "" {
		if err := q.UpdateManagedOAuthWebhookProvisionStatus(cleanupCtx, store.UpdateManagedOAuthWebhookProvisionStatusParams{
			Status: "aborted",
			ID:     provisionID,
		}); err != nil {
			return err
		}
	}
	if err := tx.Commit(cleanupCtx); err != nil {
		return err
	}
	_ = s.ProcessManagedWebhookCleanup(cleanupCtx, row.ID)
	return nil
}

// ProcessManagedWebhookCleanup executes one idempotent remote cleanup row from
// managed_oauth_webhook_cleanups.
func (s *Service) ProcessManagedWebhookCleanup(ctx context.Context, cleanupID string) error {
	if s == nil || s.pool == nil || strings.TrimSpace(cleanupID) == "" {
		return nil
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := store.New(tx)
	row, err := q.GetManagedOAuthWebhookCleanupForUpdate(ctx, cleanupID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if row.Status != "pending" {
		return nil
	}
	_ = tx.Rollback(ctx)

	oauthClient, _, ledger, _ := s.oauthConfig()
	if airgap.Enabled() {
		airgap.RecordBlocked(ledger, networkactivity.Scope{Owner: row.OwnerActorID}, networkactivity.SourceSync, "oauth_webhook_cleanup", oauthProviderHost(row.Provider))
		return airgap.ErrBlocked
	}
	if oauthClient == nil {
		return errors.New("oauth webhook client unavailable")
	}
	callBase := context.WithoutCancel(ctx)
	if ledger != nil {
		callBase = ledger.WithScope(callBase, networkactivity.Scope{Owner: row.OwnerActorID}, nil)
	}
	callCtx, cancel := context.WithTimeout(callBase, 15*time.Second)
	defer cancel()

	deleteWithUpstream := func(upstreamID string) error {
		switch strings.ToLower(strings.TrimSpace(row.Provider)) {
		case "github":
			if owner, repo, ok := splitGitHubRepoScope(row.TargetScope); ok {
				return oauthClient.DeleteGitHubRepoWebhook(callCtx, upstreamID, owner, repo, row.RemoteWebhookID)
			}
		case "linear":
			return oauthClient.DeleteLinearWebhook(callCtx, upstreamID, row.RemoteWebhookID)
		}
		return nil
	}
	delErr := deleteWithUpstream(row.UpstreamConnectionID)
	if delErr != nil && !composio.IsProviderNotFoundError(delErr) &&
		row.ExternalConnectionID.Valid && strings.TrimSpace(row.ExternalConnectionID.String) != "" {
		if activeUpstream, uerr := store.New(s.pool).GetActiveConnectionUpstreamByID(callCtx, row.ExternalConnectionID.String); uerr == nil &&
			strings.TrimSpace(activeUpstream) != "" &&
			activeUpstream != row.UpstreamConnectionID {
			fallbackErr := deleteWithUpstream(activeUpstream)
			if fallbackErr == nil || composio.IsProviderNotFoundError(fallbackErr) {
				delErr = nil
			} else {
				delErr = fallbackErr
			}
		}
	}
	if delErr != nil && composio.IsProviderNotFoundError(delErr) {
		delErr = nil
	}
	if delErr == nil {
		return store.New(s.pool).MarkManagedOAuthWebhookCleanupCompleted(ctx, cleanupID)
	}
	nextStatus := "pending"
	errCode := "remote_delete_failed"
	if composio.IsRemoteWebhookPermissionError(delErr) {
		nextStatus = "failed"
		errCode = "provider_permission_denied"
	} else if row.Attempts+1 >= remoteWebhookCleanupMaxAttempts {
		nextStatus = "failed"
		errCode = "remote_delete_exhausted"
	}
	_ = store.New(s.pool).RecordManagedOAuthWebhookCleanupAttempt(ctx, store.RecordManagedOAuthWebhookCleanupAttemptParams{
		Status:        nextStatus,
		LastErrorCode: errCode,
		ID:            cleanupID,
	})
	if nextStatus == "failed" {
		return river.JobCancel(errors.New(errCode))
	}
	return errors.New(errCode)
}

// DescribeOwnerWebhookProvisioningCapability reports redacted auto-provisioning
// readiness for trigger-options without exposing any webhook IDs or secrets.
func (s *Service) DescribeOwnerWebhookProvisioningCapability(ctx context.Context, tenantID, ownerActorID, provider string) (status, hint string) {
	provider = strings.ToLower(strings.TrimSpace(provider))
	if airgap.Enabled() {
		return ProvisionStatusAirGappedBlocked, "Air-Gapped Mode is active; automatic OAuth webhook provisioning is blocked."
	}
	oauthClient, publicWebURL, _, allowLoopback := s.oauthConfig()
	if _, err := validatePublicWebhookOrigin(publicWebURL, allowLoopback); err != nil {
		return ProvisionStatusManualRequired, "Public HTTPS callback URL required for automatic OAuth webhook provisioning; manual webhook setup is available."
	}
	if s == nil || s.pool == nil || s.box == nil || oauthClient == nil {
		return ProvisionStatusManualRequired, "Configure an inbound webhook manually in Settings."
	}
	queries := store.New(s.pool)
	conns, err := queries.ListOwnerActiveOAuthConnectionsForProvider(ctx, store.ListOwnerActiveOAuthConnectionsForProviderParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		Provider:     provider,
	})
	if err != nil || len(conns) == 0 {
		if hasHook, herr := queries.HasOwnerActiveWebhookEndpointForAdapter(ctx, store.HasOwnerActiveWebhookEndpointForAdapterParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			Adapter:      provider,
		}); herr == nil && hasHook {
			return ProvisionStatusReused, fmt.Sprintf("An active manual %s webhook endpoint is configured.", providerDisplayName(provider))
		}
		return ProvisionStatusManualRequired, fmt.Sprintf("Connect %s OAuth for automatic webhook provisioning or configure a webhook manually.", providerDisplayName(provider))
	}
	if len(conns) > 1 {
		return ProvisionStatusManualRequired, ambiguousOAuthHint(provider)
	}
	if scopes, serr := queries.ListOwnerActiveManagedOAuthWebhookScopes(ctx, store.ListOwnerActiveManagedOAuthWebhookScopesParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	}); serr == nil {
		for _, sc := range scopes {
			if strings.EqualFold(sc.Provider, provider) {
				return ProvisionStatusActive, fmt.Sprintf("Managed %s OAuth webhook auto-provisioning is active.", providerDisplayName(provider))
			}
		}
	}
	return ProvisionStatusActive, fmt.Sprintf("Connected %s OAuth is ready for automatic managed webhook provisioning.", providerDisplayName(provider))
}

func validatePublicWebhookOrigin(raw string, allowLoopbackForTest bool) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("public web URL is empty")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return "", errors.New("invalid public web URL")
	}
	if err := validateOriginHostAndPort(parsed); err != nil {
		return "", err
	}
	scheme := strings.ToLower(parsed.Scheme)
	host := strings.ToLower(parsed.Hostname())
	if host == "" {
		return "", errors.New("missing public web URL host")
	}
	if allowLoopbackForTest && (scheme == "http" || scheme == "https") {
		return strings.TrimRight(scheme+"://"+parsed.Host, "/"), nil
	}
	if scheme != "https" {
		return "", errors.New("public webhook callback URL must use https")
	}
	if err := netaddr.ValidatePublicHostSyntax(host); err != nil {
		return "", fmt.Errorf("public webhook callback host: %w", err)
	}
	if err := validatePublicWebhookHostname(parsed, host); err != nil {
		return "", err
	}
	return strings.TrimRight("https://"+parsed.Host, "/"), nil
}

func ambiguousOAuthHint(provider string) string {
	return fmt.Sprintf("Multiple active %s accounts are connected. Keep one active account or configure the webhook manually in Settings.", providerDisplayName(provider))
}

func managedWebhookDisplayName(provider, targetScope string) string {
	name := fmt.Sprintf("Managed %s (%s)", providerDisplayName(provider), targetScope)
	runes := []rune(name)
	if len(runes) > MaxNameRunes {
		return string(runes[:MaxNameRunes])
	}
	return name
}

func providerDisplayName(provider string) string {
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case "github":
		return "GitHub"
	case "linear":
		return "Linear"
	default:
		return provider
	}
}

func oauthProviderHost(provider string) string {
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case "github":
		return "api.github.com"
	case "linear":
		return "api.linear.app"
	default:
		return "backend.composio.dev"
	}
}
