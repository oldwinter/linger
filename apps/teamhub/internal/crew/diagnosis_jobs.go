package crew

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	defaultDiagnosisJobRetentionTTL = 10 * time.Minute
	defaultDiagnosisJobHardTimeout  = 180 * time.Second
	defaultMaxActiveDiagnosisJobs   = 256
	maxDiagnosisJobWaiters          = 64
	maxTrackedDiagnosisJobs         = 4096
	maxCrewIDRunes                  = 64
	minPruneTimerDelay              = 10 * time.Millisecond
)

var errDiagnosisPanicked = errors.New("crew diagnosis job panicked")

type diagnosisOwnerKey struct {
	tenantID     string
	ownerActorID string
}

type parsedDiagnoseParams struct {
	lens               httpapi.CrewTemplateLens
	templateIDs        []httpapi.CrewTemplateKind
	windowDays         int
	focusAreas         []httpapi.CrewLifeWheelArea
	focusPrompt        string
	reopenSuggestionID string
	paramsKey          string
}

type diagnosisSyncOutcome struct {
	resp httpapi.CrewDiagnoseResponse
	err  error
}

type diagnosisJobRecord struct {
	key       diagnosisOwnerKey
	paramsKey string
	job       httpapi.CrewDiagnosisJob
	cancel    context.CancelFunc
	done      chan struct{}

	// state flags guarded by Service.jobsMu
	cancelled      bool
	superseded     bool
	committing     bool
	committed      bool
	committedSugID string
	commitSettled  chan struct{}
	syncWaiters    map[chan diagnosisSyncOutcome]struct{}
}

func cloneDiagnosisJob(job httpapi.CrewDiagnosisJob) httpapi.CrewDiagnosisJob {
	out := job
	if job.TemplateIds != nil {
		cp := append([]httpapi.CrewTemplateKind{}, (*job.TemplateIds)...)
		out.TemplateIds = &cp
	}
	if job.FocusAreas != nil {
		cp := append([]httpapi.CrewLifeWheelArea{}, (*job.FocusAreas)...)
		out.FocusAreas = &cp
	}
	if job.HelperCount != nil {
		v := *job.HelperCount
		out.HelperCount = &v
	}
	if job.EvidenceCount != nil {
		v := *job.EvidenceCount
		out.EvidenceCount = &v
	}
	if job.SuggestionId != nil {
		v := *job.SuggestionId
		out.SuggestionId = &v
	}
	if job.ErrorCode != nil {
		v := *job.ErrorCode
		out.ErrorCode = &v
	}
	if job.ErrorMessage != nil {
		v := *job.ErrorMessage
		out.ErrorMessage = &v
	}
	return out
}

func parseDiagnoseRequest(req httpapi.CrewDiagnoseRequest) (parsedDiagnoseParams, error) {
	lens := httpapi.CrewTemplateLensAuto
	if req.TemplateLens != nil {
		if !validTemplateLens(*req.TemplateLens) {
			return parsedDiagnoseParams{}, ErrInvalid
		}
		lens = *req.TemplateLens
	}
	windowDays := DefaultWindowDays
	if req.WindowDays != nil {
		if *req.WindowDays < MinWindowDays || *req.WindowDays > MaxWindowDays {
			return parsedDiagnoseParams{}, ErrInvalid
		}
		windowDays = *req.WindowDays
	}
	focusAreas, err := normalizeFocusAreas(req.FocusAreas)
	if err != nil {
		return parsedDiagnoseParams{}, err
	}
	focusPrompt := ""
	if req.FocusPrompt != nil {
		if hasDisallowedControlOrInvalidUTF8(*req.FocusPrompt, true) {
			return parsedDiagnoseParams{}, ErrInvalid
		}
		focusPrompt = strings.TrimSpace(*req.FocusPrompt)
		if len([]rune(focusPrompt)) > 400 {
			return parsedDiagnoseParams{}, ErrInvalid
		}
	}
	reopenSuggestionID := ""
	if req.ReopenSuggestionId != nil {
		if hasDisallowedControlOrInvalidUTF8(*req.ReopenSuggestionId, false) {
			return parsedDiagnoseParams{}, ErrInvalid
		}
		reopenSuggestionID = strings.TrimSpace(*req.ReopenSuggestionId)
		if reopenSuggestionID == "" || len([]rune(reopenSuggestionID)) > maxCrewIDRunes || len(reopenSuggestionID) > maxCrewIDRunes {
			return parsedDiagnoseParams{}, ErrInvalid
		}
	}
	var templateIDs []httpapi.CrewTemplateKind
	if lens != httpapi.CrewTemplateLensAuto {
		tk := httpapi.CrewTemplateKind(lens)
		if validTemplateKind(tk) {
			templateIDs = []httpapi.CrewTemplateKind{tk}
		}
	}
	paramsKey := fmt.Sprintf(
		"lens=%s|window=%d|areas=%s|prompt=%s|reopen=%s",
		lens,
		windowDays,
		strings.Join(focusAreaStrings(focusAreas), ","),
		shortDigest(focusPrompt),
		shortDigest(reopenSuggestionID),
	)
	return parsedDiagnoseParams{
		lens:               lens,
		templateIDs:        templateIDs,
		windowDays:         windowDays,
		focusAreas:         focusAreas,
		focusPrompt:        focusPrompt,
		reopenSuggestionID: reopenSuggestionID,
		paramsKey:          paramsKey,
	}, nil
}

