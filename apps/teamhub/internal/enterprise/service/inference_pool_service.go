package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/audit"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/inferencepool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/inferencepool/quotamath"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
)

const (
	inferenceNodeAPIKeyAAD      = "api_key"
	inferenceTokenRandomBytes   = 32
	defaultInferenceUsageLimit  = 100
	maxInferenceUsageLimit      = 500
	defaultNodeWeight           = 100
	defaultNodeMaxConcurrency   = 16
	defaultQuotaMaxConcurrency  = 4
	maxInferenceTokenExpiryDays = 3650
	defaultQuotaHydrateTimeout  = 10 * time.Second
)

// PoolConfigCustomizer customizes newly created per-org inference pools
// (for example, injecting a test clock or DNS resolver).
type PoolConfigCustomizer func(cfg *inferencepool.Config)

// WriteInferencePoolError writes an OpenAI-compatible JSON error payload when
// err wraps an *inferencepool.PoolError, reporting whether it handled err.
func WriteInferencePoolError(w http.ResponseWriter, err error) bool {
	var poolErr *inferencepool.PoolError
	if !errors.As(err, &poolErr) {
		return false
	}
	inferencepool.WriteJSONError(w, poolErr)
	return true
}

type orgInferenceRuntime struct {
	orgID    string
	tenantID string
	pool     *inferencepool.Pool
	quotas   *persistedQuotaStore

	mu           sync.RWMutex
	quotaRecords []InferenceQuota
}

type persistedQuotaEntry struct {
	dayKey         string
	monthKey       string
	baseDailyReq   int64
	baseMonthlyReq int64
	baseDailyTok   int64
	baseMonthlyTok int64
}

// persistedQuotaStore synchronizes in-memory atomic reservations with
// persisted enterprise_inference_usage_daily counters per UTC day and month.
type persistedQuotaStore struct {
	repo         Repository
	orgID        string
	now          func() time.Time
	mem          *inferencepool.MemoryQuotaStore
	hydrateGroup singleflight.Group

	mu             sync.Mutex
	entries        map[string]persistedQuotaEntry
	lastPruneDay   string
	lastPruneMonth string
}

func newPersistedQuotaStore(repo Repository, orgID string, nowFn func() time.Time) *persistedQuotaStore {
	return &persistedQuotaStore{
		repo:    repo,
		orgID:   orgID,
		now:     nowFn,
		mem:     inferencepool.NewMemoryQuotaStore(nowFn),
		entries: make(map[string]persistedQuotaEntry),
	}
}

func (q *persistedQuotaStore) pruneStaleLocked(dayKey, monthKey string) {
	for id, entry := range q.entries {
		if entry.monthKey != monthKey {
			delete(q.entries, id)
			continue
		}
		if entry.dayKey != dayKey {
			if entry.baseMonthlyReq == 0 && entry.baseMonthlyTok == 0 {
				delete(q.entries, id)
				continue
			}
			entry.dayKey = ""
			entry.baseDailyReq = 0
			entry.baseDailyTok = 0
			q.entries[id] = entry
		}
	}
	q.lastPruneDay = dayKey
	q.lastPruneMonth = monthKey
}

