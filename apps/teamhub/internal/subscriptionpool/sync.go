package subscriptionpool

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	defaultSyncHTTPTimeout = 10 * time.Second
	maxSyncBodyBytes       = 256 * 1024
	// maxLastErrorRunes matches PostgreSQL CHECK (length(last_error) <= 500)
	// in local_computer_subscription_accounts so long provider error bodies
	// never abort telemetry reconciliation transactions.
	maxLastErrorRunes = 500
)

// ProfileConfigSnapshot carries the authoritative profile configuration fields
// pushed from TeamHub to the owning Local Computer Daemon without exposing raw
// host credential files.
type ProfileConfigSnapshot struct {
	ID        string `json:"id"`
	Runtime   string `json:"runtime"`
	Label     string `json:"label"`
	HomeDir   string `json:"home_dir,omitempty"`
	ConfigRef string `json:"config_ref,omitempty"`
	Priority  int    `json:"priority"`
	Enabled   bool   `json:"enabled"`
}

// ConfigSyncEvent describes one authoritative TeamHub -> Daemon profile config
// synchronization push for a single Local Computer.
type ConfigSyncEvent struct {
	TenantID        string                  `json:"tenant_id"`
	OwnerActorID    string                  `json:"owner_actor_id"`
	ComputerID      string                  `json:"computer_id"`
	Profiles        []ProfileConfigSnapshot `json:"profiles"`
	ResetProfileIDs []string                `json:"reset_profile_ids,omitempty"`
}

// ProfileRuntimeTelemetry captures Daemon-observed runtime health, cooldown,
// and cumulative usage counters for one subscription account profile.
type ProfileRuntimeTelemetry struct {
	ID              string
	Runtime         string
	Status          string
	CooldownUntil   *time.Time
	BucketCooldowns map[string]time.Time
	LastError       string
	InputTokens     int64
	OutputTokens    int64
	CacheReadTokens int64
	Requests        int64
	WindowResetAt   *time.Time
	UsageUpdatedAt  *time.Time
	ObservedAt      *time.Time
}

// SyncPusher delivers a TeamHub -> Daemon config synchronization event and
// optionally returns the Daemon's reconciled runtime telemetry snapshot.
type SyncPusher func(ctx context.Context, event ConfigSyncEvent) ([]ProfileRuntimeTelemetry, error)

// AuthoritativePoolSnapshot is the authoritative profile snapshot served to
// Node Services when a Local Computer reconnects for full reconciliation.
type AuthoritativePoolSnapshot struct {
	TenantID     string                  `json:"tenant_id"`
	OwnerActorID string                  `json:"owner_actor_id"`
	ComputerID   string                  `json:"computer_id"`
	Profiles     []ProfileConfigSnapshot `json:"profiles"`
}

// ReconcileTelemetryResult summarizes one Daemon -> TeamHub telemetry update.
type ReconcileTelemetryResult struct {
	Updated           int
	RecoveredRuntimes []string
}

// SetSyncPusher registers the TeamHub -> Daemon push sync callback invoked
// after mutations commit to PostgreSQL.
func (s *Service) SetSyncPusher(fn SyncPusher) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.syncPusher = fn
	s.mu.Unlock()
}

func (s *Service) getSyncPusher() SyncPusher {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	fn := s.syncPusher
	s.mu.RUnlock()
	return fn
}

// SetLogger overrides the logger used for sync diagnostics.
func (s *Service) SetLogger(logger *slog.Logger) {
	if s == nil || logger == nil {
		return
	}
	s.mu.Lock()
	s.logger = logger
	s.mu.Unlock()
}

func (s *Service) log() *slog.Logger {
	if s != nil {
		s.mu.RLock()
		logger := s.logger
		s.mu.RUnlock()
		if logger != nil {
			return logger
		}
	}
	return slog.Default()
}