func (s *Service) diagnosisJobRetentionTTLLocked() time.Duration {
	if s != nil && s.jobRetentionTTL > 0 {
		return s.jobRetentionTTL
	}
	return defaultDiagnosisJobRetentionTTL
}

func (s *Service) diagnosisJobHardTimeoutLocked() time.Duration {
	if s != nil && s.jobHardTimeout > 0 {
		return s.jobHardTimeout
	}
	return defaultDiagnosisJobHardTimeout
}

func (s *Service) maxActiveDiagnosisJobsLocked() int {
	if s != nil && s.maxActiveJobs > 0 {
		return s.maxActiveJobs
	}
	return defaultMaxActiveDiagnosisJobs
}

func (s *Service) pruneExpiredDiagnosisJobsLocked(now time.Time) {
	ttl := s.diagnosisJobRetentionTTLLocked()
	for k, rec := range s.diagnosisJobs {
		if rec == nil {
			delete(s.diagnosisJobs, k)
			continue
		}
		if rec.job.Status == httpapi.CrewDiagnosisJobStatusRunning {
			continue
		}
		if now.Sub(rec.job.UpdatedAt) >= ttl {
			delete(s.diagnosisJobs, k)
		}
	}
	// Bound total memory deterministically by evicting the oldest terminal records first.
	if len(s.diagnosisJobs) > maxTrackedDiagnosisJobs {
		type terminalEntry struct {
			key       diagnosisOwnerKey
			updatedAt time.Time
		}
		terminals := make([]terminalEntry, 0, len(s.diagnosisJobs))
		for k, rec := range s.diagnosisJobs {
			if rec != nil && rec.job.Status != httpapi.CrewDiagnosisJobStatusRunning {
				terminals = append(terminals, terminalEntry{key: k, updatedAt: rec.job.UpdatedAt})
			}
		}
		sort.Slice(terminals, func(i, j int) bool {
			return terminals[i].updatedAt.Before(terminals[j].updatedAt)
		})
		for _, entry := range terminals {
			if len(s.diagnosisJobs) <= maxTrackedDiagnosisJobs {
				break
			}
			delete(s.diagnosisJobs, entry.key)
		}
	}
}

func (s *Service) schedulePruneTimerLocked(now time.Time) {
	if s == nil || s.closed || s.pruneTimer != nil {
		return
	}
	ttl := s.diagnosisJobRetentionTTLLocked()
	var earliestExpiry time.Time
	hasTerminal := false
	for _, rec := range s.diagnosisJobs {
		if rec == nil || rec.job.Status == httpapi.CrewDiagnosisJobStatusRunning {
			continue
		}
		exp := rec.job.UpdatedAt.Add(ttl)
		if !hasTerminal || exp.Before(earliestExpiry) {
			earliestExpiry = exp
			hasTerminal = true
		}
	}
	if !hasTerminal {
		return
	}
	delay := earliestExpiry.Sub(now)
	if delay < minPruneTimerDelay {
		delay = minPruneTimerDelay
	}
	s.pruneTimer = time.AfterFunc(delay, s.onPruneTimer)
}

func (s *Service) onPruneTimer() {
	if s == nil {
		return
	}
	now := s.clockNow()
	s.jobsMu.Lock()
	defer s.jobsMu.Unlock()
	if s.closed {
		s.pruneTimer = nil
		return
	}
	s.pruneTimer = nil
	s.pruneExpiredDiagnosisJobsLocked(now)
	s.schedulePruneTimerLocked(now)
}