func (q *persistedQuotaStore) CheckAndReserve(ctx context.Context, accountID string, quota inferencepool.EffectiveQuota, estimatedTokens int64) (inferencepool.QuotaReservation, error) {
	now := q.now().UTC()
	dayKey := now.Format("2006-01-02")
	monthKey := now.Format("2006-01")

	q.mu.Lock()
	if q.lastPruneDay != dayKey || q.lastPruneMonth != monthKey {
		q.pruneStaleLocked(dayKey, monthKey)
	}
	entry := q.entries[accountID]
	needsHydrate := entry.dayKey != dayKey || entry.monthKey != monthKey
	q.mu.Unlock()

	if needsHydrate && q.repo != nil {
		if err := ctx.Err(); err != nil {
			return inferencepool.QuotaReservation{}, err
		}
		flightKey := accountID + "\x00" + dayKey + "\x00" + monthKey
		ch := q.hydrateGroup.DoChan(flightKey, func() (any, error) {
			// Detach from the first caller's cancellation so one aborted request
			// does not abort hydration for other coalesced callers.
			fetchCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), defaultQuotaHydrateTimeout)
			defer cancel()

			q.mu.Lock()
			cur := q.entries[accountID]
			needDay := cur.dayKey != dayKey
			needMonth := cur.monthKey != monthKey
			q.mu.Unlock()
			if !needDay && !needMonth {
				return nil, nil
			}

			var (
				dailyTotals   InferenceUsageTotals
				monthlyTotals InferenceUsageTotals
				dErr, mErr    error
			)
			if needDay {
				dailyTotals, dErr = q.repo.GetInferenceUsageDailyForAccount(fetchCtx, q.orgID, accountID, now)
			}
			if needMonth {
				monthStart := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)
				monthlyTotals, mErr = q.repo.GetInferenceUsageRangeForAccount(fetchCtx, q.orgID, accountID, monthStart, now)
			}
			if dErr != nil || mErr != nil {
				return nil, errors.Join(dErr, mErr)
			}

			q.mu.Lock()
			if q.lastPruneDay != dayKey || q.lastPruneMonth != monthKey {
				q.pruneStaleLocked(dayKey, monthKey)
			}
			updated := q.entries[accountID]
			snap := q.mem.GetUsage(fetchCtx, accountID)
			if needDay && updated.dayKey != dayKey {
				updated.baseDailyReq = quotamath.SaturatingSubNonNegative(
					quotamath.ClampNonNegative(dailyTotals.RequestCount),
					quotamath.ClampNonNegative(snap.DailyRequests),
				)
				updated.baseDailyTok = quotamath.SaturatingSubNonNegative(
					quotamath.ClampNonNegative(dailyTotals.TotalTokens),
					quotamath.ClampNonNegative(snap.DailyTokens),
				)
				updated.dayKey = dayKey
			}
			if needMonth && updated.monthKey != monthKey {
				updated.baseMonthlyReq = quotamath.SaturatingSubNonNegative(
					quotamath.ClampNonNegative(monthlyTotals.RequestCount),
					quotamath.ClampNonNegative(snap.MonthlyRequests),
				)
				updated.baseMonthlyTok = quotamath.SaturatingSubNonNegative(
					quotamath.ClampNonNegative(monthlyTotals.TotalTokens),
					quotamath.ClampNonNegative(snap.MonthlyTokens),
				)
				updated.monthKey = monthKey
			}
			q.entries[accountID] = updated
			q.mu.Unlock()
			return nil, nil
		})
		select {
		case <-ch:
		case <-ctx.Done():
			return inferencepool.QuotaReservation{}, ctx.Err()
		}
	}

	q.mu.Lock()
	cur := q.entries[accountID]
	var baseReq, baseMonReq, baseTok, baseMonTok int64
	if cur.dayKey == dayKey {
		baseReq = cur.baseDailyReq
		baseTok = cur.baseDailyTok
	}
	if cur.monthKey == monthKey {
		baseMonReq = cur.baseMonthlyReq
		baseMonTok = cur.baseMonthlyTok
	}
	q.mu.Unlock()

	adjResult := quotamath.AdjustQuotaForPersistedUsage(
		quotamath.Effective{
			DailyRequestLimit:   quota.DailyRequestLimit,
			MonthlyRequestLimit: quota.MonthlyRequestLimit,
			DailyTokenLimit:     quota.DailyTokenLimit,
			MonthlyTokenLimit:   quota.MonthlyTokenLimit,
			MaxConcurrency:      quota.MaxConcurrency,
			PriorityTier:        int(quota.PriorityTier),
		},
		quotamath.Counters{
			DailyRequests:   baseReq,
			MonthlyRequests: baseMonReq,
			DailyTokens:     baseTok,
			MonthlyTokens:   baseMonTok,
		},
	)
	if adjResult.Exhausted {
		return inferencepool.QuotaReservation{}, persistedQuotaExceededError(adjResult.ExhaustedScope)
	}

	adj := quota
	adj.DailyRequestLimit = adjResult.Remaining.DailyRequestLimit
	adj.MonthlyRequestLimit = adjResult.Remaining.MonthlyRequestLimit
	adj.DailyTokenLimit = adjResult.Remaining.DailyTokenLimit
	adj.MonthlyTokenLimit = adjResult.Remaining.MonthlyTokenLimit

	return q.mem.CheckAndReserve(ctx, accountID, adj, estimatedTokens)
}

func persistedQuotaExceededError(scope int) error {
	var (
		msg        string
		limitScope string
		retryAfter time.Duration
	)
	switch scope {
	case quotamath.LimitScopeDailyRequests:
		msg, limitScope, retryAfter = "daily request quota exceeded", "daily_requests", time.Hour
	case quotamath.LimitScopeDailyTokens:
		msg, limitScope, retryAfter = "daily token quota exceeded", "daily_tokens", time.Hour
	case quotamath.LimitScopeMonthlyTokens:
		msg, limitScope, retryAfter = "monthly token quota exceeded", "monthly_tokens", 24*time.Hour
	case quotamath.LimitScopeMonthlyRequests:
		msg, limitScope, retryAfter = "monthly request quota exceeded", "monthly_requests", 24*time.Hour
	default:
		msg, limitScope, retryAfter = fmt.Sprintf("quota exceeded for unexpected scope %d", scope), "unknown", time.Hour
	}
	return &inferencepool.PoolError{
		Code:       inferencepool.ErrCodeQuotaExceeded,
		Message:    msg,
		HTTPStatus: http.StatusTooManyRequests,
		RetryAfter: retryAfter,
		LimitScope: limitScope,
		Err:        inferencepool.ErrQuotaExceeded,
	}
}

func (q *persistedQuotaStore) CommitUsage(ctx context.Context, res inferencepool.QuotaReservation, usage inferencepool.TokenUsage) error {
	return q.mem.CommitUsage(ctx, res, usage)
}

func (q *persistedQuotaStore) ReleaseReservation(ctx context.Context, res inferencepool.QuotaReservation) error {
	return q.mem.ReleaseReservation(ctx, res)
}

func (q *persistedQuotaStore) GetUsage(ctx context.Context, accountID string) inferencepool.UsageSnapshot {
	return q.mem.GetUsage(ctx, accountID)
}

// CreateInferenceNodeInput holds fields to register a LAN shared inference node.
type CreateInferenceNodeInput struct {
	Name           string
	EndpointURL    string
	ProviderKind   string
	APIKey         string
	Models         []string
	Weight         int
	MaxConcurrency int
	Status         string
	HardwareInfo   map[string]any
}

// UpdateInferenceNodeInput holds partial updates for a shared inference node.
type UpdateInferenceNodeInput struct {
	Name           *string
	EndpointURL    *string
	ProviderKind   *string
	APIKey         *string
	Models         *[]string
	Weight         *int
	MaxConcurrency *int
	Status         *string
	HardwareInfo   *map[string]any
}

// InferenceNodeListResult returns registered nodes and the licensed node cap.
type InferenceNodeListResult struct {
	MaxInferenceNodes int
	Nodes             []InferenceNode
}

