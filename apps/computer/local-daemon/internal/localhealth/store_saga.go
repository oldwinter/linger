package localhealth

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
)

// SnapshotRecord stores the full tuning_snapshots row including Saga JSON payloads.
type SnapshotRecord struct {
	Snapshot              TuningSnapshot
	DaemonConfigGenBefore int64
	DaemonConfigGenAfter  *int64
	BeforeStateJSON       string
	DiffSteps             []MutationStep
	AfterStateJSON        string
	AutoRollbackGuard     AutoRollbackGuard
	UpdatedAtMs           int64
	LeaseExpiresAtMs      int64
}

// VerificationRecord stores the full tuning_verifications row.
type VerificationRecord struct {
	Verification   Verification
	VerdictSummary string
}

// WindowAggregate extends WindowMetrics with detailed breakdowns for rules and verification.
type WindowAggregate struct {
	Metrics             WindowMetrics
	RequestCount        int64
	LongPromptTurns     int64
	ThinkingTurns       int64
	KVDegradedCount     int64
	ColdLoadCount       int64
	ColdLoadMsSum       int64
	ColdLoadFailCount   int64
	QueueYieldCount     int64
	EvictionCount       int64
	ErrorCount          int64
	UserCancelCount     int64
	ActiveHours         float64
	MemPressureHours    int64
	ForcedOvercommit    int64
	DeviceFallbackCount int64
	HourlyDecodeSeries  []float64
	HourlyTTFTSeries    []float64
	HourlyQueueSeries   []float64
	HourlyCacheSeries   []float64
}

// ComputeWindowAggregate computes exact metrics over [startMs, endMs).
// Hours fully inside [startMs, endMs) use fast SQL aggregates; boundary hours
// straddling startMs or endMs filter timestamped TurnSamples so mid-hour
// tuning boundaries (e.g. 14:30 UTC + 5m warmup) never leak across windows.
func (s *Store) ComputeWindowAggregate(startMs, endMs int64, modelID string) (WindowAggregate, error) {
	buckets, err := s.QueryHourlyBuckets(startMs, endMs, modelID)
	if err != nil {
		return WindowAggregate{}, err
	}
	incidents, err := s.ListIncidents(startMs, endMs, modelID)
	if err != nil {
		return WindowAggregate{}, err
	}
	return aggregateBucketsAndIncidents(buckets, incidents, startMs, endMs), nil
}