func (s *Service) currentDiagnosisJob(tenantID, ownerActorID string) *httpapi.CrewDiagnosisJob {
	if s == nil {
		return nil
	}
	now := s.clockNow()
	key := diagnosisOwnerKey{tenantID: tenantID, ownerActorID: ownerActorID}
	s.jobsMu.Lock()
	defer s.jobsMu.Unlock()
	if s.diagnosisJobs == nil {
		return nil
	}
	s.pruneExpiredDiagnosisJobsLocked(now)
	rec := s.diagnosisJobs[key]
	if rec == nil {
		return nil
	}
	cp := cloneDiagnosisJob(rec.job)
	return &cp
}

func (s *Service) updateJobStage(rec *diagnosisJobRecord, stage httpapi.CrewDiagnosisJobStage) {
	if s == nil || rec == nil {
		return
	}
	now := s.clockNow()
	s.jobsMu.Lock()
	defer s.jobsMu.Unlock()
	if rec.job.Status != httpapi.CrewDiagnosisJobStatusRunning {
		return
	}
	rec.job.Stage = stage
	rec.job.UpdatedAt = now
}

func (s *Service) updateJobEvidenceCounts(rec *diagnosisJobRecord, helperCount, evidenceCount int) {
	if s == nil || rec == nil {
		return
	}
	now := s.clockNow()
	s.jobsMu.Lock()
	defer s.jobsMu.Unlock()
	if rec.job.Status != httpapi.CrewDiagnosisJobStatusRunning {
		return
	}
	hc := helperCount
	ec := evidenceCount
	rec.job.HelperCount = &hc
	rec.job.EvidenceCount = &ec
	rec.job.Stage = httpapi.CrewDiagnosisStageAnalyzingModel
	rec.job.UpdatedAt = now
}

func (s *Service) isJobStopped(rec *diagnosisJobRecord) bool {
	if s == nil || rec == nil {
		return false
	}
	s.jobsMu.Lock()
	defer s.jobsMu.Unlock()
	return rec.cancelled || rec.superseded || rec.job.Status != httpapi.CrewDiagnosisJobStatusRunning
}

func (s *Service) tryBeginJobCommit(rec *diagnosisJobRecord) error {
	if s == nil || rec == nil {
		return nil
	}
	s.jobsMu.Lock()
	defer s.jobsMu.Unlock()
	if rec.cancelled {
		return ErrDiagnosisCancelled
	}
	if rec.superseded {
		return wrapConflict(ErrSuggestionStale, "a newer diagnosis started while this diagnosis was running; rerun diagnosis")
	}
	if rec.job.Status != httpapi.CrewDiagnosisJobStatusRunning {
		return ErrDiagnosisCancelled
	}
	rec.committing = true
	if rec.commitSettled == nil {
		rec.commitSettled = make(chan struct{})
	}
	return nil
}

func (s *Service) releaseJobCommitLocked(rec *diagnosisJobRecord) {
	if rec == nil {
		return
	}
	rec.committing = false
	if rec.commitSettled != nil {
		close(rec.commitSettled)
		rec.commitSettled = nil
	}
}

func (s *Service) publishCommittedJob(rec *diagnosisJobRecord, sugID string) {
	if s == nil || rec == nil {
		return
	}
	now := s.clockNow()
	s.jobsMu.Lock()
	rec.committed = true
	rec.committedSugID = sugID
	rec.job.Status = httpapi.CrewDiagnosisJobStatusCompleted
	rec.job.Stage = httpapi.CrewDiagnosisStageSavingSuggestion
	if sugID != "" {
		idCopy := sugID
		rec.job.SuggestionId = &idCopy
	}
	rec.job.ErrorCode = nil
	rec.job.ErrorMessage = nil
	rec.job.UpdatedAt = now
	s.releaseJobCommitLocked(rec)
	s.schedulePruneTimerLocked(now)
	s.jobsMu.Unlock()
}

