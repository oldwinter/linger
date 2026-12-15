package webhook

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// Agent API business actions owned by the webhook gateway.
const (
	ActionCreateWebhook     = "create_webhook"
	ActionListWebhooks      = "list_webhooks"
	ActionGetWebhook        = "get_webhook"
	ActionUpdateWebhook     = "update_webhook"
	ActionRotateWebhook     = "rotate_webhook_secret"
	ActionDeleteWebhook     = "delete_webhook"
	ActionWebhookDeliveries = "list_webhook_deliveries"
	ActionCheckWebhook      = "check_webhook"
)

const (
	rejectLogWindow           = time.Minute
	rejectLogMaxPerHookStatus = 20
	rejectLogMaxBuckets       = 1024
)

type rejectBucket struct {
	windowStart time.Time
	count       int
}

// Service owns webhook endpoint persistence, encrypted secret management,
// cryptographic inbound verification, rate limiting, filtering, and routing.
type Service struct {
	pool          *pgxpool.Pool
	box           *secretbox.Box
	proactive     *proactive.Service
	clockMu       sync.RWMutex
	now           func() time.Time
	replayWindow  time.Duration
	rejectMu      sync.Mutex
	rejectBuckets map[string]rejectBucket

	oauthMu                     sync.RWMutex
	oauthProvider               OAuthWebhookProvider
	publicWebURL                string
	activityLedger              *networkactivity.Ledger
	allowLoopbackCallbackForTst bool
}

// New constructs a webhook Service backed by pool, secret encryption box, and
// the proactive event service.
func New(pool *pgxpool.Pool, box *secretbox.Box, proactiveService *proactive.Service) *Service {
	return &Service{
		pool:          pool,
		box:           box,
		proactive:     proactiveService,
		now:           time.Now,
		replayWindow:  DefaultReplayWindow,
		rejectBuckets: make(map[string]rejectBucket),
	}
}

// shouldRecordRejectedDelivery caps database writes from repeated unauthenticated
// or throttled webhook rejections while keeping a strictly bounded in-memory map.
func (s *Service) shouldRecordRejectedDelivery(hookID, status string, now time.Time) bool {
	s.rejectMu.Lock()
	defer s.rejectMu.Unlock()
	if s.rejectBuckets == nil {
		s.rejectBuckets = make(map[string]rejectBucket)
	}
	key := hookID + "\x00" + status
	if bucket, ok := s.rejectBuckets[key]; ok {
		elapsed := now.Sub(bucket.windowStart)
		if elapsed >= 0 && elapsed < rejectLogWindow {
			if bucket.count >= rejectLogMaxPerHookStatus {
				return false
			}
			bucket.count++
			s.rejectBuckets[key] = bucket
			return true
		}
		delete(s.rejectBuckets, key)
	}
	if len(s.rejectBuckets) >= rejectLogMaxBuckets {
		for k, b := range s.rejectBuckets {
			elapsed := now.Sub(b.windowStart)
			if elapsed < 0 || elapsed >= rejectLogWindow {
				delete(s.rejectBuckets, k)
			}
		}
		if len(s.rejectBuckets) >= rejectLogMaxBuckets {
			oldestKey := ""
			var oldestTime time.Time
			for k, b := range s.rejectBuckets {
				if oldestKey == "" || b.windowStart.Before(oldestTime) {
					oldestKey = k
					oldestTime = b.windowStart
				}
			}
			if oldestKey != "" {
				delete(s.rejectBuckets, oldestKey)
			}
		}
	}
	s.rejectBuckets[key] = rejectBucket{windowStart: now, count: 1}
	return true
}

// SetClock overrides the clock used for timestamp replay and rate-limit checks.
func (s *Service) SetClock(now func() time.Time) {
	if now == nil {
		now = time.Now
	}
	s.clockMu.Lock()
	s.now = now
	s.clockMu.Unlock()
}

func (s *Service) clockNow() time.Time {
	s.clockMu.RLock()
	fn := s.now
	s.clockMu.RUnlock()
	if fn == nil {
		return time.Now()
	}
	return fn()
}

