package reminder

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/antigravityaccounts"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
)

const (
	// DefaultQuotaGuardThresholdPercent is the default utilization percentage
	// at or above which scheduled Routines defer automatically until reset.
	DefaultQuotaGuardThresholdPercent = 90
	// DefaultQuotaGuardTimeout bounds lock-free quota telemetry RPC calls so a
	// slow Local Computer never stalls scheduled occurrence dispatch.
	DefaultQuotaGuardTimeout = 5 * time.Second
	// QuotaGuardDetailPrefix marks fire details and run summaries written by
	// the built-in high-quota protection guard so clients can render a calm,
	// plain-language status badge without requiring schema changes.
	QuotaGuardDetailPrefix = "Quota guard:"
)

// QuotaGuardDecision reports the outcome of a lock-free quota telemetry check
// before firing a scheduled Routine occurrence. Available=false always fails
// open honestly without blocking or fabricating percentages.
type QuotaGuardDecision struct {
	Available        bool
	Blocked          bool
	UsedPercent      int
	ThresholdPercent int
	Bucket           string
	Window           string
	ResetsAt         *time.Time
	Detail           string
}

// QuotaGuardEvaluator evaluates whether a scheduled Routine should be deferred
// due to live subscription quota pressure. It is always invoked outside any
// PostgreSQL row lock.
type QuotaGuardEvaluator func(ctx context.Context, routine Reminder) (QuotaGuardDecision, error)

type quotaGuardTarget struct {
	tenantID         string
	ownerActorID     string
	computerID       string
	localRuntimeType string
	effectiveModel   string
}

// AntigravityQuotaGuardConfig configures the honest-telemetry quota guard for
// scheduled Routines targeting Antigravity assistants.
type AntigravityQuotaGuardConfig struct {
	Pool                      *pgxpool.Pool
	AntigravityAccountsCaller antigravityaccounts.Caller
	// ThresholdPercent defaults to DefaultQuotaGuardThresholdPercent (90) when <= 0.
	ThresholdPercent int
	// Timeout bounds each RPC call; defaults to DefaultQuotaGuardTimeout (5s).
	Timeout time.Duration
	// IsAirGapped reports whether Airplane / Air-Gapped Mode is active.
	IsAirGapped func(ctx context.Context) bool
	Logger      *slog.Logger
	// resolveTarget overrides PostgreSQL placement lookup in unit tests.
	resolveTarget func(ctx context.Context, routine Reminder) (quotaGuardTarget, bool, error)
}

// NewAntigravityQuotaGuard constructs a lock-free QuotaGuardEvaluator that
// inspects live Antigravity quota percentages ONLY when the target assistant
// uses the antigravity runtime on an online host outside Airplane Mode.
// All other runtimes (local models, BYOK, Claude/Codex/Gemini/Cursor/OpenCode/
// Hermes/DSH), offline hosts, RPC errors/timeouts, and incomplete snapshots
// strictly return Available=false and fail open honestly.
func NewAntigravityQuotaGuard(cfg AntigravityQuotaGuardConfig) QuotaGuardEvaluator {
	threshold := cfg.ThresholdPercent
	if threshold <= 0 {
		threshold = DefaultQuotaGuardThresholdPercent
	}
	if threshold > 100 {
		threshold = 100
	}
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = DefaultQuotaGuardTimeout
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}

	return func(ctx context.Context, routine Reminder) (QuotaGuardDecision, error) {
		if cfg.AntigravityAccountsCaller == nil {
			return QuotaGuardDecision{Available: false}, nil
		}
		if cfg.IsAirGapped != nil && cfg.IsAirGapped(ctx) {
			return QuotaGuardDecision{Available: false}, nil
		}
		if cfg.Pool == nil && cfg.resolveTarget == nil {
			return QuotaGuardDecision{Available: false}, nil
		}

		var (
			target quotaGuardTarget
			ok     bool
			err    error
		)
		if cfg.resolveTarget != nil {
			target, ok, err = cfg.resolveTarget(ctx, routine)
		} else {
			target, ok, err = lookupQuotaGuardTarget(ctx, cfg.Pool, routine)
		}
		if err != nil {
			logger.Warn("routine.quota_guard.target_lookup_failed",
				"routine_id", routine.ID,
				"error", err,
			)
			return QuotaGuardDecision{Available: false}, nil
		}
		if !ok {
			return QuotaGuardDecision{Available: false}, nil
		}
		if !strings.EqualFold(strings.TrimSpace(target.localRuntimeType), "antigravity") {
			return QuotaGuardDecision{Available: false}, nil
		}

		rpcCtx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		snapshot, rpcErr := cfg.AntigravityAccountsCaller(rpcCtx, antigravityaccounts.Request{
			TenantID:     target.tenantID,
			OwnerActorID: target.ownerActorID,
			ComputerID:   target.computerID,
		})
		if rpcErr != nil {
			logger.Warn("routine.quota_guard.rpc_failed",
				"routine_id", routine.ID,
				"computer_id", target.computerID,
				"error", rpcErr,
			)
			return QuotaGuardDecision{Available: false}, nil
		}

		return evaluateAntigravityQuotaSnapshot(snapshot, target.effectiveModel, threshold), nil
	}
}