func (s *Service) finishDiagnosisJob(rec *diagnosisJobRecord, resp httpapi.CrewDiagnoseResponse, runErr error) {
	if s == nil || rec == nil {
		return
	}
	now := s.clockNow()
	s.jobsMu.Lock()
	s.releaseJobCommitLocked(rec)
	waiters := rec.syncWaiters
	rec.syncWaiters = nil
	rec.cancel = nil
	rec.paramsKey = ""

	var outcome diagnosisSyncOutcome
	switch {
	case rec.committed:
		// Once SQL COMMIT succeeded, the job is irreversibly completed and can never
		// be rolled back to cancelled or failed.
		sugID := rec.committedSugID
		if resp.Suggestion.Id != "" {
			sugID = resp.Suggestion.Id
		}
		if rec.job.Status != httpapi.CrewDiagnosisJobStatusCompleted {
			rec.job.Status = httpapi.CrewDiagnosisJobStatusCompleted
			rec.job.Stage = httpapi.CrewDiagnosisStageSavingSuggestion
			if sugID != "" {
				idCopy := sugID
				rec.job.SuggestionId = &idCopy
			}
			rec.job.ErrorCode = nil
			rec.job.ErrorMessage = nil
			rec.job.UpdatedAt = now
		}
		outcome = diagnosisSyncOutcome{resp: resp, err: runErr}
	case rec.cancelled:
		rec.job.Status = httpapi.CrewDiagnosisJobStatusCancelled
		rec.job.UpdatedAt = now
		outcome = diagnosisSyncOutcome{err: ErrDiagnosisCancelled}
	case rec.superseded:
		rec.job.Status = httpapi.CrewDiagnosisJobStatusCancelled
		rec.job.UpdatedAt = now
		outcome = diagnosisSyncOutcome{err: wrapConflict(ErrSuggestionStale, "a newer diagnosis started while this diagnosis was running; rerun diagnosis")}
	case runErr == nil:
		sugID := resp.Suggestion.Id
		rec.job.Status = httpapi.CrewDiagnosisJobStatusCompleted
		rec.job.Stage = httpapi.CrewDiagnosisStageSavingSuggestion
		if sugID != "" {
			idCopy := sugID
			rec.job.SuggestionId = &idCopy
		}
		rec.job.ErrorCode = nil
		rec.job.ErrorMessage = nil
		rec.job.UpdatedAt = now
		outcome = diagnosisSyncOutcome{resp: resp, err: nil}
	default:
		code, msg := sanitizeDiagnosisJobError(runErr)
		rec.job.Status = httpapi.CrewDiagnosisJobStatusFailed
		rec.job.ErrorCode = &code
		rec.job.ErrorMessage = &msg
		rec.job.UpdatedAt = now
		outcome = diagnosisSyncOutcome{err: runErr}
	}
	s.schedulePruneTimerLocked(now)
	s.jobsMu.Unlock()

	for ch := range waiters {
		ch <- outcome
		close(ch)
	}
}

func (s *Service) unregisterSyncWaiter(rec *diagnosisJobRecord, ch chan diagnosisSyncOutcome) {
	if s == nil || rec == nil || ch == nil {
		return
	}
	s.jobsMu.Lock()
	delete(rec.syncWaiters, ch)
	s.jobsMu.Unlock()
}

func sanitizeDiagnosisJobError(err error) (string, string) {
	switch {
	case errors.Is(err, ErrDiagnosisCancelled):
		return "CREW_DIAGNOSIS_CANCELLED", "Crew diagnosis was cancelled"
	case errors.Is(err, ErrDiagnosisTimeout), errors.Is(err, context.DeadlineExceeded):
		return "CREW_DIAGNOSIS_TIMEOUT", "Crew diagnosis took longer than expected; please try again"
	case errors.Is(err, ErrInvalidModelOutput):
		return "CREW_DIAGNOSIS_INVALID_OUTPUT", "Another Me diagnosis output failed evidence verification"
	case errors.Is(err, ErrModelUnconfigured):
		return "CREW_MODEL_UNCONFIGURED", "Crew diagnosis requires a configured model runtime"
	case errors.Is(err, ErrComputerOffline):
		return "CREW_COMPUTER_OFFLINE", "Local Computer is offline; reconnect to run crew diagnosis"
	case errors.Is(err, ErrRuntimeUnavailable):
		return "CREW_RUNTIME_UNAVAILABLE", "Crew diagnosis runtime is temporarily unavailable"
	case errors.Is(err, ErrSuggestionStale):
		return "CREW_SUGGESTION_STALE", "Your crew changed while diagnosing; please run a fresh check"
	case errors.Is(err, ErrHelperArchived):
		return "CREW_HELPER_ARCHIVED", "A helper was archived while diagnosing; please try again"
	case errors.Is(err, ErrHelperUnavailable):
		return "CREW_HELPER_UNAVAILABLE", "A helper became unavailable while diagnosing; please try again"
	case errors.Is(err, ErrInvalid):
		return "INVALID_REQUEST", "Crew diagnosis request is invalid"
	default:
		return "INTERNAL_ERROR", "Crew diagnosis could not finish right now; please try again"
	}
}

