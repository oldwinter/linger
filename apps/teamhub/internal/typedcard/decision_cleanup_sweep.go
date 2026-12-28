package typedcard

import (
	"context"
	"encoding/json"
	"errors"
	"time"
)

const (
	skillPublishCleanupSweepLookback = 24 * time.Hour
	skillPublishCleanupSweepLimit    = 200
)

func isTerminalCleanupStatus(status string) bool {
	return status == "failed" || status == "denied" || status == "expired"
}

func shouldRunDecisionCleanup(kind, status string, view, request, answer []byte) bool {
	switch status {
	case "failed":
		return VerifyApprovedDecisionPayloadLock(kind, view, request, answer) == nil
	case "denied", "expired":
		return VerifyDecisionPayloadLock(kind, view, request, answer) == nil
	default:
		return false
	}
}

// SweepPendingSkillPublishCleanups retries in-process failed cleanups and scans
// recent terminal non-succeeded Skill publish decisions (failed, denied, or
// expired) in PostgreSQL so staged package blobs left behind by lock timeouts
// or transient storage errors are idempotently reclaimed once contention clears.
func (s *Service) SweepPendingSkillPublishCleanups(ctx context.Context) (int, error) {
	if s == nil {
		return 0, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}

	s.mu.RLock()
	hasAgentChangeHook := s.cleanups[DecisionKindAgentChange] != nil
	pending := make([]pendingDecisionCleanup, 0, len(s.pendingCleanups))
	for _, entry := range s.pendingCleanups {
		pending = append(pending, entry)
	}
	s.mu.RUnlock()

	attempted := make(map[string]struct{}, len(pending))
	var (
		cleaned int
		errs    error
	)
	for _, entry := range pending {
		if ctx.Err() != nil {
			errs = errors.Join(errs, ctx.Err())
			return cleaned, errs
		}
		attempted[entry.decisionID] = struct{}{}
		if err := s.runDecisionCleanup(ctx, entry.kind, entry.tenantID, entry.decisionID, entry.status, entry.request); err != nil {
			errs = errors.Join(errs, err)
			continue
		}
		cleaned++
	}

	if s.pool == nil || !hasAgentChangeHook {
		return cleaned, errs
	}

	rows, err := s.pool.Query(ctx, `SELECT id, tenant_id, status, view, request, answer
FROM decisions
WHERE kind = $1
  AND status IN ('failed', 'denied', 'expired')
  AND finished_at >= clock_timestamp() - make_interval(secs => $2::float8)
  AND jsonb_typeof(request->'skill_publish'->'staged_files') = 'array'
  AND jsonb_array_length(request->'skill_publish'->'staged_files') > 0
ORDER BY finished_at DESC
LIMIT $3`,
		DecisionKindAgentChange,
		skillPublishCleanupSweepLookback.Seconds(),
		skillPublishCleanupSweepLimit,
	)
	if err != nil {
		return cleaned, errors.Join(errs, err)
	}
	type sweepCandidate struct {
		ID       string
		TenantID string
		Status   string
		View     json.RawMessage
		Request  json.RawMessage
		Answer   json.RawMessage
	}
	var candidates []sweepCandidate
	for rows.Next() {
		var item sweepCandidate
		if scanErr := rows.Scan(&item.ID, &item.TenantID, &item.Status, &item.View, &item.Request, &item.Answer); scanErr != nil {
			rows.Close()
			return cleaned, errors.Join(errs, scanErr)
		}
		candidates = append(candidates, item)
	}
	rowsErr := rows.Err()
	rows.Close()
	if rowsErr != nil {
		return cleaned, errors.Join(errs, rowsErr)
	}

	for _, item := range candidates {
		if ctx.Err() != nil {
			errs = errors.Join(errs, ctx.Err())
			break
		}
		if _, done := attempted[item.ID]; done {
			continue
		}
		if !shouldRunDecisionCleanup(DecisionKindAgentChange, item.Status, item.View, item.Request, item.Answer) {
			continue
		}
		if err := s.runDecisionCleanup(ctx, DecisionKindAgentChange, item.TenantID, item.ID, item.Status, item.Request); err != nil {
			errs = errors.Join(errs, err)
			continue
		}
		cleaned++
	}
	return cleaned, errs
}