// AuthoritativePool loads the Computer's authoritative owner scope and full
// subscription profile configuration snapshot for reconnect reconciliation.
func (s *Service) AuthoritativePool(ctx context.Context, computerID string) (AuthoritativePoolSnapshot, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(computerID) == "" {
		return AuthoritativePoolSnapshot{}, ErrInvalid
	}
	computerID = strings.TrimSpace(computerID)
	var ownerTenantID, ownerActorID, status string
	var removedAt pgtype.Timestamptz
	err := s.pool.QueryRow(
		ctx,
		`SELECT owner_tenant_id, owner_actor_id, status, removed_at FROM local_computers WHERE computer_id=$1::text`,
		computerID,
	).Scan(&ownerTenantID, &ownerActorID, &status, &removedAt)
	if errors.Is(err, pgx.ErrNoRows) || removedAt.Valid || status == "removed" {
		return AuthoritativePoolSnapshot{}, ErrNotFound
	}
	if err != nil {
		return AuthoritativePoolSnapshot{}, err
	}

	rows, err := store.New(s.pool).ListLocalComputerSubscriptionAccounts(ctx, store.ListLocalComputerSubscriptionAccountsParams{
		ComputerID:    computerID,
		RuntimeFilter: "",
	})
	if err != nil {
		return AuthoritativePoolSnapshot{}, err
	}
	profiles := make([]ProfileConfigSnapshot, 0, len(rows))
	for _, row := range rows {
		if row.TenantID != ownerTenantID || row.OwnerActorID != ownerActorID {
			continue
		}
		profiles = append(profiles, configSnapshotFromRow(row))
	}
	return AuthoritativePoolSnapshot{
		TenantID:     ownerTenantID,
		OwnerActorID: ownerActorID,
		ComputerID:   computerID,
		Profiles:     profiles,
	}, nil
}

// ReconcileRuntimeTelemetry applies Daemon-observed runtime health, cooldown,
// and cumulative usage counters to local_computer_subscription_accounts while
// strictly enforcing Computer tenant/owner ownership and TeamHub config
// authority (profile existence, disabled state, and newer manual cooldown resets).
func (s *Service) ReconcileRuntimeTelemetry(
	ctx context.Context,
	tenantID, ownerActorID, computerID string,
	observedAt *time.Time,
	profiles []ProfileRuntimeTelemetry,
) (ReconcileTelemetryResult, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(ownerActorID) == "" || strings.TrimSpace(computerID) == "" {
		return ReconcileTelemetryResult{}, ErrInvalid
	}
	tenantID = strings.TrimSpace(tenantID)
	ownerActorID = strings.TrimSpace(ownerActorID)
	computerID = strings.TrimSpace(computerID)

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ReconcileTelemetryResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := lockComputerPoolTx(ctx, tx, computerID); err != nil {
		return ReconcileTelemetryResult{}, err
	}

	var actualTenantID, actualOwnerActorID, computerStatus string
	var removedAt pgtype.Timestamptz
	err = tx.QueryRow(
		ctx,
		`SELECT owner_tenant_id, owner_actor_id, status, removed_at FROM local_computers WHERE computer_id=$1::text`,
		computerID,
	).Scan(&actualTenantID, &actualOwnerActorID, &computerStatus, &removedAt)
	if errors.Is(err, pgx.ErrNoRows) || removedAt.Valid || computerStatus == "removed" {
		return ReconcileTelemetryResult{}, ErrNotFound
	}
	if err != nil {
		return ReconcileTelemetryResult{}, err
	}
	if actualTenantID != tenantID || actualOwnerActorID != ownerActorID {
		return ReconcileTelemetryResult{}, ErrForbidden
	}

	now := s.currentTime()
	rows, err := store.New(tx).ListLocalComputerSubscriptionAccounts(ctx, store.ListLocalComputerSubscriptionAccountsParams{
		ComputerID:    computerID,
		RuntimeFilter: "",
	})
	if err != nil {
		return ReconcileTelemetryResult{}, err
	}
	existingByID := make(map[string]store.LocalComputerSubscriptionAccount, len(rows))
	for _, row := range rows {
		if row.TenantID == tenantID && row.OwnerActorID == ownerActorID {
			existingByID[row.ID] = row
		}
	}

	updatedCount := 0
	recoveredSet := make(map[string]struct{})
	canonicalProfiles := dedupeAndSortTelemetry(profiles)
	for _, reported := range canonicalProfiles {
		existing, ok := existingByID[reported.ID]
		if !ok {
			// TeamHub owns profile existence; ignore profiles deleted in TeamHub.
			continue
		}
		reportedRuntime, err := NormalizeRuntime(reported.Runtime)
		if err != nil || reportedRuntime != existing.Runtime {
			continue
		}

		merged := reconcileProfileTelemetryState(existing, reported, observedAt, now)
		if !merged.changed {
			continue
		}
		tag, err := tx.Exec(
			ctx,
			`UPDATE local_computer_subscription_accounts
			 SET status=$1::text,
			     cooldown_until=$2::timestamptz,
			     bucket_cooldowns=$3::jsonb,
			     last_error=$4::text,
			     input_tokens=GREATEST(input_tokens, $5::bigint),
			     output_tokens=GREATEST(output_tokens, $6::bigint),
			     cache_read_tokens=GREATEST(cache_read_tokens, $7::bigint),
			     requests_count=GREATEST(requests_count, $8::bigint),
			     window_reset_at=$9::timestamptz,
			     usage_updated_at=$10::timestamptz,
			     updated_at=clock_timestamp()
			 WHERE id=$11::text
			   AND computer_id=$12::text
			   AND tenant_id=$13::text
			   AND owner_actor_id=$14::text`,
			merged.status,
			merged.cooldownUntil,
			merged.bucketCooldownsJSON,
			merged.lastError,
			merged.inputTokens,
			merged.outputTokens,
			merged.cacheReadTokens,
			merged.requestsCount,
			merged.windowResetAt,
			merged.usageUpdatedAt,
			existing.ID,
			computerID,
			tenantID,
			ownerActorID,
		)
		if err != nil {
			return ReconcileTelemetryResult{}, err
		}
		if tag.RowsAffected() > 0 {
			updatedCount++
			if merged.recoveredToReady {
				recoveredSet[existing.Runtime] = struct{}{}
			}
		}
	}

	if updatedCount > 0 {
		s.invalidateBestEffortInTx(ctx, tx, "subscription_pool.invalidate_computers_failed", computerID, realtime.Invalidation{
			TenantID: tenantID,
			Resource: realtime.InvalidateComputers,
			ID:       tenantID,
		})
		s.invalidateBestEffortInTx(ctx, tx, "subscription_pool.invalidate_local_models_failed", computerID, realtime.Invalidation{
			TenantID: tenantID,
			Resource: realtime.InvalidateLocalModels,
			ID:       computerID,
		})
	}

	if err := tx.Commit(ctx); err != nil {
		return ReconcileTelemetryResult{}, err
	}

	recovered := make([]string, 0, len(recoveredSet))
	for runtimeName := range recoveredSet {
		recovered = append(recovered, runtimeName)
	}
	slices.Sort(recovered)
	for _, runtimeName := range recovered {
		s.notifyAccountReady(ctx, tenantID, runtimeName)
	}
	return ReconcileTelemetryResult{
		Updated:           updatedCount,
		RecoveredRuntimes: recovered,
	}, nil
}