// HumanAuthority resolves the signed-in Human's webhook management authority in
// tenantID.
func (s *Service) HumanAuthority(ctx context.Context, accountID, tenantID string) (Authority, error) {
	row, err := store.New(s.pool).ResolveWebhookHumanAuthority(ctx, store.ResolveWebhookHumanAuthorityParams{
		TenantID:  tenantID,
		AccountID: accountID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Authority{}, ErrNotFound
	}
	if err != nil {
		return Authority{}, err
	}
	return Authority{
		TenantID:         row.TenantID,
		OwnerActorID:     row.ActorID,
		CreatedByActorID: row.ActorID,
	}, nil
}

// AgentAuthority authorizes an Agent CLI caller to manage webhooks owned by its
// represented Human (Another Me) or sponsor Human (General Agent).
func (s *Service) AgentAuthority(ctx context.Context, authz agentauth.Authorizer, token, action string) (Authority, error) {
	auth, err := authz.Authorize(ctx, token, action)
	if err != nil {
		return Authority{}, err
	}
	if auth.Principal == nil || auth.UserArtifactOwnerActorID == "" {
		return Authority{}, agentauth.ErrForbidden
	}
	return Authority{
		TenantID:         auth.TenantID,
		OwnerActorID:     auth.UserArtifactOwnerActorID,
		CreatedByActorID: auth.AgentActorID,
	}, nil
}

// Create creates a new manual webhook endpoint with a freshly generated
// signing secret sealed in PostgreSQL via AES-256-GCM.
func (s *Service) Create(ctx context.Context, auth Authority, input CreateInput) (EndpointWithSecret, error) {
	return s.createEndpoint(ctx, auth, input, false)
}

func (s *Service) createEndpoint(ctx context.Context, auth Authority, input CreateInput, managed bool) (EndpointWithSecret, error) {
	if s.box == nil {
		return EndpointWithSecret{}, ErrSecretStorageUnavailable
	}
	name, err := normalizeEndpointName(input.Name)
	if err != nil {
		return EndpointWithSecret{}, err
	}
	adapter := Adapter(strings.ToLower(strings.TrimSpace(string(input.Adapter))))
	if !ValidAdapter(adapter) {
		return EndpointWithSecret{}, ErrInvalid
	}
	filters, err := NormalizeFilterConfig(input.Filters)
	if err != nil {
		return EndpointWithSecret{}, err
	}
	rateLimit := DefaultRateLimitPerHour
	if input.RateLimitPerHour != nil {
		if *input.RateLimitPerHour < MinRateLimitPerHour || *input.RateLimitPerHour > MaxRateLimitPerHour {
			return EndpointWithSecret{}, ErrInvalid
		}
		rateLimit = *input.RateLimitPerHour
	}
	enabled := input.Enabled == nil || *input.Enabled
	filtersBytes, err := json.Marshal(filters)
	if err != nil {
		return EndpointWithSecret{}, err
	}
	hookID := ids.New("wh")
	plaintextSecret, err := generateWebhookSecret()
	if err != nil {
		return EndpointWithSecret{}, err
	}
	aad, err := webhookSecretAAD(auth.TenantID, hookID)
	if err != nil {
		return EndpointWithSecret{}, err
	}
	ciphertext, err := s.box.SealWithAAD([]byte(plaintextSecret), aad)
	if err != nil {
		return EndpointWithSecret{}, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return EndpointWithSecret{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	targetRoom, targetAgent, err := validateTargets(ctx, queries, auth, input.TargetRoomID, input.TargetAgentID)
	if err != nil {
		return EndpointWithSecret{}, err
	}
	row, err := queries.CreateWebhookEndpoint(ctx, store.CreateWebhookEndpointParams{
		ID:               hookID,
		TenantID:         auth.TenantID,
		OwnerActorID:     auth.OwnerActorID,
		Name:             name,
		TargetRoomID:     targetRoom,
		TargetAgentID:    targetAgent,
		Adapter:          string(adapter),
		SecretCiphertext: ciphertext,
		SecretEpoch:      1,
		FiltersJson:      filtersBytes,
		RateLimitPerHour: int32(rateLimit),
		Enabled:          enabled,
		Managed:          managed,
		CreatedByActorID: auth.CreatedByActorID,
	})
	if err != nil {
		return EndpointWithSecret{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return EndpointWithSecret{}, err
	}
	ep, err := endpointFromStore(row)
	if err != nil {
		return EndpointWithSecret{}, err
	}
	return EndpointWithSecret{Endpoint: ep, Secret: plaintextSecret}, nil
}

// List returns the webhook endpoints owned by auth.OwnerActorID in auth.TenantID.
func (s *Service) List(ctx context.Context, auth Authority, limit int) ([]Endpoint, error) {
	limit = clampListLimit(limit)
	rows, err := store.New(s.pool).ListWebhookEndpointsForOwner(ctx, store.ListWebhookEndpointsForOwnerParams{
		TenantID:     auth.TenantID,
		OwnerActorID: auth.OwnerActorID,
		ListLimit:    int32(limit),
	})
	if err != nil {
		return nil, err
	}
	out := make([]Endpoint, 0, len(rows))
	for _, row := range rows {
		ep, err := endpointFromStore(row)
		if err != nil {
			return nil, err
		}
		out = append(out, ep)
	}
	return out, nil
}

// Get fetches one webhook endpoint owned by auth.OwnerActorID in auth.TenantID.
func (s *Service) Get(ctx context.Context, auth Authority, hookID string) (Endpoint, error) {
	hookID = strings.TrimSpace(hookID)
	if !hookIDPattern.MatchString(hookID) {
		return Endpoint{}, ErrNotFound
	}
	row, err := store.New(s.pool).GetWebhookEndpointForOwner(ctx, store.GetWebhookEndpointForOwnerParams{
		ID:           hookID,
		TenantID:     auth.TenantID,
		OwnerActorID: auth.OwnerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Endpoint{}, ErrNotFound
	}
	if err != nil {
		return Endpoint{}, err
	}
	if row.Managed {
		return Endpoint{}, ErrManagedWebhookForbidden
	}
	return endpointFromStore(row)
}

// Update modifies mutable settings of an owner's webhook endpoint.
func (s *Service) Update(ctx context.Context, auth Authority, hookID string, input UpdateInput) (Endpoint, error) {
	hookID = strings.TrimSpace(hookID)
	if !hookIDPattern.MatchString(hookID) {
		return Endpoint{}, ErrNotFound
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Endpoint{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	current, err := queries.LockWebhookEndpointForOwner(ctx, store.LockWebhookEndpointForOwnerParams{
		ID:           hookID,
		TenantID:     auth.TenantID,
		OwnerActorID: auth.OwnerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Endpoint{}, ErrNotFound
	}
	if err != nil {
		return Endpoint{}, err
	}
	if current.Managed {
		return Endpoint{}, ErrManagedWebhookForbidden
	}
	ep, err := endpointFromStore(current)
	if err != nil {
		return Endpoint{}, err
	}
	if input.Name != nil {
		name, err := normalizeEndpointName(*input.Name)
		if err != nil {
			return Endpoint{}, err
		}
		ep.Name = name
	}
	if input.TargetRoomID != nil {
		ep.TargetRoomID = *input.TargetRoomID
	}
	if input.TargetAgentID != nil {
		ep.TargetAgentID = *input.TargetAgentID
	}
	if input.Filters != nil && input.FilterPatch != nil {
		return Endpoint{}, ErrInvalid
	}
	if input.Filters != nil {
		normalized, err := NormalizeFilterConfig(*input.Filters)
		if err != nil {
			return Endpoint{}, err
		}
		ep.Filters = normalized
	} else if input.FilterPatch != nil {
		merged := MergeFilterPatch(ep.Filters, *input.FilterPatch)
		normalized, err := NormalizeFilterConfig(merged)
		if err != nil {
			return Endpoint{}, err
		}
		ep.Filters = normalized
	}
	if input.RateLimitPerHour != nil {
		if *input.RateLimitPerHour < MinRateLimitPerHour || *input.RateLimitPerHour > MaxRateLimitPerHour {
			return Endpoint{}, ErrInvalid
		}
		ep.RateLimitPerHour = *input.RateLimitPerHour
	}
	if input.Enabled != nil {
		ep.Enabled = *input.Enabled
	}
	targetRoom, targetAgent, err := validateTargets(ctx, queries, auth, ep.TargetRoomID, ep.TargetAgentID)
	if err != nil {
		return Endpoint{}, err
	}
	filtersBytes, err := json.Marshal(ep.Filters)
	if err != nil {
		return Endpoint{}, err
	}
	updated, err := queries.UpdateWebhookEndpoint(ctx, store.UpdateWebhookEndpointParams{
		ID:               hookID,
		TenantID:         auth.TenantID,
		OwnerActorID:     auth.OwnerActorID,
		Name:             ep.Name,
		TargetRoomID:     targetRoom,
		TargetAgentID:    targetAgent,
		FiltersJson:      filtersBytes,
		RateLimitPerHour: int32(ep.RateLimitPerHour),
		Enabled:          ep.Enabled,
	})
	if err != nil {
		return Endpoint{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Endpoint{}, err
	}
	return endpointFromStore(updated)
}

func webhookSecretAAD(tenantID, hookID string) ([]byte, error) {
	return secretbox.BuildAAD("webhook_endpoints", tenantID, hookID, "secret")
}

// RotateSecret replaces a manual endpoint's signing secret, increments
// secret_epoch, and returns the new secret once. Managed OAuth endpoints are
// strictly rejected so manual rotation cannot leak secrets or desynchronize
// provider signatures.
func (s *Service) RotateSecret(ctx context.Context, auth Authority, hookID string) (EndpointWithSecret, error) {
	if s.box == nil {
		return EndpointWithSecret{}, ErrSecretStorageUnavailable
	}
	hookID = strings.TrimSpace(hookID)
	if !hookIDPattern.MatchString(hookID) {
		return EndpointWithSecret{}, ErrNotFound
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return EndpointWithSecret{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	current, err := queries.LockWebhookEndpointForOwner(ctx, store.LockWebhookEndpointForOwnerParams{
		ID:           hookID,
		TenantID:     auth.TenantID,
		OwnerActorID: auth.OwnerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return EndpointWithSecret{}, ErrNotFound
	}
	if err != nil {
		return EndpointWithSecret{}, err
	}
	if current.Managed {
		return EndpointWithSecret{}, ErrManagedWebhookForbidden
	}
	plaintextSecret, err := generateWebhookSecret()
	if err != nil {
		return EndpointWithSecret{}, err
	}
	aad, err := webhookSecretAAD(auth.TenantID, hookID)
	if err != nil {
		return EndpointWithSecret{}, err
	}
	ciphertext, err := s.box.SealWithAAD([]byte(plaintextSecret), aad)
	if err != nil {
		return EndpointWithSecret{}, err
	}
	updated, err := queries.RotateWebhookEndpointSecret(ctx, store.RotateWebhookEndpointSecretParams{
		ID:               hookID,
		TenantID:         auth.TenantID,
		OwnerActorID:     auth.OwnerActorID,
		SecretCiphertext: ciphertext,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return EndpointWithSecret{}, ErrNotFound
	}
	if err != nil {
		return EndpointWithSecret{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return EndpointWithSecret{}, err
	}
	ep, err := endpointFromStore(updated)
	if err != nil {
		return EndpointWithSecret{}, err
	}
	return EndpointWithSecret{Endpoint: ep, Secret: plaintextSecret}, nil
}

// Delete removes a webhook endpoint, its delivery logs, atomically settles
// undelivered pending wakes and linked running routine_runs in canonical lock
// order, and durably enqueues remote GitHub/Linear hook cleanup when deleting
// a managed OAuth endpoint.
func (s *Service) Delete(ctx context.Context, auth Authority, hookID string) error {
	hookID = strings.TrimSpace(hookID)
	if !hookIDPattern.MatchString(hookID) {
		return ErrNotFound
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	if err := queries.LockWebhookReceive(ctx, hookID); err != nil {
		return err
	}
	if _, err := queries.LockWebhookEndpointForOwner(ctx, store.LockWebhookEndpointForOwnerParams{
		ID:           hookID,
		TenantID:     auth.TenantID,
		OwnerActorID: auth.OwnerActorID,
	}); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		return err
	}

	managedRow, managedErr := queries.GetManagedOAuthWebhookByEndpoint(ctx, store.GetManagedOAuthWebhookByEndpointParams{
		WebhookEndpointID: hookID,
		TenantID:          auth.TenantID,
		OwnerActorID:      auth.OwnerActorID,
	})
	if managedErr != nil && !errors.Is(managedErr, pgx.ErrNoRows) {
		return managedErr
	}
	var cleanupID string
	if managedErr == nil && strings.TrimSpace(managedRow.UpstreamConnectionID) != "" && strings.TrimSpace(managedRow.RemoteWebhookID) != "" {
		cleanupRow, cerr := queries.InsertManagedOAuthWebhookCleanup(ctx, store.InsertManagedOAuthWebhookCleanupParams{
			ID:                   ids.New("mwhc"),
			TenantID:             managedRow.TenantID,
			OwnerActorID:         managedRow.OwnerActorID,
			ExternalConnectionID: pgtype.Text{String: managedRow.ExternalConnectionID, Valid: strings.TrimSpace(managedRow.ExternalConnectionID) != ""},
			UpstreamConnectionID: managedRow.UpstreamConnectionID,
			Provider:             managedRow.Provider,
			TargetScope:          managedRow.TargetScope,
			RemoteWebhookID:      managedRow.RemoteWebhookID,
		})
		if cerr != nil {
			return cerr
		}
		cleanupID = cleanupRow.ID
		if jerr := jobs.InsertTx(ctx, tx, RemoteWebhookCleanupArgs{CleanupID: cleanupID}, nil); jerr != nil {
			return jerr
		}
	}

	if err := SettleEndpointsTx(ctx, tx, queries, []string{hookID}, false, "canceled: webhook endpoint deleted", "webhook endpoint removed"); err != nil {
		return err
	}
	if _, err := queries.DeleteWebhookEndpoint(ctx, store.DeleteWebhookEndpointParams{
		ID:           hookID,
		TenantID:     auth.TenantID,
		OwnerActorID: auth.OwnerActorID,
	}); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	if cleanupID != "" {
		// Immediate idempotent cleanup pass so callers without background
		// River workers see remote deletion immediately; on error/crash the
		// durable River job retries automatically.
		_ = s.ProcessManagedWebhookCleanup(ctx, cleanupID)
	}
	return nil
}

// ListDeliveries returns recent delivery records (within the 7-day retention
// window) for an owner's webhook endpoint.
func (s *Service) ListDeliveries(ctx context.Context, auth Authority, hookID string, limit int) ([]Delivery, error) {
	_, deliveries, err := s.ListDeliveriesWithEndpoint(ctx, auth, hookID, limit)
	return deliveries, err
}

// ListDeliveriesWithEndpoint returns the owning endpoint metadata alongside its
// recent delivery records (within the 7-day retention window) so Agent API
// presenters can apply subject_from-aware redaction without an extra lookup.
func (s *Service) ListDeliveriesWithEndpoint(ctx context.Context, auth Authority, hookID string, limit int) (Endpoint, []Delivery, error) {
	hookID = strings.TrimSpace(hookID)
	if !hookIDPattern.MatchString(hookID) {
		return Endpoint{}, nil, ErrNotFound
	}
	ep, err := s.Get(ctx, auth, hookID)
	if err != nil {
		return Endpoint{}, nil, err
	}
	limit = clampListLimit(limit)
	rows, err := store.New(s.pool).ListWebhookDeliveriesForOwner(ctx, store.ListWebhookDeliveriesForOwnerParams{
		WebhookID:    hookID,
		TenantID:     auth.TenantID,
		OwnerActorID: auth.OwnerActorID,
		ListLimit:    int32(limit),
	})
	if err != nil {
		return Endpoint{}, nil, err
	}
	out := make([]Delivery, 0, len(rows))
	for _, row := range rows {
		out = append(out, deliveryFromStore(row))
	}
	return ep, out, nil
}

// Check performs a read-only dry-run of a webhook endpoint's declarative
// where/pick/subject_from rules against either a caller-supplied sample JSON
// payload or the endpoint's recent retained deliveries.
func (s *Service) Check(ctx context.Context, auth Authority, hookID string, input CheckInput) (CheckResult, error) {
	ep, err := s.Get(ctx, auth, hookID)
	if err != nil {
		return CheckResult{}, err
	}
	filters := ep.Filters
	if input.Filters != nil {
		normalized, normErr := NormalizeFilterConfig(*input.Filters)
		if normErr != nil {
			return CheckResult{}, normErr
		}
		filters = normalized
	}

	if len(input.RawPayload) > 0 || input.Payload != nil {
		var raw []byte
		if len(input.RawPayload) > 0 {
			raw = input.RawPayload
		} else {
			encoded, marshalErr := json.Marshal(input.Payload)
			if marshalErr != nil {
				return CheckResult{}, ErrPayloadInvalid
			}
			raw = encoded
		}
		doc, decErr := DecodeCheckPayload(raw)
		if decErr != nil {
			return CheckResult{}, decErr
		}
		sampleHeaders := SanitizeWebhookHeaderMap(input.SampleHeaders)
		matched, failures, subject, preview := EvaluateFilterCheckWithContext(doc, raw, sampleHeaders, filters)
		matchedCount := 0
		if matched {
			matchedCount = 1
		}
		return CheckResult{
			Endpoint:       ep,
			Mode:           "sample",
			TotalCount:     1,
			MatchedCount:   matchedCount,
			UnmatchedCount: 1 - matchedCount,
			Items: []CheckItem{{
				Matched:       matched,
				FailedRules:   failures,
				SubjectKey:    subject,
				PickedPreview: preview,
			}},
		}, nil
	}

	limit := DefaultCheckLimit
	if input.Limit != nil {
		if *input.Limit < 1 || *input.Limit > MaxListLimit {
			return CheckResult{}, ErrInvalid
		}
		limit = *input.Limit
	}
	deliveries, err := s.ListDeliveries(ctx, auth, ep.ID, limit)
	if err != nil {
		return CheckResult{}, err
	}
	return CheckDeliveries(ep, deliveries, filters), nil
}

// CheckDeliveries replays stored delivery summaries against filters without side
// effects, classifying deliveries rejected before parsing or missing required
// where paths due to pick projection/truncation as indeterminate (excluded from
// matched_count and unmatched_count).
func CheckDeliveries(ep Endpoint, deliveries []Delivery, filters FilterConfig) CheckResult {
	items := make([]CheckItem, 0, len(deliveries))
	matchedCount := 0
	unmatchedCount := 0
	indeterminateCount := 0
	for _, delivery := range deliveries {
		item := EvaluateDeliveryCheck(ep, delivery, filters)
		switch {
		case item.Indeterminate:
			indeterminateCount++
		case item.Matched:
			matchedCount++
		default:
			unmatchedCount++
		}
		items = append(items, item)
	}
	return CheckResult{
		Endpoint:           ep,
		Mode:               "deliveries",
		TotalCount:         len(items),
		MatchedCount:       matchedCount,
		UnmatchedCount:     unmatchedCount,
		IndeterminateCount: indeterminateCount,
		Items:              items,
	}
}

// EvaluateDeliveryCheck dry-runs filters against one stored delivery record.
func EvaluateDeliveryCheck(ep Endpoint, delivery Delivery, filters FilterConfig) CheckItem {
	receivedAt := delivery.ReceivedAt.UTC()
	if isPreParseRejectedDelivery(delivery) {
		return CheckItem{
			DeliveryID:     delivery.ID,
			OriginalStatus: delivery.Status,
			ReceivedAt:     &receivedAt,
			Matched:        false,
			Indeterminate:  true,
			FailedRules:    []WhereRuleFailure{},
			SubjectKey:     RedactSubjectKey(delivery.SubjectKey, ep.Filters.SubjectFrom, filters.SubjectFrom),
			PickedPreview:  map[string]any{},
			Note:           truncateCheckNote("indeterminate: delivery was rejected before payload parsing (" + delivery.Status + ")"),
		}
	}

	doc := ExpandPickedSummary(delivery.PayloadSummary)
	safeHeaders := SanitizeWebhookHeaderMap(delivery.SanitizedHeaders)
	matched, failures, subject, preview := EvaluateFilterCheckWithContext(doc, nil, safeHeaders, filters)
	if subject == "" && delivery.SubjectKey != "" && filters.SubjectFrom == "" {
		subject = RedactSubjectKey(delivery.SubjectKey, ep.Filters.SubjectFrom)
	}

	missingProjected := indeterminateWherePaths(doc, safeHeaders, filters.Where)
	if strings.TrimSpace(filters.Contains) != "" {
		// Historical webhook deliveries only retain a re-encoded, bounded
		// payload_summary rather than the raw HTTP body bytes (whitespace, key
		// order, and escaping are lost), so contains cannot be deterministically
		// proven or disproven during delivery replay; only sample payload checks
		// with raw body bytes produce deterministic contains results.
		missingProjected = append(missingProjected, "$body(contains)")
	}
	if len(missingProjected) > 0 {
		indeterminateSet := make(map[string]struct{}, len(missingProjected))
		safeMissing := make([]string, 0, len(missingProjected))
		for _, p := range missingProjected {
			indeterminateSet[p] = struct{}{}
			if p == "$body(contains)" {
				indeterminateSet["$body"] = struct{}{}
			}
			safeMissing = append(safeMissing, RedactAgentText(p, ep.ID))
		}
		determinateFailures := make([]WhereRuleFailure, 0, len(failures))
		for _, f := range failures {
			if _, unknown := indeterminateSet[f.Path]; !unknown {
				determinateFailures = append(determinateFailures, f)
			}
		}
		return CheckItem{
			DeliveryID:     delivery.ID,
			OriginalStatus: delivery.Status,
			ReceivedAt:     &receivedAt,
			Matched:        false,
			Indeterminate:  true,
			FailedRules:    determinateFailures,
			SubjectKey:     subject,
			PickedPreview:  preview,
			Note:           truncateCheckNote("indeterminate: stored payload_summary is a bounded summary and cannot deterministically evaluate filter(s): " + strings.Join(safeMissing, ", ")),
		}
	}

	return CheckItem{
		DeliveryID:     delivery.ID,
		OriginalStatus: delivery.Status,
		ReceivedAt:     &receivedAt,
		Matched:        matched,
		Indeterminate:  false,
		FailedRules:    failures,
		SubjectKey:     subject,
		PickedPreview:  preview,
	}
}

func isPreParseRejectedDelivery(delivery Delivery) bool {
	if len(delivery.PayloadSummary) != 0 {
		return false
	}
	switch delivery.Status {
	case "signature_failed", "disabled", "rate_limited", "payload_invalid":
		return true
	default:
		return false
	}
}

// MergeFilterPatch applies only the non-nil fields in patch on top of base,
// preserving existing where/pick/subject_from/contains settings for omitted fields.
func MergeFilterPatch(base FilterConfig, patch FilterPatch) FilterConfig {
	merged := base
	if patch.Where != nil {
		merged.Where = append([]WhereRule(nil), (*patch.Where)...)
	}
	if patch.Contains != nil {
		merged.Contains = *patch.Contains
	}
	if patch.Pick != nil {
		merged.Pick = append([]string(nil), (*patch.Pick)...)
	}
	if patch.SubjectFrom != nil {
		merged.SubjectFrom = *patch.SubjectFrom
	}
	return merged
}

func truncateCheckNote(note string) string {
	const maxNoteRunes = 256
	runes := []rune(note)
	if len(runes) <= maxNoteRunes {
		return note
	}
	return string(runes[:maxNoteRunes-3]) + "..."
}

// Receive processes one public inbound webhook HTTP request: checks size,
// endpoint state, cryptographic signature + replay protection, per-hook hourly
// rate limit, JSON validity, where/pick/subject_from rules, and dispatches into
// Task Subscriptions, once_wait Routines, target Rooms, or proactive events.
func (s *Service) Receive(ctx context.Context, input ReceiveInput) (ReceiveResult, error) {
	if len(input.RawBody) > MaxInboundBodyBytes {
		return ReceiveResult{}, ErrPayloadTooLarge
	}
	hookID := strings.TrimSpace(input.HookID)
	if !hookIDPattern.MatchString(hookID) {
		return ReceiveResult{}, ErrNotFound
	}
	headers := canonicalizeHeaders(input.Headers)
	sanitizedHeaders := SanitizeWebhookHeaders(headers)
	queries := store.New(s.pool)
	row, err := queries.GetWebhookEndpointByID(ctx, hookID)
	if errors.Is(err, pgx.ErrNoRows) {
		return ReceiveResult{}, ErrNotFound
	}
	if err != nil {
		return ReceiveResult{}, err
	}
	ep, err := endpointFromStore(row)
	if err != nil {
		return ReceiveResult{}, err
	}
	now := s.clockNow().UTC()
	deliveryID := ids.New("whd")

	if !ep.Enabled {
		if s.shouldRecordRejectedDelivery(ep.ID, "disabled", now) {
			_ = s.recordDelivery(ctx, queries, ep, deliveryID, "", "", "", "disabled", http.StatusForbidden, map[string]any{}, nil, "webhook_disabled", now)
		}
		return ReceiveResult{DeliveryID: deliveryID, Status: "disabled"}, ErrDisabled
	}
	if s.box == nil {
		return ReceiveResult{}, ErrSecretStorageUnavailable
	}
	aad, err := webhookSecretAAD(row.TenantID, row.ID)
	if err != nil {
		return ReceiveResult{}, ErrSecretStorageUnavailable
	}
	secretBytes, _, err := s.box.OpenWithAADOrLegacy(row.SecretCiphertext, aad)
	if err != nil {
		return ReceiveResult{}, ErrSecretStorageUnavailable
	}
	defer clear(secretBytes)
	if sigErr := VerifySignature(ep.Adapter, string(secretBytes), headers, input.RawBody, now, s.replayWindow); sigErr != nil {
		code := "signature_invalid"
		if errors.Is(sigErr, ErrTimestampReplay) {
			code = "timestamp_replay"
		}
		if s.shouldRecordRejectedDelivery(ep.ID, "signature_failed:"+code, now) {
			_ = s.recordDelivery(ctx, queries, ep, deliveryID, "", "", "", "signature_failed", http.StatusUnauthorized, map[string]any{}, nil, code, now)
		}
		return ReceiveResult{DeliveryID: deliveryID, Status: "signature_failed"}, sigErr
	}

	// Serialize per-endpoint rate-limit counting, deduplication, and delivery
	// reservation in one short advisory-locked transaction so concurrent bursts
	// and duplicate retries cannot race past the quota or execute twice.
	admitTx, err := s.pool.Begin(ctx)
	if err != nil {
		return ReceiveResult{}, err
	}
	admitCommitted := false
	defer func() {
		if !admitCommitted {
			_ = admitTx.Rollback(ctx)
		}
	}()
	admitQueries := store.New(admitTx)
	if err := admitQueries.LockWebhookReceive(ctx, ep.ID); err != nil {
		return ReceiveResult{}, err
	}
	latestRow, err := admitQueries.GetWebhookEndpointByID(ctx, hookID)
	if errors.Is(err, pgx.ErrNoRows) {
		return ReceiveResult{}, ErrNotFound
	}
	if err != nil {
		return ReceiveResult{}, err
	}
	ep, err = endpointFromStore(latestRow)
	if err != nil {
		return ReceiveResult{}, err
	}
	if !ep.Enabled {
		_ = admitTx.Rollback(ctx)
		admitCommitted = true
		if s.shouldRecordRejectedDelivery(ep.ID, "disabled", now) {
			_ = s.recordDelivery(ctx, queries, ep, deliveryID, "", "", "", "disabled", http.StatusForbidden, map[string]any{}, nil, "webhook_disabled", now)
		}
		return ReceiveResult{DeliveryID: deliveryID, Status: "disabled"}, ErrDisabled
	}
	if ep.Managed {
		authorized, authErr := admitQueries.IsWebhookEndpointAuthorized(ctx, store.IsWebhookEndpointAuthorizedParams{
			ID:           ep.ID,
			TenantID:     ep.TenantID,
			OwnerActorID: ep.OwnerActorID,
		})
		if authErr != nil && !errors.Is(authErr, pgx.ErrNoRows) {
			return ReceiveResult{}, authErr
		}
		if !authorized {
			_ = admitTx.Rollback(ctx)
			admitCommitted = true
			if s.shouldRecordRejectedDelivery(ep.ID, "disabled", now) {
				_ = s.recordDelivery(ctx, queries, ep, deliveryID, "", "", "", "disabled", http.StatusForbidden, map[string]any{}, nil, "managed_connection_inactive", now)
			}
			return ReceiveResult{DeliveryID: deliveryID, Status: "disabled"}, ErrDisabled
		}
	}
	if latestRow.SecretEpoch != row.SecretEpoch {
		_ = admitTx.Rollback(ctx)
		admitCommitted = true
		if s.shouldRecordRejectedDelivery(ep.ID, "signature_failed:secret_rotated", now) {
			_ = s.recordDelivery(ctx, queries, ep, deliveryID, "", "", "", "signature_failed", http.StatusUnauthorized, map[string]any{}, nil, "secret_rotated", now)
		}
		return ReceiveResult{DeliveryID: deliveryID, Status: "signature_failed"}, ErrSignatureInvalid
	}

	windowStart := now.Add(-time.Hour)
	count, err := admitQueries.CountWebhookDeliveriesInWindow(ctx, store.CountWebhookDeliveriesInWindowParams{
		WebhookID: ep.ID,
		Since:     pgtype.Timestamptz{Time: windowStart, Valid: true},
	})
	if err != nil {
		return ReceiveResult{}, err
	}
	if count >= int64(ep.RateLimitPerHour) {
		_ = admitTx.Rollback(ctx)
		admitCommitted = true
		if s.shouldRecordRejectedDelivery(ep.ID, "rate_limited", now) {
			_ = s.recordDelivery(ctx, queries, ep, deliveryID, "", "", "", "rate_limited", http.StatusTooManyRequests, map[string]any{}, nil, "rate_limit_exceeded", now)
		}
		return ReceiveResult{DeliveryID: deliveryID, Status: "rate_limited"}, ErrRateLimited
	}

	doc, err := decodeWebhookObject(input.RawBody)
	if err != nil {
		if recErr := s.recordDelivery(ctx, admitQueries, ep, deliveryID, "", "", "", "payload_invalid", http.StatusBadRequest, map[string]any{}, nil, "invalid_json_object", now); recErr == nil {
			if commitErr := admitTx.Commit(ctx); commitErr == nil {
				admitCommitted = true
			}
		}
		return ReceiveResult{DeliveryID: deliveryID, Status: "payload_invalid"}, ErrPayloadInvalid
	}

	if !MatchFilters(doc, input.RawBody, sanitizedHeaders, ep.Filters) {
		summary := ApplyPick(doc, ep.Filters.Pick)
		subject := extractSafeSubject(doc, ep.Filters.SubjectFrom, ep.ID)
		if err := s.recordDelivery(ctx, admitQueries, ep, deliveryID, "", subject, "", "filtered_out", http.StatusAccepted, summary, sanitizedHeaders, "", now); err != nil {
			return ReceiveResult{}, err
		}
		if err := admitTx.Commit(ctx); err != nil {
			return ReceiveResult{}, err
		}
		admitCommitted = true
		return ReceiveResult{DeliveryID: deliveryID, Status: "filtered_out", SubjectKey: subject}, nil
	}

	summary := ApplyPick(doc, ep.Filters.Pick)
	parsed, err := buildEvent(ep, headers, input.RawBody, doc, summary, deliveryID)
	if err != nil {
		if recErr := s.recordDelivery(ctx, admitQueries, ep, deliveryID, "", "", "", "payload_invalid", http.StatusBadRequest, summary, sanitizedHeaders, "event_build_failed", now); recErr == nil {
			if commitErr := admitTx.Commit(ctx); commitErr == nil {
				admitCommitted = true
			}
		}
		return ReceiveResult{DeliveryID: deliveryID, Status: "payload_invalid"}, ErrPayloadInvalid
	}
	// Anti-loop check: if this Linear Comment webhook echoes a comment posted by
	// LingerX external results_to delivery, mark the actor as bot/self so it
	// never triggers linear.* persistent event listeners or revives Tasks.
	if ep.Adapter == AdapterLinear && parsed.Event.Linear != nil && strings.TrimSpace(parsed.Event.Linear.CommentID) != "" {
		linearIssueChannel := ""
		if strings.TrimSpace(parsed.Event.Linear.TeamKey) != "" && parsed.Event.Linear.Number > 0 {
			linearIssueChannel = fmt.Sprintf("%s-%d", strings.ToUpper(strings.TrimSpace(parsed.Event.Linear.TeamKey)), parsed.Event.Linear.Number)
		} else if ident := strings.ToUpper(strings.TrimSpace(stringAt(doc, "data.issue.identifier"))); ident != "" {
			linearIssueChannel = ident
		}
		linearOrgID := strings.TrimSpace(stringAt(doc, "organizationId"))
		ownDelivery, rerr := admitQueries.HasRoutineExternalDeliveryReceipt(ctx, store.HasRoutineExternalDeliveryReceiptParams{
			TenantID:          ep.TenantID,
			OwnerActorID:      ep.OwnerActorID,
			Provider:          "linear",
			WorkspaceID:       linearOrgID,
			ExternalChannelID: linearIssueChannel,
			ExternalMessageID: strings.TrimSpace(parsed.Event.Linear.CommentID),
		})
		if rerr != nil {
			return ReceiveResult{}, rerr
		}
		if ownDelivery {
			parsed.Event.Actor = &proactive.EventActor{
				Kind:        proactive.EventActorBot,
				IsSelf:      true,
				DisplayName: "LingerX",
			}
		}
	}

	if parsed.DedupeKey != "" {
		dup, err := admitQueries.HasRecentWebhookDeliveryByDedupeKey(ctx, store.HasRecentWebhookDeliveryByDedupeKeyParams{
			WebhookID: ep.ID,
			DedupeKey: parsed.DedupeKey,
			Since:     pgtype.Timestamptz{Time: now.Add(-DedupeWindow), Valid: true},
		})
		if err != nil {
			return ReceiveResult{}, err
		}
		if dup {
			return ReceiveResult{
				DeliveryID: deliveryID,
				Status:     "accepted",
				EventType:  parsed.EventType,
				SubjectKey: parsed.SubjectKey,
				Duplicate:  true,
			}, nil
		}
	}

	// Reserve the delivery slot atomically before releasing the per-hook lock.
	// Status "accepted" immediately counts toward both the hourly rate limit and
	// the dedupe window for any concurrent request racing behind us.
	if err := s.recordDelivery(ctx, admitQueries, ep, deliveryID, parsed.EventType, parsed.SubjectKey, parsed.DedupeKey, "accepted", http.StatusAccepted, summary, sanitizedHeaders, "", now); err != nil {
		return ReceiveResult{}, err
	}
	if err := admitTx.Commit(ctx); err != nil {
		return ReceiveResult{}, err
	}
	admitCommitted = true

	// Fast synchronous path: route into matching once_wait Routines and active
	// Task Subscriptions (preserving anti-bot-loop boundaries).
	var fast proactive.FastRouteOutcome
	if s.proactive != nil {
		fast, err = s.proactive.RouteEventFast(ctx, parsed.Event)
		if err != nil {
			_ = s.updateDeliveryOutcome(ctx, queries, deliveryID, "delivery_failed", http.StatusInternalServerError, "routing_error")
			return ReceiveResult{}, err
		}
		if fast.Revoked {
			_ = s.updateDeliveryOutcome(ctx, queries, deliveryID, "disabled", http.StatusForbidden, "webhook_disabled")
			return ReceiveResult{DeliveryID: deliveryID, Status: "disabled"}, ErrDisabled
		}
	}

	if fast.DeliveredTasks > 0 {
		matched := make([]string, 0, len(fast.RoutedTasks))
		for _, item := range fast.RoutedTasks {
			if item.Outcome == "routed" || item.Outcome == "resumed" || item.Outcome == "already_delivered" {
				matched = append(matched, item.TaskID)
			}
		}
		if err := s.updateDeliveryOutcome(ctx, queries, deliveryID, "routed_subscription", http.StatusAccepted, ""); err != nil {
			return ReceiveResult{}, err
		}
		result := ReceiveResult{
			DeliveryID:     deliveryID,
			Status:         "routed_subscription",
			EventType:      parsed.EventType,
			SubjectKey:     parsed.SubjectKey,
			MatchedTaskIDs: matched,
		}
		if len(fast.TriggeredOnceWaits) > 0 {
			result.TriggeredRoutineID = fast.TriggeredOnceWaits[0].RoutineID
		} else if len(fast.TriggeredEventListeners) > 0 {
			result.TriggeredRoutineID = fast.TriggeredEventListeners[0].RoutineID
		}
		return result, nil
	}

	if len(fast.TriggeredOnceWaits) > 0 {
		if err := s.updateDeliveryOutcome(ctx, queries, deliveryID, "routed_once_wait", http.StatusAccepted, ""); err != nil {
			return ReceiveResult{}, err
		}
		return ReceiveResult{
			DeliveryID:         deliveryID,
			Status:             "routed_once_wait",
			EventType:          parsed.EventType,
			SubjectKey:         parsed.SubjectKey,
			TriggeredRoutineID: fast.TriggeredOnceWaits[0].RoutineID,
			MessageID:          fast.TriggeredOnceWaits[0].MessageID,
		}, nil
	}

	if len(fast.TriggeredEventListeners) > 0 {
		if err := s.updateDeliveryOutcome(ctx, queries, deliveryID, "routed_event_listener", http.StatusAccepted, ""); err != nil {
			return ReceiveResult{}, err
		}
		return ReceiveResult{
			DeliveryID:         deliveryID,
			Status:             "routed_event_listener",
			EventType:          parsed.EventType,
			SubjectKey:         parsed.SubjectKey,
			TriggeredRoutineID: fast.TriggeredEventListeners[0].RoutineID,
			MessageID:          fast.TriggeredEventListeners[0].MessageID,
		}, nil
	}

	if fast.WatchPRSwallowed > 0 {
		if err := s.updateDeliveryOutcome(ctx, queries, deliveryID, "filtered_out", http.StatusAccepted, "watch_pr_swallowed"); err != nil {
			return ReceiveResult{}, err
		}
		return ReceiveResult{
			DeliveryID: deliveryID,
			Status:     "filtered_out",
			EventType:  parsed.EventType,
			SubjectKey: parsed.SubjectKey,
		}, nil
	}

	if fast.SkippedNonHumanEnded > 0 {
		if err := s.updateDeliveryOutcome(ctx, queries, deliveryID, "filtered_out", http.StatusAccepted, "subscription_skipped_non_human_ended"); err != nil {
			return ReceiveResult{}, err
		}
		return ReceiveResult{
			DeliveryID: deliveryID,
			Status:     "filtered_out",
			EventType:  parsed.EventType,
			SubjectKey: parsed.SubjectKey,
		}, nil
	}

	if fast.SkippedEventListeners > 0 {
		if err := s.updateDeliveryOutcome(ctx, queries, deliveryID, "filtered_out", http.StatusAccepted, "event_listener_skipped_overlap"); err != nil {
			return ReceiveResult{}, err
		}
		return ReceiveResult{
			DeliveryID: deliveryID,
			Status:     "filtered_out",
			EventType:  parsed.EventType,
			SubjectKey: parsed.SubjectKey,
		}, nil
	}

	// Explicit target Room wake path: post a fenced untrusted webhook message
	// authored by the owner into TargetRoomID, mentioning TargetAgentID when set.
	if ep.TargetRoomID != nil && strings.TrimSpace(*ep.TargetRoomID) != "" {
		msgID, err := s.deliverToTargetRoom(ctx, ep, deliveryID, parsed)
		if err != nil {
			_ = s.updateDeliveryOutcome(ctx, queries, deliveryID, "delivery_failed", http.StatusInternalServerError, "room_delivery_failed")
			return ReceiveResult{}, err
		}
		return ReceiveResult{
			DeliveryID: deliveryID,
			Status:     "routed_room",
			EventType:  parsed.EventType,
			SubjectKey: parsed.SubjectKey,
			MessageID:  msgID,
		}, nil
	}

	// Default path: enqueue into the proactive River event pipeline inside the
	// same transaction that finalizes the delivery outcome.
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		_ = s.updateDeliveryOutcome(ctx, queries, deliveryID, "delivery_failed", http.StatusInternalServerError, "proactive_enqueue_failed")
		return ReceiveResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	txQueries := store.New(tx)
	if err := proactive.EnqueueEventTx(ctx, tx, parsed.Event); err != nil {
		_ = s.updateDeliveryOutcome(ctx, queries, deliveryID, "delivery_failed", http.StatusInternalServerError, "proactive_enqueue_failed")
		return ReceiveResult{}, err
	}
	if err := s.updateDeliveryOutcome(ctx, txQueries, deliveryID, "routed_proactive", http.StatusAccepted, ""); err != nil {
		return ReceiveResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		_ = s.updateDeliveryOutcome(ctx, queries, deliveryID, "delivery_failed", http.StatusInternalServerError, "proactive_enqueue_failed")
		return ReceiveResult{}, err
	}
	return ReceiveResult{
		DeliveryID: deliveryID,
		Status:     "routed_proactive",
		EventType:  parsed.EventType,
		SubjectKey: parsed.SubjectKey,
	}, nil
}

func (s *Service) deliverToTargetRoom(ctx context.Context, ep Endpoint, deliveryID string, parsed parsedWebhook) (string, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	if _, err := queries.ValidateWebhookTargetRoom(ctx, store.ValidateWebhookTargetRoomParams{
		RoomID:       *ep.TargetRoomID,
		TenantID:     ep.TenantID,
		OwnerActorID: ep.OwnerActorID,
	}); err != nil {
		return "", err
	}
	author, err := queries.GetActor(ctx, store.GetActorParams{ID: ep.OwnerActorID, TenantID: ep.TenantID})
	if err != nil {
		return "", err
	}
	segments := []messagecreation.Segment{}
	kind := "conversation"
	if ep.TargetAgentID != nil && strings.TrimSpace(*ep.TargetAgentID) != "" {
		targetAgentID := strings.TrimSpace(*ep.TargetAgentID)
		if _, memberErr := queries.ValidateWebhookTargetAgent(ctx, store.ValidateWebhookTargetAgentParams{
			AgentActorID: targetAgentID,
			TenantID:     ep.TenantID,
			RoomID:       pgtype.Text{String: *ep.TargetRoomID, Valid: true},
		}); memberErr != nil {
			return "", memberErr
		}
		agent, agentErr := queries.GetActor(ctx, store.GetActorParams{ID: targetAgentID, TenantID: ep.TenantID})
		if agentErr != nil || agent.Kind != "agent" {
			return "", ErrInvalid
		}
		segments = append(segments,
			messagecreation.Segment{Type: "reference", Content: "@" + agent.DisplayName, Target: agent.ID, TargetType: "agent"},
			messagecreation.Segment{Type: "text", Content: " [Inbound webhook event]\n" + parsed.Event.Summary},
		)
		kind = "agent_runtime"
	}
	if len(segments) == 0 {
		segments = []messagecreation.Segment{
			{Type: "text", Content: "[Inbound webhook event]\n" + parsed.Event.Summary},
		}
	}
	content, err := messagecreation.Normalize(segments)
	if err != nil {
		return "", err
	}
	created, err := messagecreation.Create(ctx, queries, messagecreation.Draft{
		TenantID:        ep.TenantID,
		RoomID:          *ep.TargetRoomID,
		Author:          author,
		Content:         content,
		Kind:            kind,
		DeliveryMode:    "queue",
		ExternalTrigger: true,
	})
	if err != nil {
		return "", err
	}
	if err := s.updateDeliveryOutcome(ctx, queries, deliveryID, "routed_room", http.StatusAccepted, ""); err != nil {
		return "", err
	}
	if err := tx.Commit(ctx); err != nil {
		return "", err
	}
	return created.Message.ID, nil
}

func (s *Service) updateDeliveryOutcome(
	ctx context.Context,
	queries *store.Queries,
	deliveryID, status string,
	httpStatus int,
	errorCode string,
) error {
	return queries.UpdateWebhookDeliveryOutcome(ctx, store.UpdateWebhookDeliveryOutcomeParams{
		ID:         deliveryID,
		Status:     status,
		HttpStatus: int32(httpStatus),
		ErrorCode:  truncateString(errorCode, 128),
	})
}

func (s *Service) recordDelivery(
	ctx context.Context,
	queries *store.Queries,
	ep Endpoint,
	deliveryID, eventType, subjectKey, dedupeKey, status string,
	httpStatus int,
	summary map[string]any,
	sanitizedHeaders map[string]string,
	errorCode string,
	receivedAt time.Time,
) error {
	if summary == nil {
		summary = map[string]any{}
	} else {
		summary = sanitizeWebhookJSONMap(summary)
	}
	encoded, err := json.Marshal(summary)
	if err != nil {
		encoded = []byte("{}")
	}
	encodedHeaders := []byte("{}")
	if safeHeaders := SanitizeWebhookHeaderMap(sanitizedHeaders); len(safeHeaders) > 0 {
		if rawHdrs, hdrErr := json.Marshal(safeHeaders); hdrErr == nil {
			encodedHeaders = rawHdrs
		}
	}
	_, err = queries.InsertWebhookDelivery(ctx, store.InsertWebhookDeliveryParams{
		ID:               deliveryID,
		WebhookID:        ep.ID,
		TenantID:         ep.TenantID,
		OwnerActorID:     ep.OwnerActorID,
		Adapter:          string(ep.Adapter),
		EventType:        truncateString(sanitizeWebhookString(eventType), 200),
		SubjectKey:       truncateString(sanitizeWebhookString(subjectKey), 512),
		DedupeKey:        truncateString(sanitizeWebhookString(dedupeKey), 256),
		Status:           status,
		HttpStatus:       int32(httpStatus),
		PayloadSummary:   encoded,
		SanitizedHeaders: encodedHeaders,
		ErrorCode:        truncateString(sanitizeWebhookString(errorCode), 128),
		ReceivedAt:       pgtype.Timestamptz{Time: receivedAt.UTC(), Valid: true},
	})
	return err
}

func validateTargets(ctx context.Context, queries *store.Queries, auth Authority, roomID, agentID *string) (pgtype.Text, pgtype.Text, error) {
	var outRoom, outAgent pgtype.Text
	if roomID != nil && strings.TrimSpace(*roomID) != "" {
		trimmed := strings.TrimSpace(*roomID)
		if !utf8.ValidString(trimmed) || strings.ContainsRune(trimmed, 0) {
			return pgtype.Text{}, pgtype.Text{}, ErrInvalid
		}
		if _, err := queries.ValidateWebhookTargetRoom(ctx, store.ValidateWebhookTargetRoomParams{
			RoomID:       trimmed,
			TenantID:     auth.TenantID,
			OwnerActorID: auth.OwnerActorID,
		}); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return pgtype.Text{}, pgtype.Text{}, ErrInvalid
			}
			return pgtype.Text{}, pgtype.Text{}, err
		}
		outRoom = pgtype.Text{String: trimmed, Valid: true}
	}
	if agentID != nil && strings.TrimSpace(*agentID) != "" {
		trimmed := strings.TrimSpace(*agentID)
		if !utf8.ValidString(trimmed) || strings.ContainsRune(trimmed, 0) {
			return pgtype.Text{}, pgtype.Text{}, ErrInvalid
		}
		if _, err := queries.ValidateWebhookTargetAgent(ctx, store.ValidateWebhookTargetAgentParams{
			AgentActorID: trimmed,
			TenantID:     auth.TenantID,
			RoomID:       outRoom,
		}); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return pgtype.Text{}, pgtype.Text{}, ErrInvalid
			}
			return pgtype.Text{}, pgtype.Text{}, err
		}
		outAgent = pgtype.Text{String: trimmed, Valid: true}
	}
	return outRoom, outAgent, nil
}

func normalizeEndpointName(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || !utf8.ValidString(trimmed) || utf8.RuneCountInString(trimmed) > MaxNameRunes ||
		strings.IndexFunc(trimmed, unicode.IsControl) >= 0 {
		return "", ErrInvalid
	}
	return trimmed, nil
}

func generateWebhookSecret() (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return "whsec_" + base64.StdEncoding.EncodeToString(raw), nil
}

func clampListLimit(limit int) int {
	if limit <= 0 {
		return DefaultListLimit
	}
	if limit > MaxListLimit {
		return MaxListLimit
	}
	return limit
}

func endpointFromStore(row store.WebhookEndpoint) (Endpoint, error) {
	var filters FilterConfig
	if len(row.FiltersJson) > 0 {
		if err := json.Unmarshal(row.FiltersJson, &filters); err != nil {
			return Endpoint{}, err
		}
	}
	ep := Endpoint{
		ID:               row.ID,
		TenantID:         row.TenantID,
		OwnerActorID:     row.OwnerActorID,
		Name:             row.Name,
		Adapter:          Adapter(row.Adapter),
		SecretEpoch:      row.SecretEpoch,
		Filters:          filters,
		RateLimitPerHour: int(row.RateLimitPerHour),
		Enabled:          row.Enabled,
		Managed:          row.Managed,
		CreatedByActorID: row.CreatedByActorID,
		CreatedAt:        row.CreatedAt.Time.UTC(),
		UpdatedAt:        row.UpdatedAt.Time.UTC(),
	}
	if row.TargetRoomID.Valid {
		v := row.TargetRoomID.String
		ep.TargetRoomID = &v
	}
	if row.TargetAgentID.Valid {
		v := row.TargetAgentID.String
		ep.TargetAgentID = &v
	}
	return ep, nil
}

func deliveryFromStore(row store.WebhookDelivery) Delivery {
	summary := map[string]any{}
	if len(row.PayloadSummary) > 0 {
		_ = json.Unmarshal(row.PayloadSummary, &summary)
	}
	var rawHeaders map[string]string
	if len(row.SanitizedHeaders) > 0 {
		_ = json.Unmarshal(row.SanitizedHeaders, &rawHeaders)
	}
	return Delivery{
		ID:               row.ID,
		WebhookID:        row.WebhookID,
		Adapter:          Adapter(row.Adapter),
		EventType:        row.EventType,
		SubjectKey:       row.SubjectKey,
		Status:           row.Status,
		HTTPStatus:       int(row.HttpStatus),
		PayloadSummary:   summary,
		SanitizedHeaders: SanitizeWebhookHeaderMap(rawHeaders),
		ErrorCode:        row.ErrorCode,
		ReceivedAt:       row.ReceivedAt.Time.UTC(),
	}
}

func truncateString(s string, maxLen int) string {
	trimmed := strings.TrimSpace(s)
	if maxLen <= 0 {
		return ""
	}
	if utf8.RuneCountInString(trimmed) <= maxLen {
		return trimmed
	}
	return string([]rune(trimmed)[:maxLen])
}