func lookupQuotaGuardTarget(ctx context.Context, pool *pgxpool.Pool, routine Reminder) (quotaGuardTarget, bool, error) {
	tenantID := strings.TrimSpace(routine.TenantID)
	roomID := strings.TrimSpace(routine.RoomID)
	if tenantID == "" || roomID == "" {
		return quotaGuardTarget{}, false, nil
	}
	queries := store.New(pool)

	agentActorID := ""
	if routine.MentionActorID != nil {
		agentActorID = strings.TrimSpace(*routine.MentionActorID)
	}
	if agentActorID == "" {
		direct, err := queries.GetDirectRoom(ctx, roomID)
		if errors.Is(err, pgx.ErrNoRows) {
			return quotaGuardTarget{}, false, nil
		}
		if err != nil {
			return quotaGuardTarget{}, false, err
		}
		if direct.TenantID != tenantID || strings.TrimSpace(direct.AgentActorID) == "" {
			return quotaGuardTarget{}, false, nil
		}
		agentActorID = strings.TrimSpace(direct.AgentActorID)
	}

	reg, err := queries.GetAgentRegistration(ctx, store.GetAgentRegistrationParams{
		ActorID:  agentActorID,
		TenantID: tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return quotaGuardTarget{}, false, nil
	}
	if err != nil {
		return quotaGuardTarget{}, false, err
	}
	if reg.Status != "active" || !reg.LocalRuntimeType.Valid {
		return quotaGuardTarget{}, false, nil
	}
	runtimeType := strings.ToLower(strings.TrimSpace(reg.LocalRuntimeType.String))
	if runtimeType != "antigravity" {
		return quotaGuardTarget{}, false, nil
	}

	placement, err := queries.GetAgentLocalComputerPlacement(ctx, store.GetAgentLocalComputerPlacementParams{
		ActorID:  agentActorID,
		TenantID: tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) || strings.TrimSpace(placement.ComputerID) == "" {
		return quotaGuardTarget{}, false, nil
	}
	if err != nil {
		return quotaGuardTarget{}, false, err
	}

	computer, err := queries.GetAgentRuntimeLocalComputer(ctx, placement.ComputerID)
	if errors.Is(err, pgx.ErrNoRows) || computer.RemovedAt.Valid {
		return quotaGuardTarget{}, false, nil
	}
	if err != nil {
		return quotaGuardTarget{}, false, err
	}
	if computer.OwnerTenantID != tenantID || computer.OwnerActorID != placement.OwnerActorID {
		return quotaGuardTarget{}, false, nil
	}
	if computer.Status != "online" {
		return quotaGuardTarget{}, false, nil
	}

	effectiveModel := strings.TrimSpace(reg.RuntimeModel)
	if routine.ModelOverride != nil && strings.TrimSpace(*routine.ModelOverride) != "" {
		effectiveModel = strings.TrimSpace(*routine.ModelOverride)
	}

	return quotaGuardTarget{
		tenantID:         tenantID,
		ownerActorID:     placement.OwnerActorID,
		computerID:       placement.ComputerID,
		localRuntimeType: runtimeType,
		effectiveModel:   effectiveModel,
	}, true, nil
}

func evaluateAntigravityQuotaSnapshot(
	snapshot antigravityaccounts.Snapshot,
	effectiveModel string,
	threshold int,
) QuotaGuardDecision {
	account, found := selectActiveAntigravityAccount(snapshot)
	if !found || len(account.QuotaBuckets) == 0 {
		return QuotaGuardDecision{Available: false}
	}
	bucket, ok := selectQuotaBucket(account.QuotaBuckets, effectiveModel)
	if !ok {
		return QuotaGuardDecision{Available: false}
	}
	used := bucket.UsedPercent
	if used < 0 {
		used = 0
	}
	if used > 100 {
		used = 100
	}
	decision := QuotaGuardDecision{
		Available:        true,
		Blocked:          used >= threshold,
		UsedPercent:      used,
		ThresholdPercent: threshold,
		Bucket:           strings.TrimSpace(bucket.Bucket),
		Window:           strings.TrimSpace(bucket.Window),
		ResetsAt:         bucket.ResetsAt,
	}
	if decision.Blocked {
		decision.Detail = formatQuotaGuardDetail(decision)
	}
	return decision
}

func selectActiveAntigravityAccount(snapshot antigravityaccounts.Snapshot) (antigravityaccounts.Account, bool) {
	if len(snapshot.Accounts) == 0 {
		return antigravityaccounts.Account{}, false
	}
	curID := strings.TrimSpace(snapshot.CurrentAccount.AccountID)
	if curID != "" {
		for _, acct := range snapshot.Accounts {
			if strings.TrimSpace(acct.ID) == curID {
				return acct, true
			}
		}
	}
	for _, acct := range snapshot.Accounts {
		if acct.IsActive {
			return acct, true
		}
	}
	for _, acct := range snapshot.Accounts {
		if acct.IsSelected != nil && *acct.IsSelected {
			return acct, true
		}
	}
	if len(snapshot.Accounts) == 1 && snapshot.CurrentAccount.Present {
		return snapshot.Accounts[0], true
	}
	return antigravityaccounts.Account{}, false
}

func preferredQuotaBucketFamily(effectiveModel string) string {
	lower := strings.ToLower(strings.TrimSpace(effectiveModel))
	if lower == "" || lower == "antigravity-default" {
		return ""
	}
	switch {
	case strings.Contains(lower, "claude"),
		strings.Contains(lower, "anthropic"),
		strings.Contains(lower, "gpt"),
		strings.Contains(lower, "openai"),
		strings.Contains(lower, "deepseek"),
		strings.Contains(lower, "3p"),
		strings.HasPrefix(lower, "o1"),
		strings.HasPrefix(lower, "o3"),
		strings.HasPrefix(lower, "o4"):
		return "3p"
	case strings.Contains(lower, "gemini"):
		return "gemini"
	default:
		return ""
	}
}

func selectQuotaBucket(buckets []antigravityaccounts.QuotaBucket, effectiveModel string) (antigravityaccounts.QuotaBucket, bool) {
	if len(buckets) == 0 {
		return antigravityaccounts.QuotaBucket{}, false
	}
	family := preferredQuotaBucketFamily(effectiveModel)
	if family != "" {
		var matched []antigravityaccounts.QuotaBucket
		for _, b := range buckets {
			name := strings.ToLower(strings.TrimSpace(b.Bucket))
			if name == family || name == "all" {
				matched = append(matched, b)
			}
		}
		if len(matched) > 0 {
			return highestUsageQuotaBucket(matched), true
		}
	}
	return highestUsageQuotaBucket(buckets), true
}

func highestUsageQuotaBucket(buckets []antigravityaccounts.QuotaBucket) antigravityaccounts.QuotaBucket {
	best := buckets[0]
	for _, b := range buckets[1:] {
		if b.UsedPercent > best.UsedPercent {
			best = b
			continue
		}
		if b.UsedPercent == best.UsedPercent && b.ResetsAt != nil {
			if best.ResetsAt == nil || b.ResetsAt.After(*best.ResetsAt) {
				best = b
			}
		}
	}
	return best
}

// formatQuotaGuardDetail formats a plain-language English receipt prefixed
// with QuotaGuardDetailPrefix so clients can detect quota-guard deferrals
// reliably and localize presentation without schema or contract changes.
func formatQuotaGuardDetail(d QuotaGuardDecision) string {
	threshold := d.ThresholdPercent
	if threshold <= 0 {
		threshold = DefaultQuotaGuardThresholdPercent
	}
	if d.ResetsAt != nil && !d.ResetsAt.IsZero() {
		return formatFireDetail(fmt.Sprintf(
			"%s current usage is %d%% (>=%d%% protection threshold); deferred automatically and will resume after reset at %s.",
			QuotaGuardDetailPrefix,
			d.UsedPercent,
			threshold,
			d.ResetsAt.UTC().Format(time.RFC3339),
		))
	}
	return formatFireDetail(fmt.Sprintf(
		"%s current usage is %d%% (>=%d%% protection threshold); deferred this cycle.",
		QuotaGuardDetailPrefix,
		d.UsedPercent,
		threshold,
	))
}

// QuotaGuardDeferUntil returns the deterministic auto-resume timestamp
// (ResetsAt + 30..45s jitter via DeterministicQuotaResumeAt) when decision
// blocks execution and carries a valid ResetsAt within 7 days of now.
// Returns nil when ResetsAt is absent, already past, or beyond 7 days so the
// scheduler falls back to skipping normally to the next cycle.
func QuotaGuardDeferUntil(routineID string, decision QuotaGuardDecision, now time.Time) *time.Time {
	if !decision.Blocked || decision.ResetsAt == nil || decision.ResetsAt.IsZero() {
		return nil
	}
	nowUTC := now.UTC()
	resetsAt := decision.ResetsAt.UTC()
	if !resetsAt.After(nowUTC) || resetsAt.Sub(nowUTC) > taskexecution.MaxQuotaResumeHorizon {
		return nil
	}
	resumeAt := taskexecution.DeterministicQuotaResumeAt(routineID, resetsAt, nowUTC)
	return &resumeAt
}