func (s *Service) invalidateBestEffortInTx(
	ctx context.Context,
	tx pgx.Tx,
	warnEvent, computerID string,
	hint realtime.Invalidation,
) {
	subTx, err := tx.Begin(ctx)
	if err != nil {
		s.log().Warn(warnEvent, "tenant_id", hint.TenantID, "computer_id", computerID, "error", err)
		return
	}
	if err := realtime.Invalidate(ctx, store.New(subTx), hint); err != nil {
		_ = subTx.Rollback(ctx)
		s.log().Warn(warnEvent, "tenant_id", hint.TenantID, "computer_id", computerID, "error", err)
		return
	}
	if err := subTx.Commit(ctx); err != nil {
		s.log().Warn(warnEvent, "tenant_id", hint.TenantID, "computer_id", computerID, "error", err)
	}
}

// dedupeAndSortTelemetry deduplicates profiles by trimmed ID (keeping the
// newest status observation while monotonically folding token/request counters)
// and sorts by ID ascending so multi-row updates acquire locks deterministically.
func dedupeAndSortTelemetry(profiles []ProfileRuntimeTelemetry) []ProfileRuntimeTelemetry {
	if len(profiles) == 0 {
		return nil
	}
	byID := make(map[string]ProfileRuntimeTelemetry, len(profiles))
	for _, item := range profiles {
		id := strings.TrimSpace(item.ID)
		if id == "" {
			continue
		}
		item.ID = id
		prev, exists := byID[id]
		if !exists {
			byID[id] = item
			continue
		}
		merged := mergeDuplicateTelemetry(prev, item)
		byID[id] = merged
	}
	out := make([]ProfileRuntimeTelemetry, 0, len(byID))
	for _, item := range byID {
		out = append(out, item)
	}
	slices.SortFunc(out, func(a, b ProfileRuntimeTelemetry) int {
		return strings.Compare(a.ID, b.ID)
	})
	return out
}