// ListInferenceNodes returns all registered inference pool nodes for tenantID.
func (s *Service) ListInferenceNodes(ctx context.Context, tenantID string) (InferenceNodeListResult, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return InferenceNodeListResult{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return InferenceNodeListResult{}, err
	}
	nodes, err := s.repo.ListInferenceNodes(ctx, org.ID)
	if err != nil {
		return InferenceNodeListResult{}, err
	}
	return InferenceNodeListResult{
		MaxInferenceNodes: decision.EffectiveMaxNodes,
		Nodes:             nodes,
	}, nil
}

// CreateInferenceNode validates SSRF rules, license node cap, encrypts the node
// API key with secretbox, persists the node, and registers it in the live Pool.
func (s *Service) CreateInferenceNode(ctx context.Context, tenantID string, in CreateInferenceNodeInput, actor AuditActor) (InferenceNode, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return InferenceNode{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return InferenceNode{}, err
	}
	if err := decision.CheckAction(license.ActionAdminWrite); err != nil {
		return InferenceNode{}, mapLicenseActionError(err)
	}
	count, err := s.repo.CountInferenceNodes(ctx, org.ID)
	if err != nil {
		return InferenceNode{}, err
	}
	if err := decision.CanAddInferenceNode(count); err != nil {
		return InferenceNode{}, mapLicenseActionError(err)
	}

	name := strings.TrimSpace(in.Name)
	if name == "" || len([]rune(name)) > 120 {
		return InferenceNode{}, fmt.Errorf("%w: name must be 1..120 characters", ErrInvalidInput)
	}
	endpoint := strings.TrimSpace(in.EndpointURL)
	if _, err := inferencepool.ValidateNodeURL(endpoint); err != nil {
		return InferenceNode{}, fmt.Errorf("%w: %w", ErrInvalidInput, err)
	}
	providerKind := strings.TrimSpace(in.ProviderKind)
	if !isValidDBProviderKind(providerKind) {
		return InferenceNode{}, fmt.Errorf("%w: unsupported provider_kind %q", ErrInvalidInput, providerKind)
	}
	weight := in.Weight
	if weight <= 0 {
		weight = defaultNodeWeight
	}
	if weight > 1000 {
		return InferenceNode{}, fmt.Errorf("%w: weight must be between 1 and 1000", ErrInvalidInput)
	}
	maxConc := in.MaxConcurrency
	if maxConc <= 0 {
		maxConc = defaultNodeMaxConcurrency
	}
	if maxConc > 4096 {
		return InferenceNode{}, fmt.Errorf("%w: max_concurrency must be between 1 and 4096", ErrInvalidInput)
	}
	status := strings.TrimSpace(in.Status)
	if status == "" {
		status = "active"
	}
	if !isValidNodeStatus(status) {
		return InferenceNode{}, fmt.Errorf("%w: invalid status %q", ErrInvalidInput, status)
	}

	nodeID := idgen.New("infnode")
	var encryptedKey string
	if strings.TrimSpace(in.APIKey) != "" {
		var encErr error
		encryptedKey, encErr = s.encryptSecret("enterprise_inference_nodes", tenantID, nodeID, inferenceNodeAPIKeyAAD, in.APIKey)
		if encErr != nil {
			return InferenceNode{}, encErr
		}
	}

	created, err := s.repo.CreateInferenceNode(ctx, InferenceNode{
		ID:               nodeID,
		OrgID:            org.ID,
		TenantID:         tenantID,
		Name:             name,
		EndpointURL:      endpoint,
		ProviderKind:     providerKind,
		APIKeyEncrypted:  encryptedKey,
		HasAPIKey:        encryptedKey != "",
		Models:           cloneStrings(in.Models),
		Weight:           weight,
		MaxConcurrency:   maxConc,
		Status:           status,
		HardwareInfo:     in.HardwareInfo,
		CreatedByAccount: actor.AccountID,
	})
	if err != nil {
		return InferenceNode{}, err
	}

	_ = s.syncOrgPoolNode(ctx, org, created)

	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      org.ID,
		TenantID:   tenantID,
		Category:   "inference",
		Action:     "inference.node_created",
		Outcome:    "success",
		Severity:   "info",
		Actor:      actor,
		TargetType: "enterprise_inference_node",
		TargetID:   created.ID,
		Metadata: map[string]any{
			"pool_node_id":  created.ID,
			"provider_type": created.ProviderKind,
		},
	})
	return created, nil
}