func aggregateBucketsAndIncidents(buckets []HourlyBucket, incidents []IncidentRecord, startMs, endMs int64) WindowAggregate {
	var agg WindowAggregate
	var decodeSum, ttftSum, queuedSum float64
	var decodeCnt, ttftCnt, queuedCnt int64
	var promptTok, cachedTok, completionTok, reasoningTok int64
	var hourlyKVDegraded, incidentKVDegraded int64
	var decodeSamples, ttftSamples, queuedSamples []float64
	activeHourSet := make(map[int64]struct{})
	memPressureHourSet := make(map[int64]struct{})
	hourDecodeSum := make(map[int64]float64)
	hourDecodeCnt := make(map[int64]int64)
	hourTTFTSum := make(map[int64]float64)
	hourTTFTCnt := make(map[int64]int64)
	hourQueueMax := make(map[int64]float64)
	hourPrompt := make(map[int64]int64)
	hourCached := make(map[int64]int64)
	var orderedHours []int64

	recordHour := func(hr int64) {
		if _, ok := activeHourSet[hr]; !ok {
			activeHourSet[hr] = struct{}{}
			orderedHours = append(orderedHours, hr)
		}
	}

	for _, b := range buckets {
		hrStartMs := b.HourEpoch * 1000
		hrEndMs := hrStartMs + 3600*1000
		if hrEndMs <= startMs || hrStartMs >= endMs {
			continue
		}
		isBoundary := hrStartMs < startMs || hrEndMs > endMs
		if isBoundary && len(b.TurnSamples) > 0 {
			matchedAny := false
			for _, ts := range b.TurnSamples {
				if ts.TsMs < startMs || ts.TsMs >= endMs {
					continue
				}
				matchedAny = true
				recordHour(b.HourEpoch)
				agg.RequestCount++
				if ts.Valid {
					agg.Metrics.ValidTurns++
					if ts.PromptTokens >= longPromptThresholdTokens {
						agg.LongPromptTurns++
					}
					promptTok += ts.PromptTokens
					cachedTok += ts.CachedTokens
					completionTok += ts.CompletionTokens
					reasoningTok += ts.ReasoningTokens
					if ts.ReasoningTokens > 0 {
						agg.ThinkingTurns++
					}
					hourPrompt[b.HourEpoch] += ts.PromptTokens
					hourCached[b.HourEpoch] += ts.CachedTokens
				}
				if ts.DecodeTokS > 0 {
					decodeSum += ts.DecodeTokS
					decodeCnt++
					decodeSamples = append(decodeSamples, ts.DecodeTokS)
					hourDecodeSum[b.HourEpoch] += ts.DecodeTokS
					hourDecodeCnt[b.HourEpoch]++
				}
				if ts.TTFTMs > 0 {
					ttftSum += ts.TTFTMs
					ttftCnt++
					ttftSamples = append(ttftSamples, ts.TTFTMs)
					hourTTFTSum[b.HourEpoch] += ts.TTFTMs
					hourTTFTCnt[b.HourEpoch]++
				}
				if ts.HasQueued || ts.QueuedMs > 0 {
					queuedSum += float64(ts.QueuedMs)
					queuedCnt++
					queuedSamples = append(queuedSamples, float64(ts.QueuedMs))
					if float64(ts.QueuedMs) > hourQueueMax[b.HourEpoch] {
						hourQueueMax[b.HourEpoch] = float64(ts.QueuedMs)
					}
				}
				if ts.IsError {
					agg.ErrorCount++
				}
				if ts.IsUserCancel {
					agg.UserCancelCount++
				}
				if ts.IsStandbyReject {
					agg.Metrics.StandbyRejectCount++
				}
				if ts.IsColdLoad {
					agg.ColdLoadCount++
					agg.ColdLoadMsSum += ts.ColdLoadMs
				}
				if ts.IsColdLoadFail {
					agg.ColdLoadFailCount++
				}
				if ts.IsEviction {
					agg.EvictionCount++
				}
				if ts.IsKVDegraded {
					hourlyKVDegraded++
				}
				if ts.IsQueueYield {
					agg.QueueYieldCount++
				}
			}
			if b.MemPressureWarn > 0 && (matchedAny || (hrStartMs >= startMs && hrStartMs < endMs)) {
				memPressureHourSet[b.HourEpoch] = struct{}{}
			}
			continue
		}
		if isBoundary && len(b.TurnSamples) == 0 {
			// Pure memory-pressure hour marker (zero turns) counts whenever its hour starts inside [startMs, endMs).
			if b.MemPressureWarn > 0 && b.RequestCount == 0 && b.ValidTurnCount == 0 {
				if hrStartMs >= startMs && hrStartMs < endMs {
					memPressureHourSet[b.HourEpoch] = struct{}{}
				}
				continue
			}
			// Synthetic pre-aggregated hourly row without per-turn timestamps:
			// exclude any straddling boundary hour (left or right) to prevent split-hour leakage.
			if hrStartMs < startMs || hrEndMs > endMs {
				continue
			}
		}

		recordHour(b.HourEpoch)
		if b.MemPressureWarn > 0 {
			memPressureHourSet[b.HourEpoch] = struct{}{}
		}
		agg.RequestCount += b.RequestCount
		agg.Metrics.ValidTurns += b.ValidTurnCount
		agg.LongPromptTurns += b.LongPromptTurnCount
		promptTok += b.PromptTokens
		cachedTok += b.CachedTokens
		completionTok += b.CompletionTokens
		reasoningTok += b.ReasoningTokens
		agg.ThinkingTurns += b.ThinkingTurnCount
		decodeSum += b.DecodeTokSSum
		decodeCnt += b.DecodeTokSCount
		ttftSum += b.TTFTMsSum
		ttftCnt += b.TTFTMsCount
		queuedSum += b.QueuedMsSum
		queuedCnt += b.QueuedCount
		agg.ErrorCount += b.ErrorCount
		agg.UserCancelCount += b.UserCancelCount
		agg.Metrics.StandbyRejectCount += b.StandbyRejectCount
		agg.ColdLoadCount += b.ColdLoadCount
		agg.ColdLoadMsSum += b.ColdLoadMsSum
		agg.ColdLoadFailCount += b.ColdLoadFailCount
		agg.EvictionCount += b.EvictionCount
		hourlyKVDegraded += b.KVDegradedCount
		agg.QueueYieldCount += b.QueueYieldCount

		hourPrompt[b.HourEpoch] += b.PromptTokens
		hourCached[b.HourEpoch] += b.CachedTokens
		hourDecodeSum[b.HourEpoch] += b.DecodeTokSSum
		hourDecodeCnt[b.HourEpoch] += b.DecodeTokSCount
		hourTTFTSum[b.HourEpoch] += b.TTFTMsSum
		hourTTFTCnt[b.HourEpoch] += b.TTFTMsCount
		if float64(b.QueuedMsMax) > hourQueueMax[b.HourEpoch] {
			hourQueueMax[b.HourEpoch] = float64(b.QueuedMsMax)
		}

		if len(b.TurnSamples) > 0 {
			for _, ts := range b.TurnSamples {
				if ts.DecodeTokS > 0 {
					decodeSamples = append(decodeSamples, ts.DecodeTokS)
				}
				if ts.TTFTMs > 0 {
					ttftSamples = append(ttftSamples, ts.TTFTMs)
				}
				if ts.HasQueued || ts.QueuedMs > 0 {
					queuedSamples = append(queuedSamples, float64(ts.QueuedMs))
				}
			}
		} else {
			if b.DecodeTokSCount > 0 {
				decodeSamples = append(decodeSamples, b.DecodeTokSSum/float64(b.DecodeTokSCount))
			}
			if b.TTFTMsCount > 0 {
				ttftSamples = append(ttftSamples, b.TTFTMsSum/float64(b.TTFTMsCount))
			}
			if b.QueuedCount > 0 {
				avgQ := b.QueuedMsSum / float64(b.QueuedCount)
				queuedSamples = append(queuedSamples, avgQ)
				if b.QueuedMsMax > 0 && float64(b.QueuedMsMax) > avgQ {
					queuedSamples = append(queuedSamples, float64(b.QueuedMsMax))
				}
			}
		}
	}

	for _, inc := range incidents {
		switch inc.Kind {
		case IncidentOOMStepdown:
			agg.Metrics.OOMStepdownCount++
		case IncidentForcedOvercommit:
			agg.ForcedOvercommit++
		case IncidentThermalThrottle:
			agg.Metrics.ThermalThrottleCount++
		case IncidentOMLXStall:
			agg.Metrics.OMLXStallCount++
		case IncidentDeviceFallback:
			agg.DeviceFallbackCount++
		case IncidentSoftYield:
			agg.QueueYieldCount++
		case IncidentKVDegraded:
			incidentKVDegraded++
		}
	}
	agg.KVDegradedCount = max(hourlyKVDegraded, incidentKVDegraded)

	agg.ActiveHours = float64(len(activeHourSet))
	agg.MemPressureHours = int64(len(memPressureHourSet))

	if decodeCnt > 0 {
		v := round1(decodeSum / float64(decodeCnt))
		agg.Metrics.DecodeTokSAvg = &v
	}
	agg.Metrics.DecodeTokSP50 = calcPercentile(decodeSamples, 0.50)
	agg.Metrics.DecodeTokSP95 = calcPercentile(decodeSamples, 0.95)
	agg.Metrics.TTFTMsP50 = calcPercentile(ttftSamples, 0.50)
	agg.Metrics.TTFTMsP95 = calcPercentile(ttftSamples, 0.95)
	agg.Metrics.QueuedMsP95 = calcPercentile(queuedSamples, 0.95)

	if promptTok > 0 {
		pct := round1(min(100, (float64(cachedTok)/float64(promptTok))*100))
		agg.Metrics.CacheHitRatePct = &pct
	}
	denom := max(agg.RequestCount, agg.Metrics.ValidTurns)
	if denom > 0 {
		agg.Metrics.ErrorRatePct = round1(min(100, (float64(agg.ErrorCount)/float64(denom))*100))
		agg.Metrics.UserCancelRatePct = round1(min(100, (float64(agg.UserCancelCount)/float64(denom))*100))
		agg.Metrics.ColdLoadRatePct = round1(min(100, (float64(agg.ColdLoadCount)/float64(denom))*100))
	}
	if reasoningTok+completionTok > 0 && agg.ThinkingTurns > 0 {
		pct := round1(min(100, (float64(reasoningTok)/float64(reasoningTok+completionTok))*100))
		agg.Metrics.ReasoningTokenRatioPct = &pct
	}

	agg.HourlyDecodeSeries = make([]float64, 0, len(orderedHours))
	agg.HourlyTTFTSeries = make([]float64, 0, len(orderedHours))
	agg.HourlyQueueSeries = make([]float64, 0, len(orderedHours))
	agg.HourlyCacheSeries = make([]float64, 0, len(orderedHours))
	for _, hr := range orderedHours {
		if c := hourDecodeCnt[hr]; c > 0 {
			agg.HourlyDecodeSeries = append(agg.HourlyDecodeSeries, round1(hourDecodeSum[hr]/float64(c)))
		}
		if c := hourTTFTCnt[hr]; c > 0 {
			agg.HourlyTTFTSeries = append(agg.HourlyTTFTSeries, round1(hourTTFTSum[hr]/float64(c)))
		}
		if q := hourQueueMax[hr]; q > 0 {
			agg.HourlyQueueSeries = append(agg.HourlyQueueSeries, round1(q))
		}
		if p := hourPrompt[hr]; p > 0 {
			agg.HourlyCacheSeries = append(agg.HourlyCacheSeries, round1(min(100, (float64(hourCached[hr])/float64(p))*100)))
		}
	}
	return agg
}