func mergeDuplicateTelemetry(prev, next ProfileRuntimeTelemetry) ProfileRuntimeTelemetry {
	preferNext := true
	if prev.ObservedAt != nil && next.ObservedAt != nil && next.ObservedAt.UTC().Before(prev.ObservedAt.UTC()) {
		preferNext = false
	} else if prev.ObservedAt != nil && next.ObservedAt == nil {
		preferNext = false
	}
	winner, other := next, prev
	if !preferNext {
		winner, other = prev, next
	}
	winner.InputTokens = maxInt64(maxInt64(0, winner.InputTokens), maxInt64(0, other.InputTokens))
	winner.OutputTokens = maxInt64(maxInt64(0, winner.OutputTokens), maxInt64(0, other.OutputTokens))
	winner.CacheReadTokens = maxInt64(maxInt64(0, winner.CacheReadTokens), maxInt64(0, other.CacheReadTokens))
	winner.Requests = maxInt64(maxInt64(0, winner.Requests), maxInt64(0, other.Requests))
	if other.UsageUpdatedAt != nil && (winner.UsageUpdatedAt == nil || other.UsageUpdatedAt.UTC().After(winner.UsageUpdatedAt.UTC())) {
		ts := other.UsageUpdatedAt.UTC()
		winner.UsageUpdatedAt = &ts
	}
	if winner.WindowResetAt == nil && other.WindowResetAt != nil {
		ts := other.WindowResetAt.UTC()
		winner.WindowResetAt = &ts
	}
	return winner
}

type mergedTelemetryState struct {
	status              string
	cooldownUntil       pgtype.Timestamptz
	bucketCooldownsJSON []byte
	lastError           string
	inputTokens         int64
	outputTokens        int64
	cacheReadTokens     int64
	requestsCount       int64
	windowResetAt       pgtype.Timestamptz
	usageUpdatedAt      pgtype.Timestamptz
	changed             bool
	recoveredToReady    bool
}