func (s *Service) launchOrJoinDiagnosisJob(
	ctx context.Context,
	tenantID, ownerActorID string,
	origin httpapi.CrewSuggestionOrigin,
	parsed parsedDiagnoseParams,
	wantSync bool,
) (*diagnosisJobRecord, chan diagnosisSyncOutcome, bool, error) {
	key := diagnosisOwnerKey{tenantID: tenantID, ownerActorID: ownerActorID}

	for {
		parentCtx := s.baseLifecycleContext()
		now := s.clockNow()

		s.jobsMu.Lock()
		if s.closed {
			s.jobsMu.Unlock()
			return nil, nil, false, ErrRuntimeUnavailable
		}
		if s.diagnosisJobs == nil {
			s.diagnosisJobs = make(map[diagnosisOwnerKey]*diagnosisJobRecord)
		}
		s.pruneExpiredDiagnosisJobsLocked(now)

		var oldCancel context.CancelFunc
		if existing := s.diagnosisJobs[key]; existing != nil && existing.job.Status == httpapi.CrewDiagnosisJobStatusRunning {
			if existing.paramsKey == parsed.paramsKey {
				var syncCh chan diagnosisSyncOutcome
				if wantSync {
					if len(existing.syncWaiters) >= maxDiagnosisJobWaiters {
						s.jobsMu.Unlock()
						return nil, nil, false, fmt.Errorf("%w: too many waiting crew diagnosis requests", ErrRuntimeUnavailable)
					}
					if existing.syncWaiters == nil {
						existing.syncWaiters = make(map[chan diagnosisSyncOutcome]struct{})
					}
					syncCh = make(chan diagnosisSyncOutcome, 1)
					existing.syncWaiters[syncCh] = struct{}{}
				}
				s.jobsMu.Unlock()
				return existing, syncCh, true, nil
			}
			if existing.committing {
				if existing.commitSettled == nil {
					existing.commitSettled = make(chan struct{})
				}
				waitCh := existing.commitSettled
				s.jobsMu.Unlock()
				select {
				case <-waitCh:
					continue
				case <-ctx.Done():
					return nil, nil, false, ctx.Err()
				}
			}
			// New parameters replace the older in-flight job cleanly before its commit fence.
			existing.superseded = true
			existing.job.Status = httpapi.CrewDiagnosisJobStatusCancelled
			existing.job.UpdatedAt = now
			oldCancel = existing.cancel
			existing.cancel = nil
		} else {
			activeRunning := 0
			for k, r := range s.diagnosisJobs {
				if r != nil && r.job.Status == httpapi.CrewDiagnosisJobStatusRunning && k != key {
					activeRunning++
				}
			}
			if activeRunning >= s.maxActiveDiagnosisJobsLocked() {
				s.jobsMu.Unlock()
				return nil, nil, false, fmt.Errorf("%w: too many active crew diagnosis jobs", ErrRuntimeUnavailable)
			}
		}

		if parentCtx == nil {
			parentCtx = context.Background()
		}
		runCtx, cancel := context.WithTimeout(parentCtx, s.diagnosisJobHardTimeoutLocked())
		job := httpapi.CrewDiagnosisJob{
			JobId:        idgen.New("cdjg"),
			Status:       httpapi.CrewDiagnosisJobStatusRunning,
			Stage:        httpapi.CrewDiagnosisStageCollectingEvidence,
			StartedAt:    now,
			UpdatedAt:    now,
			TemplateLens: parsed.lens,
		}
		if len(parsed.templateIDs) > 0 {
			tids := append([]httpapi.CrewTemplateKind{}, parsed.templateIDs...)
			job.TemplateIds = &tids
		}
		if len(parsed.focusAreas) > 0 {
			areas := append([]httpapi.CrewLifeWheelArea{}, parsed.focusAreas...)
			job.FocusAreas = &areas
		}
		var syncCh chan diagnosisSyncOutcome
		var waiters map[chan diagnosisSyncOutcome]struct{}
		if wantSync {
			syncCh = make(chan diagnosisSyncOutcome, 1)
			waiters = map[chan diagnosisSyncOutcome]struct{}{syncCh: {}}
		}
		rec := &diagnosisJobRecord{
			key:         key,
			paramsKey:   parsed.paramsKey,
			job:         job,
			cancel:      cancel,
			done:        make(chan struct{}),
			syncWaiters: waiters,
		}
		s.diagnosisJobs[key] = rec
		s.jobsWG.Add(1)
		s.jobsMu.Unlock()

		if oldCancel != nil {
			oldCancel()
		}

		go func() {
			defer s.jobsWG.Done()
			defer cancel()
			defer close(rec.done)

			var (
				resp httpapi.CrewDiagnoseResponse
				err  error
			)
			defer func() {
				if r := recover(); r != nil {
					if s.logger != nil {
						s.logger.Error(
							"crew diagnosis job panicked",
							"job_id", rec.job.JobId,
							"panic_type", fmt.Sprintf("%T", r),
						)
					}
					err = errDiagnosisPanicked
				}
				s.finishDiagnosisJob(rec, resp, err)
			}()

			resp, err = s.executeDiagnosisPipeline(runCtx, tenantID, ownerActorID, origin, parsed, rec)
		}()

		return rec, syncCh, false, nil
	}
}