// UpdateInferenceNode updates an existing inference pool node and refreshes the live Pool.
func (s *Service) UpdateInferenceNode(ctx context.Context, tenantID, nodeID string, in UpdateInferenceNodeInput, actor AuditActor) (InferenceNode, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return InferenceNode{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return InferenceNode{}, err
	}
	if err := decision.CheckAction(license.ActionAdminWrite); err != nil {
		return InferenceNode{}, mapLicenseActionError(err)
	}
	if !decision.HasModule(license.ModuleSharedInferencePool) {
		return InferenceNode{}, fmt.Errorf("%w: %s", ErrModuleNotLicensed, license.ModuleSharedInferencePool)
	}
	cur, err := s.repo.GetInferenceNode(ctx, org.ID, nodeID)
	if err != nil {
		return InferenceNode{}, err
	}

	if in.Name != nil {
		name := strings.TrimSpace(*in.Name)
		if name == "" || len([]rune(name)) > 120 {
			return InferenceNode{}, fmt.Errorf("%w: name must be 1..120 characters", ErrInvalidInput)
		}
		cur.Name = name
	}
	if in.EndpointURL != nil {
		endpoint := strings.TrimSpace(*in.EndpointURL)
		if _, err := inferencepool.ValidateNodeURL(endpoint); err != nil {
			return InferenceNode{}, fmt.Errorf("%w: %w", ErrInvalidInput, err)
		}
		cur.EndpointURL = endpoint
	}
	if in.ProviderKind != nil {
		kind := strings.TrimSpace(*in.ProviderKind)
		if !isValidDBProviderKind(kind) {
			return InferenceNode{}, fmt.Errorf("%w: unsupported provider_kind %q", ErrInvalidInput, kind)
		}
		cur.ProviderKind = kind
	}
	if in.APIKey != nil {
		if strings.TrimSpace(*in.APIKey) == "" {
			cur.APIKeyEncrypted = ""
		} else {
			enc, encErr := s.encryptSecret("enterprise_inference_nodes", tenantID, nodeID, inferenceNodeAPIKeyAAD, *in.APIKey)
			if encErr != nil {
				return InferenceNode{}, encErr
			}
			cur.APIKeyEncrypted = enc
		}
	}
	if in.Models != nil {
		cur.Models = cloneStrings(*in.Models)
	}
	if in.Weight != nil {
		if *in.Weight < 1 || *in.Weight > 1000 {
			return InferenceNode{}, fmt.Errorf("%w: weight must be between 1 and 1000", ErrInvalidInput)
		}
		cur.Weight = *in.Weight
	}
	if in.MaxConcurrency != nil {
		if *in.MaxConcurrency < 1 || *in.MaxConcurrency > 4096 {
			return InferenceNode{}, fmt.Errorf("%w: max_concurrency must be between 1 and 4096", ErrInvalidInput)
		}
		cur.MaxConcurrency = *in.MaxConcurrency
	}
	if in.Status != nil {
		st := strings.TrimSpace(*in.Status)
		if !isValidNodeStatus(st) {
			return InferenceNode{}, fmt.Errorf("%w: invalid status %q", ErrInvalidInput, st)
		}
		cur.Status = st
	}
	if in.HardwareInfo != nil {
		cur.HardwareInfo = *in.HardwareInfo
	}

	updated, err := s.repo.UpdateInferenceNode(ctx, cur)
	if err != nil {
		return InferenceNode{}, err
	}
	_ = s.syncOrgPoolNode(ctx, org, updated)

	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      org.ID,
		TenantID:   tenantID,
		Category:   "inference",
		Action:     "inference.node_updated",
		Outcome:    "success",
		Severity:   "info",
		Actor:      actor,
		TargetType: "enterprise_inference_node",
		TargetID:   updated.ID,
		Metadata: map[string]any{
			"pool_node_id": updated.ID,
		},
	})
	return updated, nil
}

// DeleteInferenceNode removes a node from DB and unregisters it from the live Pool.
func (s *Service) DeleteInferenceNode(ctx context.Context, tenantID, nodeID string, actor AuditActor) error {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return err
	}
	if err := decision.CheckAction(license.ActionAdminWrite); err != nil {
		return mapLicenseActionError(err)
	}
	deleted, err := s.repo.DeleteInferenceNode(ctx, org.ID, nodeID)
	if err != nil {
		return err
	}
	if !deleted {
		return ErrNotFound
	}
	s.poolMu.Lock()
	if rt, ok := s.pools[org.ID]; ok && rt.pool != nil {
		rt.pool.UnregisterNode(nodeID)
	}
	s.poolMu.Unlock()

	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      org.ID,
		TenantID:   tenantID,
		Category:   "inference",
		Action:     "inference.node_deleted",
		Outcome:    "success",
		Severity:   "info",
		Actor:      actor,
		TargetType: "enterprise_inference_node",
		TargetID:   nodeID,
	})
	return nil
}

// ListInferenceQuotas returns all quota policies configured for tenantID.
func (s *Service) ListInferenceQuotas(ctx context.Context, tenantID string) ([]InferenceQuota, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	return s.repo.ListInferenceQuotas(ctx, org.ID)
}

// UpsertInferenceQuotaInput holds fields for creating/updating a quota policy.
type UpsertInferenceQuotaInput struct {
	ScopeType             string
	ScopeID               string
	DailyTokenLimit       int64
	MonthlyTokenLimit     int64
	DailyRequestLimit     int
	MaxConcurrentRequests int
	AllowedModels         []string
	Enabled               bool
}