func reconcileProfileTelemetryState(
	existing store.LocalComputerSubscriptionAccount,
	reported ProfileRuntimeTelemetry,
	envelopeObservedAt *time.Time,
	now time.Time,
) mergedTelemetryState {
	status := existing.Status
	cooldown := existing.CooldownUntil
	lastError := existing.LastError
	storedExistingBuckets := parseStoredBucketCooldownsJSON(existing.BucketCooldowns)
	existingBuckets := filterFutureBucketCooldowns(storedExistingBuckets, now)
	buckets := existingBuckets

	reportedStatus := normalizeTelemetryStatus(reported.Status)
	reportTime := reported.ObservedAt
	if reportTime == nil {
		reportTime = envelopeObservedAt
	}

	if !existing.Enabled {
		// TeamHub owns disabled state: Daemon telemetry never re-enables a profile.
		status = StatusDisabled
		cooldown = pgtype.Timestamptz{}
		buckets = nil
	} else if reportedStatus != "" && reportedStatus != StatusDisabled {
		// Preserve a manual cooldown reset in TeamHub when TeamHub's update
		// timestamp is strictly newer than the Daemon's stale failure observation.
		reportedActiveBuckets := filterFutureBucketCooldowns(reported.BucketCooldowns, now)
		keepManualReset := existing.Status == StatusReady &&
			len(existingBuckets) == 0 &&
			(reportedStatus == StatusRateLimited || reportedStatus == StatusAuthExpired || len(reportedActiveBuckets) > 0) &&
			reportTime != nil &&
			existing.UpdatedAt.Valid &&
			existing.UpdatedAt.Time.After(reportTime.UTC())

		if !keepManualReset {
			buckets = reportedActiveBuckets
			switch reportedStatus {
			case StatusAuthExpired:
				status = StatusAuthExpired
				cooldown = pgtype.Timestamptz{}
				buckets = nil
				lastError = truncateLastError(reported.LastError)
			case StatusRateLimited, StatusReady:
				// Reconcile status and cooldown_until against active future
				// bucket cooldowns so clock skew between Daemon and TeamHub
				// cannot leave a profile as "ready" with an active "all" bucket
				// or with both primary Antigravity buckets cooling down.
				allUntil, hasAll := buckets["all"]
				geminiUntil, hasGemini := buckets["gemini"]
				threePUntil, has3P := buckets["3p"]
				switch {
				case hasAll:
					status = StatusRateLimited
					effectiveUntil := allUntil.UTC()
					if reportedStatus == StatusRateLimited && reported.CooldownUntil != nil && reported.CooldownUntil.UTC().After(effectiveUntil) {
						effectiveUntil = reported.CooldownUntil.UTC()
					}
					cooldown = pgtype.Timestamptz{Time: effectiveUntil, Valid: true}
					lastError = truncateLastError(reported.LastError)
				case hasGemini && has3P:
					earliest := geminiUntil.UTC()
					if threePUntil.Before(earliest) {
						earliest = threePUntil.UTC()
					}
					status = StatusRateLimited
					cooldown = pgtype.Timestamptz{Time: earliest, Valid: true}
					lastError = truncateLastError(reported.LastError)
				case len(buckets) > 0:
					status = StatusReady
					cooldown = pgtype.Timestamptz{}
					lastError = truncateLastError(reported.LastError)
				case reportedStatus == StatusRateLimited:
					if reported.CooldownUntil != nil && !reported.CooldownUntil.UTC().After(now) {
						status = StatusReady
						cooldown = pgtype.Timestamptz{}
						lastError = ""
					} else {
						status = StatusRateLimited
						if reported.CooldownUntil != nil {
							cooldown = pgtype.Timestamptz{Time: reported.CooldownUntil.UTC(), Valid: true}
						} else {
							cooldown = pgtype.Timestamptz{}
						}
						lastError = truncateLastError(reported.LastError)
					}
				default:
					status = StatusReady
					cooldown = pgtype.Timestamptz{}
					lastError = ""
				}
			}
		}
	}

	inputTokens := maxInt64(existing.InputTokens, maxInt64(0, reported.InputTokens))
	outputTokens := maxInt64(existing.OutputTokens, maxInt64(0, reported.OutputTokens))
	cacheReadTokens := maxInt64(existing.CacheReadTokens, maxInt64(0, reported.CacheReadTokens))
	requestsCount := maxInt64(existing.RequestsCount, maxInt64(0, reported.Requests))

	windowResetAt := existing.WindowResetAt
	if reported.WindowResetAt != nil {
		windowResetAt = pgtype.Timestamptz{Time: reported.WindowResetAt.UTC(), Valid: true}
	} else if status == StatusRateLimited && cooldown.Valid {
		windowResetAt = cooldown
	}

	usageUpdatedAt := existing.UsageUpdatedAt
	if reported.UsageUpdatedAt != nil && (!usageUpdatedAt.Valid || reported.UsageUpdatedAt.UTC().After(usageUpdatedAt.Time)) {
		usageUpdatedAt = pgtype.Timestamptz{Time: reported.UsageUpdatedAt.UTC(), Valid: true}
	} else if inputTokens > existing.InputTokens ||
		outputTokens > existing.OutputTokens ||
		cacheReadTokens > existing.CacheReadTokens ||
		requestsCount > existing.RequestsCount {
		usageUpdatedAt = pgtype.Timestamptz{Time: now, Valid: true}
	}

	bucketsJSON := encodeBucketCooldownsJSON(buckets)
	changed := status != existing.Status ||
		!sameTimestamptz(cooldown, existing.CooldownUntil) ||
		!sameBucketCooldownMaps(buckets, storedExistingBuckets) ||
		lastError != existing.LastError ||
		inputTokens != existing.InputTokens ||
		outputTokens != existing.OutputTokens ||
		cacheReadTokens != existing.CacheReadTokens ||
		requestsCount != existing.RequestsCount ||
		!sameTimestamptz(windowResetAt, existing.WindowResetAt) ||
		!sameTimestamptz(usageUpdatedAt, existing.UsageUpdatedAt)

	bucketRecovered := false
	for bucket := range storedExistingBuckets {
		if _, stillCooling := buckets[bucket]; !stillCooling {
			bucketRecovered = true
			break
		}
	}
	recoveredToReady := existing.Enabled &&
		status == StatusReady &&
		(existing.Status != StatusReady || bucketRecovered)

	return mergedTelemetryState{
		status:              status,
		cooldownUntil:       cooldown,
		bucketCooldownsJSON: bucketsJSON,
		lastError:           lastError,
		inputTokens:         inputTokens,
		outputTokens:        outputTokens,
		cacheReadTokens:     cacheReadTokens,
		requestsCount:       requestsCount,
		windowResetAt:       windowResetAt,
		usageUpdatedAt:      usageUpdatedAt,
		changed:             changed,
		recoveredToReady:    recoveredToReady,
	}
}