// CreateSnapshot inserts a new tuning_snapshots row.
func (s *Store) CreateSnapshot(rec SnapshotRecord) error {
	snap := normalizeSnapshot(rec.Snapshot)
	fidsJSON, _ := json.Marshal(snap.FindingIDs)
	diffJSON, _ := json.Marshal(rec.DiffSteps)
	guardJSON, _ := json.Marshal(rec.AutoRollbackGuard)
	updatedAtMs := rec.UpdatedAtMs
	if updatedAtMs <= 0 {
		updatedAtMs = snap.CreatedAtMs
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.Exec(`
INSERT INTO tuning_snapshots (
    snapshot_id, idempotency_key, report_id, finding_ids_json, computer_id,
    execution_mode, status, daemon_config_gen_before, daemon_config_gen_after,
    before_state_json, diff_json, after_state_json, auto_rollback_guard_json,
    error_detail, created_at_ms, updated_at_ms, lease_expires_at_ms,
    applied_at_ms, rolled_back_at_ms, rollback_reason
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		snap.SnapshotID, snap.IdempotencyKey, snap.ReportID, string(fidsJSON), snap.ComputerID,
		snap.ExecutionMode, snap.Status, rec.DaemonConfigGenBefore, nullInt64(rec.DaemonConfigGenAfter),
		rec.BeforeStateJSON, string(diffJSON), nullString(ptrString(rec.AfterStateJSON)), string(guardJSON),
		derefStr(snap.ErrorDetail), snap.CreatedAtMs, updatedAtMs, rec.LeaseExpiresAtMs,
		nullInt64(snap.AppliedAtMs), nullInt64(snap.RolledBackAtMs), derefStr(snap.RollbackReason),
	)
	return err
}

// UpdateSnapshot persists updated status, steps, states, lease, and timestamps.
func (s *Store) UpdateSnapshot(rec SnapshotRecord) error {
	snap := normalizeSnapshot(rec.Snapshot)
	diffJSON, _ := json.Marshal(rec.DiffSteps)
	updatedAtMs := rec.UpdatedAtMs
	if updatedAtMs <= 0 {
		updatedAtMs = s.now().UnixMilli()
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.Exec(`
UPDATE tuning_snapshots SET
    status=?, daemon_config_gen_after=?, diff_json=?, after_state_json=?,
    error_detail=?, updated_at_ms=?, lease_expires_at_ms=?,
    applied_at_ms=?, rolled_back_at_ms=?, rollback_reason=?
WHERE snapshot_id=?`,
		snap.Status, nullInt64(rec.DaemonConfigGenAfter), string(diffJSON),
		nullString(ptrString(rec.AfterStateJSON)), derefStr(snap.ErrorDetail),
		updatedAtMs, rec.LeaseExpiresAtMs,
		nullInt64(snap.AppliedAtMs), nullInt64(snap.RolledBackAtMs),
		derefStr(snap.RollbackReason), snap.SnapshotID,
	)
	return err
}

// GetSnapshot returns a snapshot by snapshot_id.
func (s *Store) GetSnapshot(snapshotID string) (SnapshotRecord, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row := s.db.QueryRow(selectSnapshotSQL+` WHERE snapshot_id = ?`, snapshotID)
	rec, err := scanSnapshotRecord(row)
	if errors.Is(err, sql.ErrNoRows) {
		return SnapshotRecord{}, false, nil
	}
	return rec, err == nil, err
}

// GetSnapshotByIdempotencyKey returns a snapshot matching idempotency_key.
func (s *Store) GetSnapshotByIdempotencyKey(key string) (SnapshotRecord, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row := s.db.QueryRow(selectSnapshotSQL+` WHERE idempotency_key = ?`, key)
	rec, err := scanSnapshotRecord(row)
	if errors.Is(err, sql.ErrNoRows) {
		return SnapshotRecord{}, false, nil
	}
	return rec, err == nil, err
}

// ListSnapshots returns recent snapshots newest first.
func (s *Store) ListSnapshots(computerID string, limit int) ([]SnapshotRecord, error) {
	if limit <= 0 || limit > 32 {
		limit = 20
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	q := selectSnapshotSQL
	var args []any
	if strings.TrimSpace(computerID) != "" {
		q += ` WHERE computer_id = ?`
		args = append(args, strings.TrimSpace(computerID))
	}
	q += ` ORDER BY created_at_ms DESC LIMIT ?`
	args = append(args, limit)
	rows, err := s.db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := []SnapshotRecord{}
	for rows.Next() {
		rec, err := scanSnapshotRecord(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

// ListUnfinishedSnapshots returns snapshots in pending_apply/applying/rolling_back.
func (s *Store) ListUnfinishedSnapshots() ([]SnapshotRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rows, err := s.db.Query(selectSnapshotSQL+` WHERE status IN (?, ?, ?) ORDER BY created_at_ms ASC`,
		SnapshotStatusPendingApply, SnapshotStatusApplying, SnapshotStatusRollingBack)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := []SnapshotRecord{}
	for rows.Next() {
		rec, err := scanSnapshotRecord(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

// HasInFlightSnapshot reports whether any snapshot is in the given statuses.
func (s *Store) HasInFlightSnapshot(computerID string, statuses ...string) (bool, error) {
	if len(statuses) == 0 {
		return false, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	placeholders := make([]string, len(statuses))
	args := make([]any, 0, len(statuses)+1)
	args = append(args, computerID)
	for i, st := range statuses {
		placeholders[i] = "?"
		args = append(args, st)
	}
	var cnt int
	err := s.db.QueryRow(
		`SELECT COUNT(1) FROM tuning_snapshots WHERE computer_id = ? AND status IN (`+strings.Join(placeholders, ",")+`)`,
		args...,
	).Scan(&cnt)
	return cnt > 0, err
}

// HasAppliedSnapshot reports whether any applied snapshot exists for computerID.
func (s *Store) HasAppliedSnapshot(computerID string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	q := `SELECT COUNT(1) FROM tuning_snapshots WHERE status = ?`
	args := []any{SnapshotStatusApplied}
	if trimmed := strings.TrimSpace(computerID); trimmed != "" {
		q += ` AND computer_id = ?`
		args = append(args, trimmed)
	}
	var cnt int
	err := s.db.QueryRow(q, args...).Scan(&cnt)
	return cnt > 0, err
}

const selectSnapshotSQL = `
SELECT snapshot_id, idempotency_key, report_id, finding_ids_json, computer_id,
       execution_mode, status, daemon_config_gen_before, daemon_config_gen_after,
       before_state_json, diff_json, after_state_json, auto_rollback_guard_json,
       error_detail, created_at_ms, updated_at_ms, lease_expires_at_ms,
       applied_at_ms, rolled_back_at_ms, rollback_reason
FROM tuning_snapshots`

func scanSnapshotRecord(row rowScanner) (SnapshotRecord, error) {
	var rec SnapshotRecord
	var fidsRaw, diffRaw, guardRaw, errDetail, rbReason string
	var genAfter, appliedAt, rolledBackAt sql.NullInt64
	var afterState sql.NullString
	if err := row.Scan(
		&rec.Snapshot.SnapshotID, &rec.Snapshot.IdempotencyKey, &rec.Snapshot.ReportID,
		&fidsRaw, &rec.Snapshot.ComputerID, &rec.Snapshot.ExecutionMode, &rec.Snapshot.Status,
		&rec.DaemonConfigGenBefore, &genAfter, &rec.BeforeStateJSON, &diffRaw, &afterState,
		&guardRaw, &errDetail, &rec.Snapshot.CreatedAtMs, &rec.UpdatedAtMs, &rec.LeaseExpiresAtMs,
		&appliedAt, &rolledBackAt, &rbReason,
	); err != nil {
		return SnapshotRecord{}, err
	}
	if rec.UpdatedAtMs <= 0 {
		rec.UpdatedAtMs = rec.Snapshot.CreatedAtMs
	}
	_ = json.Unmarshal([]byte(fidsRaw), &rec.Snapshot.FindingIDs)
	_ = json.Unmarshal([]byte(diffRaw), &rec.DiffSteps)
	_ = json.Unmarshal([]byte(guardRaw), &rec.AutoRollbackGuard)
	rec.DaemonConfigGenAfter = ptrInt64(genAfter)
	rec.Snapshot.AppliedAtMs = ptrInt64(appliedAt)
	rec.Snapshot.RolledBackAtMs = ptrInt64(rolledBackAt)
	rec.Snapshot.RollbackReason = ptrString(rbReason)
	rec.Snapshot.ErrorDetail = ptrString(errDetail)
	if afterState.Valid {
		rec.AfterStateJSON = afterState.String
	}
	diffs := make([]ParamDiff, 0, len(rec.DiffSteps))
	for _, st := range rec.DiffSteps {
		diffs = append(diffs, ParamDiff{
			KnobKey:     st.KnobKey,
			Layer:       st.Layer,
			TargetID:    ptrString(st.TargetID),
			BeforeValue: st.BeforeValue,
			AfterValue:  st.AfterValue,
			Unit:        ptrString(st.Unit),
		})
	}
	rec.Snapshot.ParamDiffs = diffs
	rec.Snapshot.CanRollback = rec.Snapshot.Status == SnapshotStatusApplied || rec.Snapshot.Status == SnapshotStatusFailedNeedsReconcile
	rec.Snapshot = normalizeSnapshot(rec.Snapshot)
	return rec, nil
}

// UpsertVerification inserts or updates a tuning_verifications row.
func (s *Store) UpsertVerification(rec VerificationRecord) error {
	v := normalizeVerification(rec.Verification)
	baseJSON, _ := json.Marshal(v.BaselineMetrics)
	postJSON, _ := json.Marshal(v.PostMetrics)
	deltaJSON, _ := json.Marshal(v.Deltas)
	rbRec, autoRB := 0, 0
	if v.RollbackRecommended {
		rbRec = 1
	}
	if v.AutoRollbackTriggered {
		autoRB = 1
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.Exec(`
INSERT INTO tuning_verifications (
    verification_id, snapshot_id, report_id, computer_id,
    baseline_start_ms, baseline_end_ms, baseline_metrics_json,
    eval_start_ms, eval_target_end_ms, min_post_turns,
    post_metrics_json, delta_json, verdict, verdict_summary,
    rollback_recommended, auto_rollback_triggered, evaluated_at_ms, updated_at_ms
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(snapshot_id) DO UPDATE SET
    post_metrics_json=excluded.post_metrics_json, delta_json=excluded.delta_json,
    verdict=excluded.verdict, verdict_summary=excluded.verdict_summary,
    rollback_recommended=excluded.rollback_recommended,
    auto_rollback_triggered=excluded.auto_rollback_triggered,
    evaluated_at_ms=excluded.evaluated_at_ms, updated_at_ms=excluded.updated_at_ms`,
		v.VerificationID, v.SnapshotID, v.ReportID, v.ComputerID,
		v.BaselineStartMs, v.BaselineEndMs, string(baseJSON),
		v.EvalStartMs, v.EvalTargetEndMs, v.MinPostTurns,
		string(postJSON), string(deltaJSON), v.Verdict, rec.VerdictSummary,
		rbRec, autoRB, nullInt64(v.EvaluatedAtMs), v.UpdatedAtMs,
	)
	return err
}

// GetVerificationBySnapshot returns the verification associated with snapshotID.
func (s *Store) GetVerificationBySnapshot(snapshotID string) (VerificationRecord, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row := s.db.QueryRow(selectVerificationSQL+` WHERE snapshot_id = ?`, snapshotID)
	rec, err := scanVerificationRecord(row)
	if errors.Is(err, sql.ErrNoRows) {
		return VerificationRecord{}, false, nil
	}
	return rec, err == nil, err
}

// LatestVerification returns the most recent verification for computerID.
func (s *Store) LatestVerification(computerID string) (VerificationRecord, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	q := selectVerificationSQL
	var args []any
	if strings.TrimSpace(computerID) != "" {
		q += ` WHERE computer_id = ?`
		args = append(args, strings.TrimSpace(computerID))
	}
	q += ` ORDER BY updated_at_ms DESC LIMIT 1`
	rec, err := scanVerificationRecord(s.db.QueryRow(q, args...))
	if errors.Is(err, sql.ErrNoRows) {
		return VerificationRecord{}, false, nil
	}
	return rec, err == nil, err
}

// ListCollectingVerifications returns all verifications currently in collecting state.
func (s *Store) ListCollectingVerifications(computerID string) ([]VerificationRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	q := selectVerificationSQL + ` WHERE verdict = ?`
	args := []any{VerdictCollecting}
	if strings.TrimSpace(computerID) != "" {
		q += ` AND computer_id = ?`
		args = append(args, strings.TrimSpace(computerID))
	}
	rows, err := s.db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := []VerificationRecord{}
	for rows.Next() {
		rec, err := scanVerificationRecord(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

const selectVerificationSQL = `
SELECT verification_id, snapshot_id, report_id, computer_id,
       baseline_start_ms, baseline_end_ms, baseline_metrics_json,
       eval_start_ms, eval_target_end_ms, min_post_turns,
       post_metrics_json, delta_json, verdict, verdict_summary,
       rollback_recommended, auto_rollback_triggered, evaluated_at_ms, updated_at_ms
FROM tuning_verifications`

func scanVerificationRecord(row rowScanner) (VerificationRecord, error) {
	var rec VerificationRecord
	var baseRaw, postRaw, deltaRaw string
	var rbRec, autoRB int
	var evalAt sql.NullInt64
	if err := row.Scan(
		&rec.Verification.VerificationID, &rec.Verification.SnapshotID,
		&rec.Verification.ReportID, &rec.Verification.ComputerID,
		&rec.Verification.BaselineStartMs, &rec.Verification.BaselineEndMs, &baseRaw,
		&rec.Verification.EvalStartMs, &rec.Verification.EvalTargetEndMs, &rec.Verification.MinPostTurns,
		&postRaw, &deltaRaw, &rec.Verification.Verdict, &rec.VerdictSummary,
		&rbRec, &autoRB, &evalAt, &rec.Verification.UpdatedAtMs,
	); err != nil {
		return VerificationRecord{}, err
	}
	_ = json.Unmarshal([]byte(baseRaw), &rec.Verification.BaselineMetrics)
	_ = json.Unmarshal([]byte(postRaw), &rec.Verification.PostMetrics)
	_ = json.Unmarshal([]byte(deltaRaw), &rec.Verification.Deltas)
	rec.Verification.PostValidTurns = int(rec.Verification.PostMetrics.ValidTurns)
	rec.Verification.RollbackRecommended = rbRec != 0
	rec.Verification.AutoRollbackTriggered = autoRB != 0
	rec.Verification.EvaluatedAtMs = ptrInt64(evalAt)
	rec.Verification = normalizeVerification(rec.Verification)
	return rec, nil
}

func derefStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}