// UpsertInferenceQuota saves a quota policy and refreshes the live Pool hierarchy.
func (s *Service) UpsertInferenceQuota(ctx context.Context, tenantID string, in UpsertInferenceQuotaInput, actor AuditActor) (InferenceQuota, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return InferenceQuota{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return InferenceQuota{}, err
	}
	if err := decision.CheckAction(license.ActionAdminWrite); err != nil {
		return InferenceQuota{}, mapLicenseActionError(err)
	}
	if !decision.HasModule(license.ModuleSharedInferencePool) {
		return InferenceQuota{}, fmt.Errorf("%w: %s", ErrModuleNotLicensed, license.ModuleSharedInferencePool)
	}

	scopeType := strings.TrimSpace(in.ScopeType)
	switch scopeType {
	case "org", "role", "account":
	default:
		return InferenceQuota{}, fmt.Errorf("%w: scope_type must be org, role, or account", ErrInvalidInput)
	}
	scopeID := strings.TrimSpace(in.ScopeID)
	if scopeID == "" || len(scopeID) > 128 {
		return InferenceQuota{}, fmt.Errorf("%w: scope_id must be 1..128 characters", ErrInvalidInput)
	}
	if in.DailyTokenLimit < 0 || in.MonthlyTokenLimit < 0 || in.DailyRequestLimit < 0 {
		return InferenceQuota{}, fmt.Errorf("%w: quota limits must be non-negative", ErrInvalidInput)
	}
	maxConc := in.MaxConcurrentRequests
	if maxConc <= 0 {
		maxConc = defaultQuotaMaxConcurrency
	}
	if maxConc > 1024 {
		return InferenceQuota{}, fmt.Errorf("%w: max_concurrent_requests must be between 1 and 1024", ErrInvalidInput)
	}

	saved, err := s.repo.UpsertInferenceQuota(ctx, InferenceQuota{
		ID:                    idgen.New("infquota"),
		OrgID:                 org.ID,
		TenantID:              tenantID,
		ScopeType:             scopeType,
		ScopeID:               scopeID,
		DailyTokenLimit:       in.DailyTokenLimit,
		MonthlyTokenLimit:     in.MonthlyTokenLimit,
		DailyRequestLimit:     in.DailyRequestLimit,
		MaxConcurrentRequests: maxConc,
		AllowedModels:         cloneStrings(in.AllowedModels),
		Enabled:               in.Enabled,
		UpdatedByAccountID:    actor.AccountID,
	})
	if err != nil {
		return InferenceQuota{}, err
	}

	_ = s.refreshOrgPoolQuotas(ctx, org.ID)

	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      org.ID,
		TenantID:   tenantID,
		Category:   "inference",
		Action:     "inference.quota_updated",
		Outcome:    "success",
		Severity:   "info",
		Actor:      actor,
		TargetType: "enterprise_inference_quota",
		TargetID:   saved.ID,
	})
	return saved, nil
}

// DeleteInferenceQuota removes a quota policy and refreshes the live Pool hierarchy.
func (s *Service) DeleteInferenceQuota(ctx context.Context, tenantID, quotaID string, actor AuditActor) error {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return err
	}
	if err := decision.CheckAction(license.ActionAdminWrite); err != nil {
		return mapLicenseActionError(err)
	}
	deleted, err := s.repo.DeleteInferenceQuota(ctx, org.ID, quotaID)
	if err != nil {
		return err
	}
	if !deleted {
		return ErrNotFound
	}
	_ = s.refreshOrgPoolQuotas(ctx, org.ID)

	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      org.ID,
		TenantID:   tenantID,
		Category:   "inference",
		Action:     "inference.quota_deleted",
		Outcome:    "success",
		Severity:   "info",
		Actor:      actor,
		TargetType: "enterprise_inference_quota",
		TargetID:   quotaID,
	})
	return nil
}

// ListInferenceTokens returns inference pool tokens for tenantID.
func (s *Service) ListInferenceTokens(ctx context.Context, tenantID, accountIDFilter string) ([]InferenceToken, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	return s.repo.ListInferenceTokens(ctx, org.ID, strings.TrimSpace(accountIDFilter))
}

// CreateInferenceTokenInput holds parameters for minting an lxpool_ bearer token.
type CreateInferenceTokenInput struct {
	TargetAccountID string
	Label           string
	AllowedModels   []string
	ExpiresInDays   *int
}

// CreateInferenceToken mints a scoped lxpool_... bearer token for an active member.
func (s *Service) CreateInferenceToken(ctx context.Context, tenantID string, in CreateInferenceTokenInput, actor AuditActor) (CreatedInferenceToken, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return CreatedInferenceToken{}, err
	}
	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return CreatedInferenceToken{}, err
	}
	if err := decision.CheckAction(license.ActionSharedInference); err != nil {
		return CreatedInferenceToken{}, mapLicenseActionError(err)
	}

	targetAccountID := strings.TrimSpace(in.TargetAccountID)
	if targetAccountID == "" {
		targetAccountID = actor.AccountID
	}
	// Members can only mint tokens for themselves.
	if targetAccountID != actor.AccountID && actor.Role != RoleOwner && actor.Role != RoleAdmin && actor.Role != RoleSecurityAdmin {
		return CreatedInferenceToken{}, ErrForbidden
	}

	targetMember, err := s.repo.GetMembershipByOrgAndAccount(ctx, org.ID, targetAccountID)
	if err != nil {
		return CreatedInferenceToken{}, err
	}
	if targetAccountID != actor.AccountID && !CanManageRole(actor.Role, targetMember.Role) {
		return CreatedInferenceToken{}, ErrForbidden
	}
	if targetMember.Status != MemberStatusActive {
		return CreatedInferenceToken{}, ErrForbidden
	}

	label := strings.TrimSpace(in.Label)
	if label == "" || len([]rune(label)) > 120 {
		return CreatedInferenceToken{}, fmt.Errorf("%w: label must be 1..120 characters", ErrInvalidInput)
	}
	var expiresAt *time.Time
	if in.ExpiresInDays != nil {
		if *in.ExpiresInDays < 1 || *in.ExpiresInDays > maxInferenceTokenExpiryDays {
			return CreatedInferenceToken{}, fmt.Errorf("%w: expires_in_days must be between 1 and %d", ErrInvalidInput, maxInferenceTokenExpiryDays)
		}
		t := s.now().UTC().Add(time.Duration(*in.ExpiresInDays) * 24 * time.Hour)
		expiresAt = &t
	}

	rawToken, tokenHash, err := generateRandomToken(InferenceTokenPrefix, inferenceTokenRandomBytes)
	if err != nil {
		return CreatedInferenceToken{}, err
	}
	prefix := rawToken[:min(14, len(rawToken))]

	created, err := s.repo.CreateInferenceToken(ctx, InferenceToken{
		ID:                 idgen.New("inftok"),
		OrgID:              org.ID,
		TenantID:           tenantID,
		AccountID:          targetAccountID,
		Label:              label,
		TokenPrefix:        prefix,
		AllowedModels:      cloneStrings(in.AllowedModels),
		ExpiresAt:          expiresAt,
		CreatedByAccountID: actor.AccountID,
	}, tokenHash)
	if err != nil {
		return CreatedInferenceToken{}, err
	}

	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      org.ID,
		TenantID:   tenantID,
		Category:   "inference",
		Action:     "inference.token_created",
		Outcome:    "success",
		Severity:   "info",
		Actor:      actor,
		TargetType: "enterprise_inference_token",
		TargetID:   created.ID,
		Metadata: map[string]any{
			"token_id":     created.ID,
			"token_prefix": created.TokenPrefix,
		},
	})
	return CreatedInferenceToken{Token: created, RawToken: rawToken}, nil
}