func (s *Service) pushConfigToDaemon(
	ctx context.Context,
	tenantID, ownerActorID, computerID string,
	resetProfileIDs []string,
) {
	syncPusher := s.getSyncPusher()
	if s == nil || syncPusher == nil || tenantID == "" || ownerActorID == "" || computerID == "" {
		return
	}
	rows, err := store.New(s.pool).ListLocalComputerSubscriptionAccounts(ctx, store.ListLocalComputerSubscriptionAccountsParams{
		ComputerID:    computerID,
		RuntimeFilter: "",
	})
	if err != nil {
		s.log().Warn("subscription_pool.push_list_failed", "computer_id", computerID, "error", err)
		return
	}
	profiles := make([]ProfileConfigSnapshot, 0, len(rows))
	for _, row := range rows {
		if row.TenantID != tenantID || row.OwnerActorID != ownerActorID {
			continue
		}
		profiles = append(profiles, configSnapshotFromRow(row))
	}
	pushCtx, cancel := context.WithTimeout(ctx, defaultSyncHTTPTimeout)
	defer cancel()
	reconciled, err := syncPusher(pushCtx, ConfigSyncEvent{
		TenantID:        tenantID,
		OwnerActorID:    ownerActorID,
		ComputerID:      computerID,
		Profiles:        profiles,
		ResetProfileIDs: resetProfileIDs,
	})
	if err != nil {
		s.log().Warn("subscription_pool.push_failed", "tenant_id", tenantID, "computer_id", computerID, "error", err)
		return
	}
	if len(reconciled) > 0 {
		now := s.currentTime()
		if _, recErr := s.ReconcileRuntimeTelemetry(ctx, tenantID, ownerActorID, computerID, &now, reconciled); recErr != nil {
			s.log().Warn("subscription_pool.push_reconcile_failed", "tenant_id", tenantID, "computer_id", computerID, "error", recErr)
		}
	}
}

type nodeServicesSyncRequest struct {
	Profiles        []ProfileConfigSnapshot `json:"profiles"`
	ResetProfileIDs []string                `json:"reset_profile_ids,omitempty"`
}

type wireProfileUsage struct {
	InputTokens     int64  `json:"input_tokens"`
	OutputTokens    int64  `json:"output_tokens"`
	CacheReadTokens int64  `json:"cache_read_tokens,omitempty"`
	Requests        int64  `json:"requests"`
	WindowResetAt   string `json:"window_reset_at,omitempty"`
	UpdatedAt       string `json:"updated_at,omitempty"`
}

type wireProfileRuntimeState struct {
	ID              string            `json:"id"`
	Runtime         string            `json:"runtime"`
	Status          string            `json:"status"`
	CooldownUntil   string            `json:"cooldown_until,omitempty"`
	BucketCooldowns map[string]string `json:"bucket_cooldowns,omitempty"`
	LastError       string            `json:"last_error,omitempty"`
	Usage           wireProfileUsage  `json:"usage"`
	UpdatedAt       string            `json:"updated_at,omitempty"`
}

type nodeServicesSyncResponse struct {
	Profiles []wireProfileRuntimeState `json:"profiles"`
}