// StartDiagnosisForOwner starts or joins a background crew diagnosis job decoupled
// from the caller's HTTP connection and returns immediately for 202 Accepted responses.
func (s *Service) StartDiagnosisForOwner(
	ctx context.Context,
	tenantID, ownerActorID string,
	origin httpapi.CrewSuggestionOrigin,
	req httpapi.CrewDiagnoseRequest,
) (httpapi.CrewDiagnoseAcceptedResponse, error) {
	parsed, err := parseDiagnoseRequest(req)
	if err != nil {
		return httpapi.CrewDiagnoseAcceptedResponse{}, err
	}
	if s.diagnoser == nil {
		return httpapi.CrewDiagnoseAcceptedResponse{}, ErrModelUnconfigured
	}
	queries := store.New(s.pool)
	if err := queries.EnsureCrewOwnerState(ctx, store.EnsureCrewOwnerStateParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	}); err != nil {
		return httpapi.CrewDiagnoseAcceptedResponse{}, err
	}
	ownerState, err := getOwnerState(ctx, queries, tenantID, ownerActorID)
	if err != nil {
		return httpapi.CrewDiagnoseAcceptedResponse{}, err
	}

	rec, _, _, err := s.launchOrJoinDiagnosisJob(ctx, tenantID, ownerActorID, origin, parsed, false)
	if err != nil {
		return httpapi.CrewDiagnoseAcceptedResponse{}, err
	}
	s.jobsMu.Lock()
	snapshot := cloneDiagnosisJob(rec.job)
	s.jobsMu.Unlock()

	return httpapi.CrewDiagnoseAcceptedResponse{
		DiagnosisJob:     snapshot,
		CrewStateVersion: ownerState.StateVersion,
	}, nil
}

func (s *Service) waitForDetachedDiagnosisJob(
	ctx context.Context,
	tenantID, ownerActorID string,
	origin httpapi.CrewSuggestionOrigin,
	parsed parsedDiagnoseParams,
) (httpapi.CrewDiagnoseResponse, error) {
	if err := ctx.Err(); err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}
	rec, syncCh, _, err := s.launchOrJoinDiagnosisJob(ctx, tenantID, ownerActorID, origin, parsed, true)
	if err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}
	defer s.unregisterSyncWaiter(rec, syncCh)
	select {
	case outcome := <-syncCh:
		return outcome.resp, outcome.err
	case <-ctx.Done():
		return httpapi.CrewDiagnoseResponse{}, ctx.Err()
	}
}