// RevokeInferenceToken revokes an lxpool_ bearer token. Members may revoke only their own tokens.
func (s *Service) RevokeInferenceToken(ctx context.Context, tenantID, tokenID string, actor AuditActor) error {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return err
	}
	tok, err := s.repo.GetInferenceTokenByID(ctx, org.ID, tokenID)
	if err != nil {
		return err
	}
	reason := "admin_revoked"
	if tok.AccountID == actor.AccountID {
		reason = "user_revoked"
	} else {
		if actor.Role != RoleOwner && actor.Role != RoleAdmin && actor.Role != RoleSecurityAdmin {
			return ErrForbidden
		}
		targetMember, err := s.repo.GetMembershipByOrgAndAccount(ctx, org.ID, tok.AccountID)
		if err != nil {
			if !errors.Is(err, ErrNotFound) {
				return err
			}
			if actor.Role != RoleOwner {
				return ErrForbidden
			}
		} else if !CanManageRole(actor.Role, targetMember.Role) {
			return ErrForbidden
		}
	}

	revoked, err := s.repo.RevokeInferenceToken(ctx, org.ID, tokenID, actor.AccountID, reason)
	if err != nil {
		return err
	}
	if !revoked {
		return ErrNotFound
	}
	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      org.ID,
		TenantID:   tenantID,
		Category:   "inference",
		Action:     "inference.token_revoked",
		Outcome:    "success",
		Severity:   "info",
		Actor:      actor,
		TargetType: "enterprise_inference_token",
		TargetID:   tokenID,
		Metadata: map[string]any{
			"token_id":    tokenID,
			"reason_code": reason,
		},
	})
	return nil
}

// ListInferenceUsage queries daily shared inference usage records for tenantID.
func (s *Service) ListInferenceUsage(ctx context.Context, tenantID string, from, to time.Time, accountID, nodeID, model string, limit int) ([]InferenceUsageDaily, error) {
	org, err := s.EnsureOrganization(ctx, tenantID)
	if err != nil {
		return nil, err
	}
	if to.Before(from) {
		return nil, fmt.Errorf("%w: to_date must not precede from_date", ErrInvalidInput)
	}
	if limit <= 0 {
		limit = defaultInferenceUsageLimit
	}
	if limit > maxInferenceUsageLimit {
		limit = maxInferenceUsageLimit
	}
	return s.repo.ListInferenceUsageDaily(ctx, org.ID, from, to, strings.TrimSpace(accountID), strings.TrimSpace(nodeID), strings.TrimSpace(model), limit)
}

// AuthenticateInferenceToken executes Step 1 of the 4-step shared inference
// admission pipeline: validates the lxpool_ bearer token hash, confirms the
// member is active (offboarded/suspended members are rejected immediately), and
// validates that the organization's license allows shared inference calls.
func (s *Service) AuthenticateInferenceToken(ctx context.Context, rawBearer string) (InferenceAuthContext, error) {
	raw := strings.TrimSpace(rawBearer)
	if !strings.HasPrefix(raw, InferenceTokenPrefix) {
		return InferenceAuthContext{}, ErrUnauthorized
	}
	tok, err := s.repo.GetInferenceTokenByHash(ctx, sha256Bytes(raw))
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return InferenceAuthContext{}, ErrUnauthorized
		}
		return InferenceAuthContext{}, err
	}
	org, err := s.repo.GetOrganizationByID(ctx, tok.OrgID)
	if err != nil {
		return InferenceAuthContext{}, ErrUnauthorized
	}
	member, err := s.repo.GetMembershipByOrgAndAccount(ctx, org.ID, tok.AccountID)
	if err != nil {
		return InferenceAuthContext{}, ErrUnauthorized
	}
	switch member.Status {
	case MemberStatusOffboarded:
		return InferenceAuthContext{}, ErrUnauthorized
	case MemberStatusSuspended:
		return InferenceAuthContext{}, ErrMemberSuspended
	case MemberStatusActive:
	default:
		return InferenceAuthContext{}, ErrUnauthorized
	}
	if member.Role == RoleAuditor {
		return InferenceAuthContext{}, ErrForbidden
	}

	decision, err := s.EvaluateLicense(ctx, org)
	if err != nil {
		return InferenceAuthContext{}, err
	}
	if err := decision.CheckAction(license.ActionSharedInference); err != nil {
		return InferenceAuthContext{}, mapLicenseActionError(err)
	}

	_ = s.repo.TouchInferenceTokenUsed(ctx, tok.ID)
	return InferenceAuthContext{
		Org:           org,
		Member:        member,
		Token:         tok,
		Decision:      decision,
		AllowedModels: cloneStrings(tok.AllowedModels),
	}, nil
}