type nodeServicesSyncErrorBody struct {
	Error struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

// NewHTTPPusher builds a SyncPusher that delivers TeamHub -> Daemon config
// snapshots through Node Services' internal subscription-accounts:sync route.
// Offline Computers (HTTP 503) and older Daemons below the rolling-upgrade
// capability floor (HTTP 409 SUBSCRIPTION_POOL_SYNC_UNSUPPORTED) degrade
// cleanly without failing the caller's TeamHub mutation.
func NewHTTPPusher(
	nodeServicesURL, internalToken string,
	httpClient *http.Client,
	logger *slog.Logger,
) SyncPusher {
	baseURL := strings.TrimRight(strings.TrimSpace(nodeServicesURL), "/")
	token := strings.TrimSpace(internalToken)
	if httpClient == nil {
		httpClient = &http.Client{Timeout: defaultSyncHTTPTimeout}
	}
	if logger == nil {
		logger = slog.Default()
	}
	return func(ctx context.Context, event ConfigSyncEvent) ([]ProfileRuntimeTelemetry, error) {
		if baseURL == "" || token == "" {
			return nil, nil
		}
		profiles := event.Profiles
		if profiles == nil {
			profiles = []ProfileConfigSnapshot{}
		}
		payload, err := json.Marshal(nodeServicesSyncRequest{
			Profiles:        profiles,
			ResetProfileIDs: event.ResetProfileIDs,
		})
		if err != nil {
			return nil, fmt.Errorf("encode subscription pool sync request: %w", err)
		}

		endpoint := fmt.Sprintf(
			"%s/v1/tenants/%s/owners/%s/local-computers/%s/subscription-accounts:sync",
			baseURL,
			url.PathEscape(event.TenantID),
			url.PathEscape(event.OwnerActorID),
			url.PathEscape(event.ComputerID),
		)
		callCtx, cancel := context.WithTimeout(ctx, defaultSyncHTTPTimeout)
		defer cancel()

		req, err := http.NewRequestWithContext(callCtx, http.MethodPost, endpoint, bytes.NewReader(payload))
		if err != nil {
			return nil, fmt.Errorf("create subscription pool sync request: %w", err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")

		resp, err := httpClient.Do(req)
		if err != nil {
			return nil, fmt.Errorf("push subscription pool sync to node services: %w", err)
		}
		defer func() { _ = resp.Body.Close() }()

		rawBody, readErr := io.ReadAll(io.LimitReader(resp.Body, maxSyncBodyBytes+1))
		if readErr != nil {
			return nil, fmt.Errorf("read subscription pool sync response: %w", readErr)
		}
		if len(rawBody) > maxSyncBodyBytes {
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				return nil, fmt.Errorf("subscription pool sync response exceeded %d bytes", maxSyncBodyBytes)
			}
			rawBody = rawBody[:maxSyncBodyBytes]
		}
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			var parsed nodeServicesSyncResponse
			if err := json.Unmarshal(rawBody, &parsed); err != nil {
				return nil, fmt.Errorf("decode subscription pool sync response: %w", err)
			}
			return telemetryFromWire(parsed.Profiles), nil
		}

		var errBody nodeServicesSyncErrorBody
		_ = json.Unmarshal(rawBody, &errBody)
		code := strings.ToUpper(strings.TrimSpace(errBody.Error.Code))
		if resp.StatusCode == http.StatusServiceUnavailable ||
			code == "LOCAL_COMPUTER_OFFLINE" ||
			code == "SUBSCRIPTION_POOL_SYNC_UNSUPPORTED" {
			logger.Info(
				"subscription_pool.push_deferred",
				"computer_id", event.ComputerID,
				"status_code", resp.StatusCode,
				"code", code,
			)
			return nil, nil
		}
		msg := strings.TrimSpace(errBody.Error.Message)
		if msg == "" {
			msg = http.StatusText(resp.StatusCode)
		}
		return nil, fmt.Errorf("subscription pool sync failed (HTTP %d %s): %s", resp.StatusCode, code, msg)
	}
}

func configSnapshotFromRow(row store.LocalComputerSubscriptionAccount) ProfileConfigSnapshot {
	return ProfileConfigSnapshot{
		ID:        row.ID,
		Runtime:   row.Runtime,
		Label:     row.Label,
		HomeDir:   row.HomeDir,
		ConfigRef: row.ConfigRef,
		Priority:  int(row.Priority),
		Enabled:   row.Enabled,
	}
}

func telemetryFromWire(items []wireProfileRuntimeState) []ProfileRuntimeTelemetry {
	out := make([]ProfileRuntimeTelemetry, 0, len(items))
	for _, item := range items {
		entry := ProfileRuntimeTelemetry{
			ID:              item.ID,
			Runtime:         item.Runtime,
			Status:          item.Status,
			LastError:       item.LastError,
			InputTokens:     item.Usage.InputTokens,
			OutputTokens:    item.Usage.OutputTokens,
			CacheReadTokens: item.Usage.CacheReadTokens,
			Requests:        item.Usage.Requests,
		}
		if ts := parseOptionalRFC3339(item.CooldownUntil); ts != nil {
			entry.CooldownUntil = ts
		}
		if len(item.BucketCooldowns) > 0 {
			entry.BucketCooldowns = ParseBucketCooldownsStringMap(item.BucketCooldowns)
		}
		if ts := parseOptionalRFC3339(item.Usage.WindowResetAt); ts != nil {
			entry.WindowResetAt = ts
		}
		if ts := parseOptionalRFC3339(item.Usage.UpdatedAt); ts != nil {
			entry.UsageUpdatedAt = ts
		}
		if ts := parseOptionalRFC3339(item.UpdatedAt); ts != nil {
			entry.ObservedAt = ts
		}
		out = append(out, entry)
	}
	return out
}

func parseOptionalRFC3339(raw string) *time.Time {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	if ts, err := time.Parse(time.RFC3339Nano, trimmed); err == nil {
		u := ts.UTC()
		return &u
	}
	return nil
}

func normalizeTelemetryStatus(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case StatusReady:
		return StatusReady
	case StatusRateLimited:
		return StatusRateLimited
	case StatusAuthExpired:
		return StatusAuthExpired
	case StatusDisabled:
		return StatusDisabled
	default:
		return ""
	}
}