// CancelDiagnosisForOwner explicitly cancels an in-flight diagnosis job for (tenantID, ownerActorID)
// and prevents any late-arriving result from committing to PostgreSQL.
func (s *Service) CancelDiagnosisForOwner(
	_ context.Context,
	tenantID, ownerActorID string,
	req httpapi.CrewDiagnoseCancelRequest,
) (httpapi.CrewDiagnoseCancelResponse, error) {
	targetJobID := ""
	if req.JobId != nil {
		if hasDisallowedControlOrInvalidUTF8(*req.JobId, false) {
			return httpapi.CrewDiagnoseCancelResponse{}, ErrInvalid
		}
		targetJobID = strings.TrimSpace(*req.JobId)
		if targetJobID == "" || len([]rune(targetJobID)) > maxCrewIDRunes || len(targetJobID) > maxCrewIDRunes {
			return httpapi.CrewDiagnoseCancelResponse{}, ErrInvalid
		}
	}

	now := s.clockNow()
	key := diagnosisOwnerKey{tenantID: tenantID, ownerActorID: ownerActorID}

	s.jobsMu.Lock()
	if s.diagnosisJobs != nil {
		s.pruneExpiredDiagnosisJobsLocked(now)
	}
	rec := s.diagnosisJobs[key]
	if rec == nil {
		s.jobsMu.Unlock()
		return httpapi.CrewDiagnoseCancelResponse{Cancelled: false}, nil
	}
	if targetJobID != "" && rec.job.JobId != targetJobID {
		cp := cloneDiagnosisJob(rec.job)
		s.jobsMu.Unlock()
		return httpapi.CrewDiagnoseCancelResponse{Cancelled: false, DiagnosisJob: &cp}, nil
	}
	if rec.job.Status != httpapi.CrewDiagnosisJobStatusRunning || rec.committing || rec.committed {
		cp := cloneDiagnosisJob(rec.job)
		s.jobsMu.Unlock()
		return httpapi.CrewDiagnoseCancelResponse{Cancelled: false, DiagnosisJob: &cp}, nil
	}

	rec.cancelled = true
	rec.job.Status = httpapi.CrewDiagnosisJobStatusCancelled
	rec.job.UpdatedAt = now
	cancelFn := rec.cancel
	rec.cancel = nil
	cp := cloneDiagnosisJob(rec.job)
	s.schedulePruneTimerLocked(now)
	s.jobsMu.Unlock()

	if cancelFn != nil {
		cancelFn()
	}
	return httpapi.CrewDiagnoseCancelResponse{
		Cancelled:    true,
		DiagnosisJob: &cp,
	}, nil
}