// ListPoolModelsForAuth returns OpenAI-compatible aggregated models served by
// the caller's organization pool, filtered by token and quota allowed_models.
func (s *Service) ListPoolModelsForAuth(ctx context.Context, auth InferenceAuthContext) ([]inferencepool.ModelInfo, error) {
	rt, err := s.ensureOrgInferenceRuntime(ctx, auth.Org)
	if err != nil {
		return nil, err
	}
	all := rt.pool.ListAggregatedModels()
	out := make([]inferencepool.ModelInfo, 0, len(all))
	for _, m := range all {
		if !s.isModelPermittedForCaller(rt, auth, m.ID) {
			continue
		}
		out = append(out, inferencepool.ModelInfo{
			ID:      m.ID,
			Object:  m.Object,
			Created: m.Created,
			OwnedBy: m.OwnedBy,
		})
	}
	return out, nil
}

// ProxyChatCompletions executes Steps 2-4 of the shared inference gateway
// pipeline (quota check -> priority fair queue -> health-routed failover proxy
// with transparent SSE streaming and daily usage + audit metering).
func (s *Service) ProxyChatCompletions(ctx context.Context, auth InferenceAuthContext, body []byte, w InferenceGatewayWriter) error {
	var envelope struct {
		Model string `json:"model"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil || strings.TrimSpace(envelope.Model) == "" {
		return &inferencepool.PoolError{
			Code:       inferencepool.ErrCodeInvalidRequest,
			Message:    "model is required in chat completion request",
			HTTPStatus: http.StatusBadRequest,
			Err:        inferencepool.ErrInvalidRequest,
		}
	}

	rt, err := s.ensureOrgInferenceRuntime(ctx, auth.Org)
	if err != nil {
		return err
	}
	if !s.isModelPermittedForCaller(rt, auth, strings.TrimSpace(envelope.Model)) {
		return ErrModelNotAllowed
	}

	priority := inferencepool.PriorityNormal
	if auth.Member.Role == RoleOwner || auth.Member.Role == RoleAdmin || auth.Member.Role == RoleSecurityAdmin {
		priority = inferencepool.PriorityHigh
	}
	caller := inferencepool.CallerContext{
		AccountID:        auth.Member.AccountID,
		Role:             auth.Member.Role,
		PriorityOverride: priority,
	}
	_, err = rt.pool.ProxyChatCompletions(ctx, caller, body, w)
	return err
}

func (s *Service) ensureOrgInferenceRuntime(ctx context.Context, org Organization) (*orgInferenceRuntime, error) {
	s.poolMu.Lock()
	if rt, ok := s.pools[org.ID]; ok {
		s.poolMu.Unlock()
		return rt, nil
	}
	s.poolMu.Unlock()

	quotaStore := newPersistedQuotaStore(s.repo, org.ID, s.now)
	poolCfg := inferencepool.Config{
		QuotaStore: quotaStore,
		Clock:      s.now,
		UsageCallback: func(cbCtx context.Context, metrics inferencepool.CompletionMetrics) {
			s.recordInferenceCompletion(cbCtx, org, metrics)
		},
	}
	if s.customizePool != nil {
		s.customizePool(&poolCfg)
	}
	p := inferencepool.NewPool(poolCfg)
	rt := &orgInferenceRuntime{
		orgID:    org.ID,
		tenantID: org.TenantID,
		pool:     p,
		quotas:   quotaStore,
	}

	// Hydrate persisted nodes and quota policies into the runtime pool.
	nodes, err := s.repo.ListInferenceNodes(ctx, org.ID)
	if err != nil {
		return nil, err
	}
	for _, n := range nodes {
		if regCfg, cfgErr := s.nodeToPoolConfig(n); cfgErr == nil {
			_ = p.RegisterNode(regCfg)
		}
	}
	quotas, err := s.repo.ListInferenceQuotas(ctx, org.ID)
	if err != nil {
		return nil, err
	}
	rt.mu.Lock()
	rt.quotaRecords = quotas
	rt.mu.Unlock()
	p.SetQuotaPolicies(buildPoolQuotaPolicies(quotas))

	s.poolMu.Lock()
	if existing, ok := s.pools[org.ID]; ok {
		s.poolMu.Unlock()
		p.Close()
		return existing, nil
	}
	s.pools[org.ID] = rt
	s.poolMu.Unlock()
	return rt, nil
}

func (s *Service) syncOrgPoolNode(ctx context.Context, org Organization, node InferenceNode) error {
	rt, err := s.ensureOrgInferenceRuntime(ctx, org)
	if err != nil {
		return err
	}
	cfg, err := s.nodeToPoolConfig(node)
	if err != nil {
		return err
	}
	return rt.pool.RegisterNode(cfg)
}

func (s *Service) refreshOrgPoolQuotas(ctx context.Context, orgID string) error {
	s.poolMu.Lock()
	rt, ok := s.pools[orgID]
	s.poolMu.Unlock()
	if !ok {
		return nil
	}
	quotas, err := s.repo.ListInferenceQuotas(ctx, orgID)
	if err != nil {
		return err
	}
	rt.mu.Lock()
	rt.quotaRecords = quotas
	rt.mu.Unlock()
	rt.pool.SetQuotaPolicies(buildPoolQuotaPolicies(quotas))
	return nil
}

func (s *Service) nodeToPoolConfig(node InferenceNode) (inferencepool.NodeConfig, error) {
	var apiKey string
	if node.APIKeyEncrypted != "" {
		var err error
		apiKey, err = s.decryptSecret("enterprise_inference_nodes", node.TenantID, node.ID, inferenceNodeAPIKeyAAD, node.APIKeyEncrypted)
		if err != nil {
			return inferencepool.NodeConfig{}, err
		}
	}
	return inferencepool.NodeConfig{
		ID:             node.ID,
		Name:           node.Name,
		Kind:           mapDBProviderKindToPoolKind(node.ProviderKind),
		BaseURL:        node.EndpointURL,
		APIKey:         apiKey,
		MaxConcurrency: node.MaxConcurrency,
		Weight:         float64(node.Weight),
		Models:         cloneStrings(node.Models),
		Enabled:        node.Status == "active",
	}, nil
}

func (s *Service) recordInferenceCompletion(ctx context.Context, org Organization, m inferencepool.CompletionMetrics) {
	var errCount int64
	if m.StatusCode >= 400 || m.StatusCode == 0 {
		errCount = 1
	}
	totalTokens := m.Usage.EffectiveTotal()
	_, _ = s.repo.AddInferenceUsageDaily(ctx, InferenceUsageDaily{
		OrgID:            org.ID,
		TenantID:         org.TenantID,
		UsageDate:        s.now().UTC(),
		AccountID:        m.AccountID,
		NodeID:           m.NodeID,
		Model:            m.Model,
		RequestCount:     1,
		ErrorCount:       errCount,
		PromptTokens:     m.Usage.PromptTokens,
		CompletionTokens: m.Usage.CompletionTokens,
		TotalTokens:      totalTokens,
		TotalLatencyMs:   m.TotalDuration.Milliseconds(),
	})

	airgapLocked := s.cfg.Enterprise.StrictAirgap
	if pol, err := s.repo.GetSecurityPolicyByOrgID(ctx, org.ID); err == nil {
		airgapLocked = pol.AirgapZeroEgress
	}
	outcome := "success"
	if errCount > 0 {
		outcome = "failure"
	}
	s.RecordEventBestEffort(ctx, AppendAuditInput{
		OrgID:      org.ID,
		TenantID:   org.TenantID,
		Category:   "inference",
		Action:     "inference.completion",
		Outcome:    outcome,
		Severity:   "info",
		Actor:      AuditActor{AccountID: m.AccountID, Role: m.Role},
		TargetType: "enterprise_inference_node",
		TargetID:   m.NodeID,
		Metadata: map[string]any{
			"event_type":        string(audit.EventTypeInferenceRequest),
			"domain_class":      string(audit.DomainClassPrivateLAN),
			"model_source":      "inference_pool",
			"model_id":          m.Model,
			"pool_node_id":      m.NodeID,
			"prompt_tokens":     m.Usage.PromptTokens,
			"completion_tokens": m.Usage.CompletionTokens,
			"pool_tokens":       totalTokens,
			"airgap_locked":     airgapLocked,
		},
	})
}

func (s *Service) isModelPermittedForCaller(rt *orgInferenceRuntime, auth InferenceAuthContext, model string) bool {
	if len(auth.AllowedModels) > 0 && !modelListContains(auth.AllowedModels, model) {
		return false
	}
	rt.mu.RLock()
	quotas := rt.quotaRecords
	rt.mu.RUnlock()

	var orgAllowed, roleAllowed, accountAllowed []string
	for _, q := range quotas {
		if !q.Enabled || len(q.AllowedModels) == 0 {
			continue
		}
		switch q.ScopeType {
		case "org":
			orgAllowed = q.AllowedModels
		case "role":
			if q.ScopeID == auth.Member.Role {
				roleAllowed = q.AllowedModels
			}
		case "account":
			if q.ScopeID == auth.Member.AccountID {
				accountAllowed = q.AllowedModels
			}
		}
	}
	effectiveAllowed := orgAllowed
	if len(roleAllowed) > 0 {
		effectiveAllowed = roleAllowed
	}
	if len(accountAllowed) > 0 {
		effectiveAllowed = accountAllowed
	}
	if len(effectiveAllowed) > 0 && !modelListContains(effectiveAllowed, model) {
		return false
	}
	return true
}

func modelListContains(list []string, target string) bool {
	return slices.ContainsFunc(list, func(entry string) bool {
		e := strings.TrimSpace(entry)
		return e == "*" || e == target
	})
}

func buildPoolQuotaPolicies(quotas []InferenceQuota) inferencepool.QuotaPolicies {
	out := inferencepool.QuotaPolicies{
		ByRole:    make(map[string]inferencepool.QuotaRule),
		ByAccount: make(map[string]inferencepool.QuotaRule),
	}
	for _, q := range quotas {
		if !q.Enabled {
			continue
		}
		rule := inferencepool.QuotaRule{
			DailyRequestLimit: inferencepool.Int64Ptr(int64(q.DailyRequestLimit)),
			DailyTokenLimit:   inferencepool.Int64Ptr(q.DailyTokenLimit),
			MonthlyTokenLimit: inferencepool.Int64Ptr(q.MonthlyTokenLimit),
			MaxConcurrency:    inferencepool.IntPtr(q.MaxConcurrentRequests),
		}
		switch q.ScopeType {
		case "org":
			out.OrgDefault = rule
		case "role":
			out.ByRole[q.ScopeID] = rule
		case "account":
			out.ByAccount[q.ScopeID] = rule
		}
	}
	return out
}

func isValidDBProviderKind(kind string) bool {
	switch kind {
	case "vllm", "sglang", "ollama", "omlx", "openai_compatible", "custom":
		return true
	default:
		return false
	}
}

func isValidNodeStatus(status string) bool {
	switch status {
	case "active", "draining", "disabled", "unhealthy":
		return true
	default:
		return false
	}
}

func mapDBProviderKindToPoolKind(kind string) inferencepool.NodeKind {
	switch kind {
	case "vllm":
		return inferencepool.NodeKindVLLM
	case "ollama":
		return inferencepool.NodeKindOllama
	case "omlx":
		return inferencepool.NodeKindOMLX
	default:
		return inferencepool.NodeKindOpenAICompat
	}
}