func truncateLastError(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if utf8.RuneCountInString(trimmed) <= maxLastErrorRunes {
		return trimmed
	}
	runes := []rune(trimmed)
	return string(runes[:maxLastErrorRunes])
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

func sameTimestamptz(a, b pgtype.Timestamptz) bool {
	if a.Valid != b.Valid {
		return false
	}
	if !a.Valid {
		return true
	}
	return a.Time.UTC().Equal(b.Time.UTC())
}

// ParseBucketCooldownsStringMap parses a wire string map of bucket -> RFC3339
// timestamps into normalized UTC times.
func ParseBucketCooldownsStringMap(raw map[string]string) map[string]time.Time {
	if len(raw) == 0 {
		return nil
	}
	out := make(map[string]time.Time, len(raw))
	for bucket, tsRaw := range raw {
		key := strings.ToLower(strings.TrimSpace(bucket))
		if key == "" {
			continue
		}
		if ts := parseOptionalRFC3339(tsRaw); ts != nil {
			out[key] = ts.UTC()
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func parseStoredBucketCooldownsJSON(raw []byte) map[string]time.Time {
	if len(raw) == 0 {
		return nil
	}
	var parsed map[string]string
	if err := json.Unmarshal(raw, &parsed); err != nil || len(parsed) == 0 {
		return nil
	}
	out := make(map[string]time.Time, len(parsed))
	for bucket, tsRaw := range parsed {
		key := strings.ToLower(strings.TrimSpace(bucket))
		if key == "" {
			continue
		}
		ts := parseOptionalRFC3339(tsRaw)
		if ts == nil {
			continue
		}
		out[key] = ts.UTC()
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func filterFutureBucketCooldowns(raw map[string]time.Time, now time.Time) map[string]time.Time {
	if len(raw) == 0 {
		return nil
	}
	out := make(map[string]time.Time, len(raw))
	for bucket, ts := range raw {
		key := strings.ToLower(strings.TrimSpace(bucket))
		if key == "" || !ts.After(now) {
			continue
		}
		out[key] = ts.UTC()
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func encodeBucketCooldownsJSON(buckets map[string]time.Time) []byte {
	if len(buckets) == 0 {
		return []byte("{}")
	}
	formatted := make(map[string]string, len(buckets))
	for bucket, ts := range buckets {
		if ts.IsZero() {
			continue
		}
		formatted[bucket] = ts.UTC().Format(time.RFC3339Nano)
	}
	if len(formatted) == 0 {
		return []byte("{}")
	}
	encoded, err := json.Marshal(formatted)
	if err != nil {
		return []byte("{}")
	}
	return encoded
}

func sameBucketCooldownMaps(a, b map[string]time.Time) bool {
	if len(a) != len(b) {
		return false
	}
	for k, va := range a {
		vb, ok := b[k]
		if !ok || !va.UTC().Equal(vb.UTC()) {
			return false
		}
	}
	return true
}