func (s *Service) executeDiagnosisPipeline(
	ctx context.Context,
	tenantID, ownerActorID string,
	origin httpapi.CrewSuggestionOrigin,
	parsed parsedDiagnoseParams,
	rec *diagnosisJobRecord,
) (httpapi.CrewDiagnoseResponse, error) {
	if s.diagnoser == nil {
		return httpapi.CrewDiagnoseResponse{}, ErrModelUnconfigured
	}
	if rec != nil {
		s.updateJobStage(rec, httpapi.CrewDiagnosisStageCollectingEvidence)
	}

	queries := store.New(s.pool)
	if err := queries.EnsureCrewOwnerState(ctx, store.EnsureCrewOwnerStateParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	}); err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}
	// Atomically allocate a restore-safe monotonic per-owner sequence token AND snapshot
	// base state_version, pre-existing legacy (non-diagnosis_owner_seq) manual suggestions,
	// current crew state, and evidence inside one short transaction committed BEFORE
	// invoking the model. Holding the crew_owner_states row lock across token allocation
	// and baseline capture closes any race gap while keeping inference outside DB locks.
	startTx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}
	defer func() { _ = startTx.Rollback(ctx) }()
	startQueries := store.New(startTx)
	tokenRow, err := startQueries.AllocateCrewDiagnosisToken(ctx, store.AllocateCrewDiagnosisTokenParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	})
	if err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}
	ownerState := ownerStateFromAllocatedToken(tokenRow)
	baselineLegacyRows, err := startQueries.ListLegacyManualSuggestionIDs(ctx, store.ListLegacyManualSuggestionIDsParams{
		TenantID: tenantID, OwnerActorID: ownerActorID, BaseCrewVersion: ownerState.StateVersion,
	})
	if err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}
	baselineLegacy := make(map[string]struct{}, len(baselineLegacyRows))
	for _, id := range baselineLegacyRows {
		baselineLegacy[id] = struct{}{}
	}
	groups, scenarios, err := loadCrewState(ctx, startQueries, tenantID, ownerActorID)
	if err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}
	now := s.snapshotNow(tokenRow.DbNow)
	evidence, err := ExtractEvidence(ctx, startQueries, tenantID, ownerActorID, parsed.windowDays, now)
	if err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}
	if err := startTx.Commit(ctx); err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}

	if s.isJobStopped(rec) {
		return httpapi.CrewDiagnoseResponse{}, ErrDiagnosisCancelled
	}
	if rec != nil {
		s.updateJobEvidenceCounts(rec, len(evidence.ActiveHelpers), len(evidence.Items))
	}

	diagInput := DiagnosisInput{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		TemplateLens: parsed.lens,
		FocusAreas:   parsed.focusAreas,
		FocusPrompt:  parsed.focusPrompt,
		StateVersion: ownerState.StateVersion,
		Groups:       groups,
		Scenarios:    scenarios,
		Preferences:  projectPreferences(ownerState),
		Evidence:     evidence,
	}
	if rec != nil {
		diagInput.OnStage = func(stage httpapi.CrewDiagnosisJobStage) {
			s.updateJobStage(rec, stage)
		}
	}

	draft, err := s.diagnoser.Diagnose(ctx, diagInput)
	if err != nil {
		if s.isJobStopped(rec) {
			return httpapi.CrewDiagnoseResponse{}, ErrDiagnosisCancelled
		}
		if errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, ErrDiagnosisTimeout) {
			return httpapi.CrewDiagnoseResponse{}, fmt.Errorf("%w: %w", ErrDiagnosisTimeout, err)
		}
		return httpapi.CrewDiagnoseResponse{}, err
	}

	if s.isJobStopped(rec) {
		return httpapi.CrewDiagnoseResponse{}, ErrDiagnosisCancelled
	}
	if rec != nil {
		s.updateJobStage(rec, httpapi.CrewDiagnosisStageValidatingProposal)
	}

	// Re-validate even for custom test Diagnosers so safety invariants cannot be bypassed.
	if err := validateDiagnosisDraft(&draft, diagInput); err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}

	if s.isJobStopped(rec) {
		return httpapi.CrewDiagnoseResponse{}, ErrDiagnosisCancelled
	}
	if rec != nil {
		s.updateJobStage(rec, httpapi.CrewDiagnosisStageSavingSuggestion)
	}

	now = s.clockNow()
	sugID := idgen.New("csug")
	expiresAt := now.Add(DefaultSuggestionTTLHours * time.Hour)
	payloadJSON, err := encodeSuggestionPayload(draft, evidence.Items, tokenRow.Token)
	if err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}

	var beforeCommit func() error
	var onCommitResult func(committed bool, committedSugID string)
	if rec != nil {
		beforeCommit = func() error {
			return s.tryBeginJobCommit(rec)
		}
		onCommitResult = func(committed bool, committedSugID string) {
			if committed {
				s.publishCommittedJob(rec, committedSugID)
			}
		}
	}

	sugRow, liveAllHelpers, err := s.persistValidatedSuggestionTx(ctx, store.InsertCrewSuggestionParams{
		ID:                  sugID,
		TenantID:            tenantID,
		OwnerActorID:        ownerActorID,
		Origin:              string(origin),
		Status:              string(httpapi.CrewSuggestionStatusProposed),
		Verdict:             string(draft.Verdict),
		TemplateLens:        string(parsed.lens),
		RecommendedTemplate: string(draft.RecommendedTemplate),
		FocusAreas:          focusAreaStrings(parsed.focusAreas),
		MatterKey:           draft.MatterKey,
		EvidenceFingerprint: evidence.EvidenceFingerprint,
		BaseCrewVersion:     ownerState.StateVersion,
		ModelUsed:           draft.ModelUsed,
		PayloadJson:         payloadJSON,
		ExpiresAt:           pgtype.Timestamptz{Time: expiresAt, Valid: true},
	}, ownerState.StateVersion, tokenRow.Token, baselineLegacy, parsed.focusAreas, draft, beforeCommit, onCommitResult)
	if err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}

	model, err := decodeSuggestionRow(sugRow, ownerState.StateVersion, liveAllHelpers, now)
	if err != nil {
		return httpapi.CrewDiagnoseResponse{}, err
	}
	resp := httpapi.CrewDiagnoseResponse{
		Suggestion:       model,
		CrewStateVersion: ownerState.StateVersion,
	}
	if draft.ModelUsed != "" {
		m := draft.ModelUsed
		resp.ModelUsed = &m
	}
	return resp, nil
}
