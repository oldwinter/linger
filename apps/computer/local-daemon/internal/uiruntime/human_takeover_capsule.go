package uiruntime

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
)

const (
	// DefaultTakeoverCapsuleTTL is how long an unconfirmed takeover hint
	// capsule stays visible on the banner before expiring silently in memory.
	DefaultTakeoverCapsuleTTL = 90 * time.Second

	takeoverBeforeCaptureTimeout = 800 * time.Millisecond
	takeoverAfterCaptureTimeout  = 800 * time.Millisecond
	takeoverBeforeWaitGrace      = 900 * time.Millisecond
	takeoverSummarizeTimeout     = 1500 * time.Millisecond
	takeoverAwaitingFreshObsTTL  = 15 * time.Second
	maxAwaitingFreshObsEntries   = 16
)

var (
	// ErrCapsuleNotFound is returned when the user tries to remember or dismiss
	// a capsule ID that has expired, been superseded, or never existed.
	ErrCapsuleNotFound = WithErrorCode(
		errors.New("takeover hint capsule is no longer available"),
		"CAPSULE_NOT_FOUND",
	)
	// ErrCapsuleSensitiveSkipped is returned if a caller ever attempts to
	// persist a capsule whose boundary triggered the privacy fuse.
	ErrCapsuleSensitiveSkipped = WithErrorCode(
		errors.New("sensitive takeover cannot be remembered"),
		"CAPSULE_SENSITIVE_SKIPPED",
	)
	// ErrCapsuleWorkspaceUnavailable is returned when no writable workspace path
	// can be resolved for persisting .linger-cua-hints.json.
	ErrCapsuleWorkspaceUnavailable = WithErrorCode(
		errors.New("assistant workspace directory is unavailable for saving CUA hints"),
		"CAPSULE_WORKSPACE_UNAVAILABLE",
	)
)

// TakeoverHintCapsule is the UI-safe, redacted micro-summary surfaced on the
// human-takeover banner after resume. It is NEVER persisted to disk unless the
// user explicitly confirms it via RememberTakeoverCapsule.
type TakeoverHintCapsule struct {
	CapsuleID          string `json:"capsule_id,omitempty"`
	PauseID            string `json:"pause_id,omitempty"`
	RoomID             string `json:"room_id,omitempty"`
	AgentID            string `json:"agent_id,omitempty"`
	AppBundleID        string `json:"app_bundle_id,omitempty"`
	AppName            string `json:"app_name,omitempty"`
	WindowTitlePattern string `json:"window_title_pattern,omitempty"`
	Summary            string `json:"summary,omitempty"`
	SensitiveSkipped   bool   `json:"sensitive_skipped"`
	CreatedAt          string `json:"created_at,omitempty"`
	ExpiresAt          string `json:"expires_at,omitempty"`
}

// TakeoverCapsuleOutcome reports the minimal non-sensitive status of the most
// recent takeover boundary synthesis. When SensitiveSkipped is true, zero
// sensitive metadata or text is included and PendingCapsule remains nil.
type TakeoverCapsuleOutcome struct {
	PauseID          string `json:"pause_id,omitempty"`
	RoomID           string `json:"room_id,omitempty"`
	SensitiveSkipped bool   `json:"sensitive_skipped"`
	HasCapsule       bool   `json:"has_capsule"`
	UpdatedAt        string `json:"updated_at,omitempty"`
}

// TakeoverSummaryRequest carries ONLY privacy-cleared, read-only structural AX
// boundary metadata into an optional local background summarizer.
type TakeoverSummaryRequest struct {
	AppBundleID        string
	AppName            string
	WindowTitleBefore  string
	WindowTitleAfter   string
	WindowTitlePattern string
	AddedElements      []string
	RemovedElements    []string
	ChangedElements    []string
	MaxRunes           int
}

type pauseCaptureSlot struct {
	done      chan struct{}
	snap      TakeoverBoundarySnapshot
	captured  bool
	failed    bool
	sensitive bool
}

type pendingCapsuleRecord struct {
	capsule       TakeoverHintCapsule
	workspaceDir  string
	expiresMono   time.Duration
	dismissed     bool
	privacyPurged bool
}

type awaitingFreshObsSlot struct {
	pauseID        string
	meta           HumanTakeoverOperation
	expiresMono    time.Duration
	resumeDone     bool
	hasBefore      bool
	beforeSnap     TakeoverBoundarySnapshot
	earlyFreshObs  *TakeoverBoundarySnapshot
	earlySensitive bool
}

var corruptedPrivacyExclusionsFailClosedRule = PrivacyExclusionRule{
	ID:      "__privacy_exclusions_corrupted__",
	Pattern: "*",
	Policy:  PrivacyExclusionBlockAll,
}

// SetPrivacyExclusions replaces the controller's in-memory copy of #1952
// Privacy Shield exclusions so live desktop updates take effect immediately.
func (c *HumanTakeoverController) SetPrivacyExclusions(rules []PrivacyExclusionRule) {
	c.SetPrivacyExclusionsWithFailClosed(rules, false)
}

// SetPrivacyExclusionsWithFailClosed replaces the controller's in-memory copy
// of #1952 Privacy Shield exclusions and optionally activates fail-closed mode
// (e.g. when desktop config.json privacyExclusions is corrupted).
func (c *HumanTakeoverController) SetPrivacyExclusionsWithFailClosed(rules []PrivacyExclusionRule, failClosed bool) {
	if c == nil {
		return
	}
	copied := make([]PrivacyExclusionRule, 0, len(rules))
	for _, r := range rules {
		pat := strings.TrimSpace(r.Pattern)
		if pat == "" {
			continue
		}
		copied = append(copied, PrivacyExclusionRule{
			ID:      strings.TrimSpace(r.ID),
			Pattern: pat,
			Policy:  r.Policy,
		})
	}
	c.capsulePersistMu.Lock()
	defer c.capsulePersistMu.Unlock()
	c.mu.Lock()
	c.privacyExclusions = copied
	c.privacyFailClosed = failClosed
	// Purge any pending in-memory capsule that now matches a newly added rule
	// or while fail-closed privacy protection is active.
	purged := false
	if c.pendingCapsule != nil && (failClosed || c.capsuleTripsPrivacyLocked(c.pendingCapsule.capsule, copied)) {
		c.pendingCapsule.privacyPurged = true
		c.pendingCapsule.dismissed = true
		c.pendingCapsule = nil
		purged = true
	}
	for rid, rec := range c.roomPendingCapsules {
		if rec != nil && (failClosed || c.capsuleTripsPrivacyLocked(rec.capsule, copied)) {
			rec.privacyPurged = true
			rec.dismissed = true
			delete(c.roomPendingCapsules, rid)
			purged = true
		}
	}
	if purged {
		c.stateSeq++
		c.enqueueNotifyLocked()
	}
	c.mu.Unlock()
}

// SensitiveSkippedCount returns the number of takeover boundaries blocked by
// the hard privacy fuse during this controller's lifetime.
func (c *HumanTakeoverController) SensitiveSkippedCount() uint64 {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.sensitiveSkippedCount
}

// WaitCapsuleIdle blocks until all background boundary-capture and summary
// goroutines finish, or ctx expires. Intended for deterministic tests and
// clean shutdown verification.
func (c *HumanTakeoverController) WaitCapsuleIdle(ctx context.Context) error {
	if c == nil {
		return nil
	}
	done := make(chan struct{})
	go func() {
		c.capsuleWG.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// RememberTakeoverCapsule explicitly persists an in-memory pending takeover
// hint capsule to <workspace>/.linger-cua-hints.json (50-entry LRU) and clears
// the pending banner capsule. Calling this is the ONLY path that writes hints
// to disk.
func (c *HumanTakeoverController) RememberTakeoverCapsule(
	capsuleID, roomID, workspaceOverride string,
) (CUAHintEntry, HumanTakeoverSnapshot, error) {
	if c == nil {
		return CUAHintEntry{}, HumanTakeoverSnapshot{}, ErrCapsuleNotFound
	}
	cid := strings.TrimSpace(capsuleID)
	rid := strings.TrimSpace(roomID)
	if cid == "" {
		return CUAHintEntry{}, c.Snapshot(), ErrCapsuleNotFound
	}

	c.mu.Lock()
	if c.closed {
		snap := c.snapshotLocked(c.clock.NowMono())
		c.mu.Unlock()
		return CUAHintEntry{}, snap, ErrCapsuleNotFound
	}
	failClosed := c.privacyFailClosed
	c.pruneExpiredCapsulesLocked(c.clock.NowMono())
	rec := c.findPendingCapsuleLocked(cid, rid)
	if rec == nil {
		snap := c.snapshotLocked(c.clock.NowMono())
		c.mu.Unlock()
		return CUAHintEntry{}, snap, ErrCapsuleNotFound
	}
	capsule := rec.capsule
	workspaceDir := strings.TrimSpace(workspaceOverride)
	if workspaceDir == "" {
		workspaceDir = rec.workspaceDir
	}
	resolver := c.workspaceResolver
	privacyTripped := failClosed || capsule.SensitiveSkipped || c.capsuleTripsPrivacyLocked(capsule, c.privacyExclusions)
	c.mu.Unlock()

	if privacyTripped {
		return CUAHintEntry{}, c.Snapshot(), ErrCapsuleSensitiveSkipped
	}
	if workspaceDir == "" && resolver != nil {
		workspaceDir = strings.TrimSpace(resolver(HumanTakeoverOperation{
			RoomID:  capsule.RoomID,
			AgentID: capsule.AgentID,
		}))
	}
	if workspaceDir == "" {
		return CUAHintEntry{}, c.Snapshot(), ErrCapsuleWorkspaceUnavailable
	}

	// Re-acquire serialization after WorkspaceResolver returns and hold it
	// across the final privacy/dismissal verification and disk write so
	// concurrent fail-closed switches or dismissals cannot be bypassed.
	c.capsulePersistMu.Lock()
	exclusions := c.EffectivePrivacyExclusions()

	c.mu.Lock()
	c.pruneExpiredCapsulesLocked(c.clock.NowMono())
	recNow := c.findPendingCapsuleLocked(cid, rid)
	if c.privacyFailClosed || rec.privacyPurged || capsule.SensitiveSkipped ||
		c.capsuleTripsPrivacyLocked(capsule, c.privacyExclusions) ||
		c.capsuleTripsPrivacyLocked(capsule, exclusions) {
		if recNow != nil && recNow == rec {
			rec.privacyPurged = true
			rec.dismissed = true
			if c.clearPendingCapsuleLocked(cid, capsule.RoomID) {
				c.stateSeq++
				c.enqueueNotifyLocked()
			}
		}
		snap := c.snapshotLocked(c.clock.NowMono())
		c.mu.Unlock()
		c.capsulePersistMu.Unlock()
		return CUAHintEntry{}, snap, ErrCapsuleSensitiveSkipped
	}
	if c.closed || rec.dismissed || recNow == nil || recNow != rec {
		snap := c.snapshotLocked(c.clock.NowMono())
		c.mu.Unlock()
		c.capsulePersistMu.Unlock()
		return CUAHintEntry{}, snap, ErrCapsuleNotFound
	}
	c.mu.Unlock()

	store := NewCUAHintsStore(workspaceDir)
	saved, err := store.Remember(CUAHintEntry{
		AppBundleID:        capsule.AppBundleID,
		AppName:            capsule.AppName,
		WindowTitlePattern: capsule.WindowTitlePattern,
		ConciseHint:        capsule.Summary,
		CreatedAt:          capsule.CreatedAt,
	}, exclusions)
	if err != nil {
		if errors.Is(err, ErrCUAHintSensitive) {
			c.mu.Lock()
			rec.privacyPurged = true
			rec.dismissed = true
			if c.clearPendingCapsuleLocked(cid, capsule.RoomID) {
				c.stateSeq++
				c.enqueueNotifyLocked()
			}
			snap := c.snapshotLocked(c.clock.NowMono())
			c.mu.Unlock()
			c.capsulePersistMu.Unlock()
			return CUAHintEntry{}, snap, err
		}
		c.capsulePersistMu.Unlock()
		return CUAHintEntry{}, c.Snapshot(), err
	}

	c.mu.Lock()
	rec.dismissed = true
	c.clearPendingCapsuleLocked(cid, capsule.RoomID)
	c.stateSeq++
	c.enqueueNotifyLocked()
	snap := c.snapshotLocked(c.clock.NowMono())
	onRemembered := c.onHintRemembered
	c.mu.Unlock()
	c.capsulePersistMu.Unlock()

	if onRemembered != nil {
		onRemembered(capsule.RoomID, workspaceDir)
	}
	return saved, snap, nil
}

// DismissTakeoverCapsule clears an in-memory pending capsule with zero disk
// writes.
func (c *HumanTakeoverController) DismissTakeoverCapsule(capsuleID, roomID string) (bool, HumanTakeoverSnapshot) {
	if c == nil {
		return false, HumanTakeoverSnapshot{}
	}
	cid := strings.TrimSpace(capsuleID)
	rid := strings.TrimSpace(roomID)
	c.capsulePersistMu.Lock()
	defer c.capsulePersistMu.Unlock()
	c.mu.Lock()
	defer c.mu.Unlock()
	cleared := c.clearPendingCapsuleLocked(cid, rid)
	if cleared {
		c.stateSeq++
		c.enqueueNotifyLocked()
	}
	return cleared, c.snapshotLocked(c.clock.NowMono())
}

// EffectivePrivacyExclusions returns the merged set of user-configured
// Privacy Shield exclusions from both SetPrivacyExclusions and
// PrivacyExclusionsProvider.
func (c *HumanTakeoverController) EffectivePrivacyExclusions() []PrivacyExclusionRule {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	base := slices.Clone(c.privacyExclusions)
	failClosed := c.privacyFailClosed
	provider := c.privacyExclusionsProvider
	c.mu.Unlock()
	if failClosed {
		base = append(base, corruptedPrivacyExclusionsFailClosedRule)
	}
	if provider == nil {
		return base
	}
	extra := provider()
	if len(extra) == 0 {
		return base
	}
	out := make([]PrivacyExclusionRule, 0, len(base)+len(extra))
	out = append(out, base...)
	out = append(out, extra...)
	return out
}

func (c *HumanTakeoverController) cancelCapsuleLocked(lease *activeOpLease) {
	lease.pauseCapture = nil
	lease.capsulePauseID = ""
	lease.capsuleFreshObsPending = false
	if c.activeOpMap[lease.opID] == lease {
		delete(c.awaitingFreshObs, lease.opID)
	}
}

func (c *HumanTakeoverController) capsuleCurrentLocked(opID, pauseID string) bool {
	lease := c.activeOpMap[opID]
	return !c.closed && lease != nil && !lease.stopped && lease.capsulePauseID == pauseID
}

func (c *HumanTakeoverController) scheduleBeforeBoundaryCaptureLocked(lease *activeOpLease) {
	if c.boundarySnapshotter == nil || c.closed {
		return
	}
	// One physical input shares a pause ID across rooms, but each lease owns
	// its own before/after observations and may resume or stop independently.
	c.cancelCapsuleLocked(lease)
	meta := lease.meta
	slot := &pauseCaptureSlot{done: make(chan struct{})}
	lease.pauseCapture = slot
	snapshotter := c.boundarySnapshotter
	baseCtx := c.capsuleCtx
	c.capsuleWG.Add(1)
	go func() {
		defer c.capsuleWG.Done()
		defer close(slot.done)
		ctx, cancel := context.WithTimeout(baseCtx, takeoverBeforeCaptureTimeout)
		defer cancel()
		rawSnap, err := snapshotter(ctx, meta)
		if err != nil {
			c.mu.Lock()
			slot.failed = true
			c.mu.Unlock()
			return
		}
		exclusions := c.EffectivePrivacyExclusions()
		sanitized, decision := SanitizeAndEvaluateTakeoverSnapshot(rawSnap, exclusions)
		c.mu.Lock()
		if decision.Sensitive || c.privacyFailClosed {
			slot.sensitive = true
			slot.snap = TakeoverBoundarySnapshot{IsSecureFocused: true}
		} else {
			slot.snap = sanitized
		}
		slot.captured = true
		c.mu.Unlock()
	}()
}

type takeoverResumeCaptureJob struct {
	pauseID string
	meta    HumanTakeoverOperation
	slot    *pauseCaptureSlot
}

func (c *HumanTakeoverController) collectResumeCaptureJobsLocked(leases []*activeOpLease) []takeoverResumeCaptureJob {
	if c.boundarySnapshotter == nil || len(leases) == 0 {
		return nil
	}
	var jobs []takeoverResumeCaptureJob
	for _, lease := range leases {
		if lease == nil || lease.stopped || lease.pauseID == "" || lease.pauseCapture == nil {
			continue
		}
		slot := lease.pauseCapture
		lease.pauseCapture = nil
		lease.capsulePauseID = lease.pauseID
		lease.capsuleFreshObsPending = true
		job := takeoverResumeCaptureJob{
			pauseID: lease.pauseID,
			meta:    lease.meta,
			slot:    slot,
		}
		jobs = append(jobs, job)
		if opID := strings.TrimSpace(lease.meta.OperationID); opID != "" {
			if c.awaitingFreshObs == nil {
				c.awaitingFreshObs = map[string]*awaitingFreshObsSlot{}
			}
			c.pruneAwaitingFreshObsLocked(c.clock.NowMono())
			if len(c.awaitingFreshObs) >= maxAwaitingFreshObsEntries {
				clear(c.awaitingFreshObs)
			}
			c.awaitingFreshObs[opID] = &awaitingFreshObsSlot{
				pauseID:     lease.pauseID,
				meta:        lease.meta,
				expiresMono: c.clock.NowMono() + takeoverAwaitingFreshObsTTL,
			}
		}
	}
	// Register before unlocking so Close cannot finish before jobs start.
	c.capsuleWG.Add(len(jobs))
	return jobs
}

func (c *HumanTakeoverController) launchResumeCaptureJobs(jobs []takeoverResumeCaptureJob) {
	if len(jobs) == 0 || c.boundarySnapshotter == nil {
		return
	}
	for _, job := range jobs {
		go func() {
			defer c.capsuleWG.Done()
			c.runResumeCapsuleSynthesis(job)
		}()
	}
}

// CompleteTakeoverCapsuleWithObservation feeds CUA's post-resume
// FreshObservation into a waiting takeover synthesis cycle when the resume
// boundary probe saw the same window before fresh AX elements were captured.
// It is O(1) when no post-resume observation is pending and runs synthesis on
// a tracked background goroutine so CUA tool execution is never blocked.
func (c *HumanTakeoverController) CompleteTakeoverCapsuleWithObservation(
	opID string,
	obs TakeoverBoundarySnapshot,
) {
	if c == nil {
		return
	}
	key := strings.TrimSpace(opID)
	if key == "" {
		return
	}

	// Fast O(1) idle check before fetching exclusions or running privacy scans.
	c.mu.Lock()
	if !c.needsFreshObservationLocked(key, c.clock.NowMono()) {
		c.mu.Unlock()
		return
	}
	c.mu.Unlock()

	exclusions := c.EffectivePrivacyExclusions()
	sanitized, decision := SanitizeAndEvaluateTakeoverSnapshot(obs, exclusions)
	obsSensitive := decision.Sensitive
	if obsSensitive {
		sanitized = TakeoverBoundarySnapshot{IsSecureFocused: true}
	}

	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	obsSensitive = obsSensitive || c.privacyFailClosed
	nowMono := c.clock.NowMono()
	c.pruneAwaitingFreshObsLocked(nowMono)
	c.pruneExpiredCapsulesLocked(nowMono)
	slot := c.awaitingFreshObs[key]
	if slot == nil {
		lease := c.activeOpMap[key]
		if lease != nil && !lease.stopped && lease.capsulePauseID != "" {
			pauseID := lease.capsulePauseID
			meta := lease.meta
			hasPendingForPause := c.hasPendingCapsuleForPauseLocked(pauseID, meta.RoomID)
			if obsSensitive && (lease.capsuleFreshObsPending || hasPendingForPause) {
				lease.capsuleFreshObsPending = false
				c.mu.Unlock()
				c.recordSensitiveSkipped(pauseID, meta)
				return
			}
			lease.capsuleFreshObsPending = false
		}
		c.mu.Unlock()
		return
	}
	if !slot.resumeDone {
		// Resume boundary probe is still running; stash this FreshObservation
		// (and whether it tripped privacy) so runResumeCapsuleSynthesis always
		// evaluates it before publishing any capsule.
		copied := sanitized
		slot.earlyFreshObs = &copied
		if obsSensitive {
			slot.earlySensitive = true
		}
		c.mu.Unlock()
		return
	}
	delete(c.awaitingFreshObs, key)
	if lease := c.activeOpMap[key]; lease != nil && lease.capsulePauseID == slot.pauseID {
		lease.capsuleFreshObsPending = false
	}
	c.capsuleWG.Add(1)
	c.mu.Unlock()

	go func() {
		defer c.capsuleWG.Done()
		c.finalizeCapsuleWithFreshObservation(slot, sanitized)
	}()
}

func (c *HumanTakeoverController) needsFreshObservationLocked(key string, nowMono time.Duration) bool {
	if c.closed {
		return false
	}
	c.pruneAwaitingFreshObsLocked(nowMono)
	if c.awaitingFreshObs[key] != nil {
		return true
	}
	lease := c.activeOpMap[key]
	if lease == nil || lease.stopped || lease.capsulePauseID == "" {
		return false
	}
	if lease.capsuleFreshObsPending {
		return true
	}
	c.pruneExpiredCapsulesLocked(nowMono)
	return c.hasPendingCapsuleForPauseLocked(lease.capsulePauseID, lease.meta.RoomID)
}

func (c *HumanTakeoverController) hasPendingCapsuleForPauseLocked(pauseID, roomID string) bool {
	if pauseID == "" {
		return false
	}
	if c.pendingCapsule != nil && c.pendingCapsule.capsule.PauseID == pauseID {
		return true
	}
	if roomID != "" {
		if rec := c.roomPendingCapsules[roomID]; rec != nil && rec.capsule.PauseID == pauseID {
			return true
		}
	}
	return false
}

func (c *HumanTakeoverController) runResumeCapsuleSynthesis(job takeoverResumeCaptureJob) {
	baseCtx := c.capsuleCtx
	if baseCtx.Err() != nil {
		c.mu.Lock()
		c.clearAwaitingFreshObsLocked(job.meta.OperationID, job.pauseID)
		c.mu.Unlock()
		return
	}

	var beforeSnap TakeoverBoundarySnapshot
	hasBefore := false
	if job.slot != nil {
		waitCtx, cancelWait := context.WithTimeout(baseCtx, takeoverBeforeWaitGrace)
		select {
		case <-job.slot.done:
		case <-waitCtx.Done():
		}
		cancelWait()

		if baseCtx.Err() != nil {
			c.mu.Lock()
			c.clearAwaitingFreshObsLocked(job.meta.OperationID, job.pauseID)
			c.mu.Unlock()
			return
		}

		c.mu.Lock()
		hasBefore = job.slot.captured
		beforeFailed := job.slot.failed
		beforeSensitive := job.slot.sensitive || c.privacyFailClosed
		beforeSnap = job.slot.snap
		c.mu.Unlock()

		// Fail closed when a before-capture slot exists but failed, timed out,
		// or remained uncaptured at the wait deadline.
		if beforeSensitive || beforeFailed || !hasBefore {
			c.recordSensitiveSkipped(job.pauseID, job.meta)
			return
		}
	}

	afterCtx, cancelAfter := context.WithTimeout(baseCtx, takeoverAfterCaptureTimeout)
	rawAfter, err := c.boundarySnapshotter(afterCtx, job.meta)
	cancelAfter()
	if err != nil {
		if baseCtx.Err() != nil {
			c.mu.Lock()
			c.clearAwaitingFreshObsLocked(job.meta.OperationID, job.pauseID)
			c.mu.Unlock()
			return
		}
		c.recordSensitiveSkipped(job.pauseID, job.meta)
		return
	}

	exclusions := c.EffectivePrivacyExclusions()
	afterSnap, afterDecision := SanitizeAndEvaluateTakeoverSnapshot(rawAfter, exclusions)
	if hasBefore {
		if d := EvaluateTakeoverSnapshotPrivacy(&beforeSnap, exclusions); d.Sensitive {
			c.recordSensitiveSkipped(job.pauseID, job.meta)
			return
		}
	}
	if afterDecision.Sensitive {
		c.recordSensitiveSkipped(job.pauseID, job.meta)
		return
	}

	// Always inspect any early FreshObservation that arrived concurrently
	// before deciding whether to synthesize from the live probe alone.
	opKey := strings.TrimSpace(job.meta.OperationID)
	var earlyObs *TakeoverBoundarySnapshot
	earlySensitive := false
	if opKey != "" {
		c.mu.Lock()
		if slot := c.awaitingFreshObs[opKey]; slot != nil && slot.pauseID == job.pauseID && slot.earlyFreshObs != nil {
			copied := *slot.earlyFreshObs
			earlyObs = &copied
			earlySensitive = slot.earlySensitive
			delete(c.awaitingFreshObs, opKey)
			if lease := c.activeOpMap[opKey]; lease != nil && lease.capsulePauseID == job.pauseID {
				lease.capsuleFreshObsPending = false
			}
		}
		c.mu.Unlock()
	}
	if earlyObs != nil {
		if earlySensitive || EvaluateTakeoverSnapshotPrivacy(earlyObs, exclusions).Sensitive {
			c.recordSensitiveSkipped(job.pauseID, job.meta)
			return
		}
		if req, ok := buildTakeoverSummaryRequest(beforeSnap, hasBefore, *earlyObs); ok {
			c.synthesizeAndPublishCapsule(baseCtx, job.pauseID, job.meta, req)
			return
		}
		// Fall through only if earlyFreshObs yielded no diff and afterSnap has
		// concrete AX elements to compare.
	}

	// Do NOT synthesize prematurely from a live title-only probe whose AX
	// elements were dropped while beforeSnap had real elements: wait for CUA's
	// post-resume FreshObservation so we neither emit bogus "dismissed <elem>"
	// capsules nor miss a sensitive element on the newly focused window.
	titleOnlyWithoutElements := hasBefore && len(beforeSnap.Elements) > 0 && len(afterSnap.Elements) == 0 && opKey != ""
	if !titleOnlyWithoutElements {
		if req, ok := buildTakeoverSummaryRequest(beforeSnap, hasBefore, afterSnap); ok {
			c.mu.Lock()
			c.clearAwaitingFreshObsLocked(job.meta.OperationID, job.pauseID)
			c.mu.Unlock()
			c.synthesizeAndPublishCapsule(baseCtx, job.pauseID, job.meta, req)
			return
		}
	}

	// No structural AX diff yet (typical on the default production path before
	// CUA's post-resume FreshObservation completes). If FreshObservation arrived
	// while we checked above, synthesize now; otherwise arm the waiting slot.
	if opKey == "" {
		return
	}
	var readySlot *awaitingFreshObsSlot
	var lateEarlyObs TakeoverBoundarySnapshot
	hasLateEarly := false
	c.mu.Lock()
	if !c.closed {
		if slot := c.awaitingFreshObs[opKey]; slot != nil && slot.pauseID == job.pauseID {
			slot.hasBefore = hasBefore
			slot.beforeSnap = beforeSnap
			if slot.earlyFreshObs != nil {
				lateEarlyObs = *slot.earlyFreshObs
				hasLateEarly = true
				readySlot = slot
				delete(c.awaitingFreshObs, opKey)
				if lease := c.activeOpMap[opKey]; lease != nil && lease.capsulePauseID == job.pauseID {
					lease.capsuleFreshObsPending = false
				}
			} else {
				slot.resumeDone = true
			}
		}
	}
	c.mu.Unlock()

	if hasLateEarly && readySlot != nil {
		if readySlot.earlySensitive {
			c.recordSensitiveSkipped(readySlot.pauseID, readySlot.meta)
			return
		}
		c.finalizeCapsuleWithFreshObservation(readySlot, lateEarlyObs)
	}
}

func (c *HumanTakeoverController) finalizeCapsuleWithFreshObservation(
	slot *awaitingFreshObsSlot,
	freshSnap TakeoverBoundarySnapshot,
) {
	baseCtx := c.capsuleCtx
	if slot == nil || baseCtx.Err() != nil {
		return
	}
	exclusions := c.EffectivePrivacyExclusions()
	if slot.hasBefore {
		if d := EvaluateTakeoverSnapshotPrivacy(&slot.beforeSnap, exclusions); d.Sensitive {
			c.recordSensitiveSkipped(slot.pauseID, slot.meta)
			return
		}
	}
	if d := EvaluateTakeoverSnapshotPrivacy(&freshSnap, exclusions); d.Sensitive {
		c.recordSensitiveSkipped(slot.pauseID, slot.meta)
		return
	}
	req, ok := buildTakeoverSummaryRequest(slot.beforeSnap, slot.hasBefore, freshSnap)
	if !ok {
		return
	}
	c.synthesizeAndPublishCapsule(baseCtx, slot.pauseID, slot.meta, req)
}

func (c *HumanTakeoverController) synthesizeAndPublishCapsule(
	baseCtx context.Context,
	pauseID string,
	meta HumanTakeoverOperation,
	req TakeoverSummaryRequest,
) {
	var summary string
	if c.capsuleSummarizer != nil {
		sumCtx, cancelSum := context.WithTimeout(baseCtx, takeoverSummarizeTimeout)
		candidate, sumErr := c.capsuleSummarizer(sumCtx, req)
		cancelSum()
		if sumErr == nil {
			summary = strings.TrimSpace(candidate)
		}
	}
	if summary == "" {
		summary = SummarizeTakeoverDiffDeterministic(req)
	}
	summary = truncateRunes(sanitizeTakeoverInlineText(summary, MaxCUAHintRunes*2), MaxCUAHintRunes)
	if summary == "" {
		return
	}

	// Re-run hard privacy fuse on the generated summary (zero sensitive bytes
	// may ever escape model output or deterministic diff).
	if d := evaluateTakeoverSummaryTextPrivacy(summary); d.Sensitive {
		c.recordSensitiveSkipped(pauseID, meta)
		return
	}

	workspaceDir := strings.TrimSpace(meta.WorkspaceDir)
	if workspaceDir == "" && c.workspaceResolver != nil {
		workspaceDir = strings.TrimSpace(c.workspaceResolver(meta))
	}

	nowWall := c.clock.NowWall().UTC()
	nowMono := c.clock.NowMono()
	ttl := c.capsuleTTL
	if ttl <= 0 {
		ttl = DefaultTakeoverCapsuleTTL
	}
	capsule := TakeoverHintCapsule{
		CapsuleID:          "cap-" + rand.Text(),
		PauseID:            pauseID,
		RoomID:             meta.RoomID,
		AgentID:            meta.AgentID,
		AppBundleID:        req.AppBundleID,
		AppName:            req.AppName,
		WindowTitlePattern: req.WindowTitlePattern,
		Summary:            summary,
		SensitiveSkipped:   false,
		CreatedAt:          nowWall.Format(time.RFC3339),
		ExpiresAt:          nowWall.Add(ttl).Format(time.RFC3339),
	}
	rec := &pendingCapsuleRecord{
		capsule:      capsule,
		workspaceDir: workspaceDir,
		expiresMono:  nowMono + ttl,
	}
	outcome := &TakeoverCapsuleOutcome{
		PauseID:          pauseID,
		RoomID:           meta.RoomID,
		SensitiveSkipped: false,
		HasCapsule:       true,
		UpdatedAt:        nowWall.Format(time.RFC3339),
	}

	effectiveExclusions := c.EffectivePrivacyExclusions()
	c.mu.Lock()
	if !c.capsuleCurrentLocked(meta.OperationID, pauseID) {
		c.mu.Unlock()
		return
	}
	if c.privacyFailClosed ||
		c.capsuleTripsPrivacyLocked(capsule, effectiveExclusions) ||
		c.capsuleTripsPrivacyLocked(capsule, c.privacyExclusions) {
		c.mu.Unlock()
		c.recordSensitiveSkipped(pauseID, meta)
		return
	}
	c.pendingCapsule = rec
	c.lastCapsuleOutcome = outcome
	if meta.RoomID != "" {
		if c.roomPendingCapsules == nil {
			c.roomPendingCapsules = map[string]*pendingCapsuleRecord{}
		}
		if c.roomCapsuleOutcomes == nil {
			c.roomCapsuleOutcomes = map[string]*TakeoverCapsuleOutcome{}
		}
		c.roomPendingCapsules[meta.RoomID] = rec
		c.roomCapsuleOutcomes[meta.RoomID] = outcome
	}
	c.stateSeq++
	c.enqueueNotifyLocked()
	c.mu.Unlock()
}

func (c *HumanTakeoverController) pruneAwaitingFreshObsLocked(nowMono time.Duration) {
	for opID, slot := range c.awaitingFreshObs {
		if slot == nil || nowMono >= slot.expiresMono {
			delete(c.awaitingFreshObs, opID)
		}
	}
}

func (c *HumanTakeoverController) clearAwaitingFreshObsLocked(opID, pauseID string) {
	if slot := c.awaitingFreshObs[opID]; slot != nil && slot.pauseID == pauseID {
		delete(c.awaitingFreshObs, opID)
	}
}

func (c *HumanTakeoverController) recordSensitiveSkipped(pauseID string, meta HumanTakeoverOperation) {
	roomID := meta.RoomID
	nowWall := c.clock.NowWall().UTC().Format(time.RFC3339)
	outcome := &TakeoverCapsuleOutcome{
		PauseID:          pauseID,
		RoomID:           roomID,
		SensitiveSkipped: true,
		HasCapsule:       false,
		UpdatedAt:        nowWall,
	}
	c.mu.Lock()
	if !c.capsuleCurrentLocked(meta.OperationID, pauseID) {
		c.mu.Unlock()
		return
	}
	if lease := c.activeOpMap[meta.OperationID]; lease != nil && lease.capsulePauseID == pauseID {
		// Prevent duplicate sensitive_skipped counts or resurrection for this pause.
		lease.capsulePauseID = ""
		lease.capsuleFreshObsPending = false
	}
	c.sensitiveSkippedCount++
	if c.pendingCapsule != nil && (c.pendingCapsule.capsule.PauseID == pauseID || c.pendingCapsule.capsule.RoomID == roomID) {
		c.pendingCapsule.privacyPurged = true
		c.pendingCapsule.dismissed = true
		c.pendingCapsule = nil
	}
	c.lastCapsuleOutcome = outcome
	c.clearAwaitingFreshObsLocked(meta.OperationID, pauseID)
	if roomID != "" {
		if rec := c.roomPendingCapsules[roomID]; rec != nil {
			rec.privacyPurged = true
			rec.dismissed = true
		}
		delete(c.roomPendingCapsules, roomID)
		if c.roomCapsuleOutcomes == nil {
			c.roomCapsuleOutcomes = map[string]*TakeoverCapsuleOutcome{}
		}
		c.roomCapsuleOutcomes[roomID] = outcome
	}
	c.stateSeq++
	c.enqueueNotifyLocked()
	c.mu.Unlock()
}

func (c *HumanTakeoverController) pruneExpiredCapsulesLocked(nowMono time.Duration) {
	if c.pendingCapsule != nil && nowMono >= c.pendingCapsule.expiresMono {
		c.pendingCapsule.dismissed = true
		c.pendingCapsule = nil
	}
	for rid, rec := range c.roomPendingCapsules {
		if rec == nil || nowMono >= rec.expiresMono {
			if rec != nil {
				rec.dismissed = true
			}
			delete(c.roomPendingCapsules, rid)
		}
	}
}

func (c *HumanTakeoverController) findPendingCapsuleLocked(capsuleID, roomID string) *pendingCapsuleRecord {
	if roomID != "" {
		if rec := c.roomPendingCapsules[roomID]; rec != nil && rec.capsule.CapsuleID == capsuleID {
			return rec
		}
		if c.pendingCapsule != nil &&
			c.pendingCapsule.capsule.CapsuleID == capsuleID &&
			c.pendingCapsule.capsule.RoomID == roomID {
			return c.pendingCapsule
		}
		// Never cross room boundaries when a room_id is explicitly specified.
		return nil
	}
	if c.pendingCapsule != nil && c.pendingCapsule.capsule.CapsuleID == capsuleID {
		return c.pendingCapsule
	}
	for _, rec := range c.roomPendingCapsules {
		if rec != nil && rec.capsule.CapsuleID == capsuleID {
			return rec
		}
	}
	return nil
}

func (c *HumanTakeoverController) clearPendingCapsuleLocked(capsuleID, roomID string) bool {
	cleared := false
	if c.pendingCapsule != nil && (capsuleID == "" || c.pendingCapsule.capsule.CapsuleID == capsuleID) &&
		(roomID == "" || c.pendingCapsule.capsule.RoomID == roomID) {
		c.pendingCapsule.dismissed = true
		c.pendingCapsule = nil
		cleared = true
	}
	if roomID != "" {
		if rec := c.roomPendingCapsules[roomID]; rec != nil && (capsuleID == "" || rec.capsule.CapsuleID == capsuleID) {
			rec.dismissed = true
			delete(c.roomPendingCapsules, roomID)
			cleared = true
		}
	} else if capsuleID != "" {
		for rid, rec := range c.roomPendingCapsules {
			if rec != nil && rec.capsule.CapsuleID == capsuleID {
				rec.dismissed = true
				delete(c.roomPendingCapsules, rid)
				cleared = true
			}
		}
	} else {
		for rid, rec := range c.roomPendingCapsules {
			if rec != nil {
				rec.dismissed = true
			}
			delete(c.roomPendingCapsules, rid)
			cleared = true
		}
	}
	return cleared
}

func (c *HumanTakeoverController) capsuleTripsPrivacyLocked(capsule TakeoverHintCapsule, rules []PrivacyExclusionRule) bool {
	if matchesPrivacyExclusionRules(capsule.AppBundleID, capsule.AppName, capsule.WindowTitlePattern, "", rules) {
		return true
	}
	if matchesPrivacyExclusionText(capsule.Summary, rules) {
		return true
	}
	return evaluateTakeoverSummaryTextPrivacy(capsule.Summary).Sensitive
}

func buildTakeoverSummaryRequest(
	before TakeoverBoundarySnapshot,
	hasBefore bool,
	after TakeoverBoundarySnapshot,
) (TakeoverSummaryRequest, bool) {
	bundleID := strings.ToLower(strings.TrimSpace(after.AppBundleID))
	if bundleID == "" {
		bundleID = strings.ToLower(strings.TrimSpace(before.AppBundleID))
	}
	appName := strings.TrimSpace(after.AppName)
	if appName == "" {
		appName = strings.TrimSpace(before.AppName)
	}
	if bundleID == "" {
		return TakeoverSummaryRequest{}, false
	}

	windowAfter := strings.TrimSpace(after.WindowTitle)
	windowBefore := strings.TrimSpace(before.WindowTitle)
	windowPattern := deriveWindowTitlePattern(windowBefore, windowAfter)

	beforeMap := indexAXElements(before.Elements)
	afterMap := indexAXElements(after.Elements)

	var added, removed, changed []string
	if hasBefore && len(after.Elements) > 0 {
		for key, afterDesc := range afterMap {
			beforeDesc, existed := beforeMap[key]
			if !existed {
				added = append(added, afterDesc)
			} else if beforeDesc != afterDesc {
				changed = append(changed, afterDesc)
			}
		}
		for key, beforeDesc := range beforeMap {
			if _, still := afterMap[key]; !still {
				removed = append(removed, beforeDesc)
			}
		}
		slices.Sort(added)
		slices.Sort(removed)
		slices.Sort(changed)
	}

	// If before and after have identical window title and identical element
	// trees, there is no meaningful workaround to summarize.
	if hasBefore && windowBefore == windowAfter && len(added) == 0 && len(removed) == 0 && len(changed) == 0 {
		return TakeoverSummaryRequest{}, false
	}

	return TakeoverSummaryRequest{
		AppBundleID:        bundleID,
		AppName:            appName,
		WindowTitleBefore:  windowBefore,
		WindowTitleAfter:   windowAfter,
		WindowTitlePattern: windowPattern,
		AddedElements:      capStrings(added, 6),
		RemovedElements:    capStrings(removed, 4),
		ChangedElements:    capStrings(changed, 6),
		MaxRunes:           MaxCUAHintRunes,
	}, true
}

// SummarizeTakeoverDiffDeterministic produces a concise (<= 40 runes) human-
// readable workaround hint from a privacy-cleared structural AX diff without
// any network calls.
func SummarizeTakeoverDiffDeterministic(req TakeoverSummaryRequest) string {
	app := req.AppName
	if app == "" {
		app = req.AppBundleID
	}
	limit := req.MaxRunes
	if limit <= 0 || limit > MaxCUAHintRunes {
		limit = MaxCUAHintRunes
	}
	var raw string
	switch {
	case len(req.ChangedElements) > 0:
		raw = fmt.Sprintf("In %s: set %s", app, req.ChangedElements[0])
	case len(req.AddedElements) > 0 && len(req.RemovedElements) > 0:
		added := stripElementStateSuffix(req.AddedElements[0])
		removed := stripElementStateSuffix(req.RemovedElements[0])
		compact := fmt.Sprintf("%s: %s -> %s", app, removed, added)
		if len([]rune(compact)) <= limit {
			raw = compact
		} else {
			raw = fmt.Sprintf("%s: %s", app, added)
		}
	case len(req.AddedElements) > 0:
		raw = fmt.Sprintf("In %s: opened %s", app, req.AddedElements[0])
	case len(req.RemovedElements) > 0:
		raw = fmt.Sprintf("In %s: dismissed %s", app, req.RemovedElements[0])
	case req.WindowTitleAfter != "" && req.WindowTitleAfter != req.WindowTitleBefore:
		raw = fmt.Sprintf("In %s: switched to %s", app, req.WindowTitleAfter)
	case req.WindowTitleAfter != "":
		raw = fmt.Sprintf("In %s (%s): manual UI step", app, req.WindowTitleAfter)
	default:
		raw = fmt.Sprintf("In %s: manual UI workaround", app)
	}
	return truncateRunes(sanitizeTakeoverInlineText(raw, limit*2), limit)
}

func stripElementStateSuffix(desc string) string {
	if idx := strings.LastIndex(desc, " ("); idx > 0 && strings.HasSuffix(desc, ")") {
		return strings.TrimSpace(desc[:idx])
	}
	return strings.TrimSpace(desc)
}

func deriveWindowTitlePattern(before, after string) string {
	target := after
	if target == "" {
		target = before
	}
	target = sanitizeTakeoverInlineText(target, 96)
	if target == "" {
		return ""
	}
	// Strip volatile suffixes like " - Page 3" or trailing timestamps if the
	// prefix is stable across before/after.
	if before != "" && after != "" && before != after {
		prefix := commonPrefixRunes(before, after)
		prefix = strings.TrimRight(prefix, " -—|:/")
		if len([]rune(prefix)) >= 4 {
			return prefix + "*"
		}
	}
	return target
}

func commonPrefixRunes(a, b string) string {
	ra := []rune(a)
	rb := []rune(b)
	n := min(len(ra), len(rb))
	i := 0
	for i < n && ra[i] == rb[i] {
		i++
	}
	return string(ra[:i])
}

func indexAXElements(elements []TakeoverAXElementSummary) map[string]string {
	out := make(map[string]string, len(elements))
	for _, el := range elements {
		if el.IsSecure || isSecureAXRole(el.Role) {
			continue
		}
		name := el.Title
		if name == "" {
			name = el.Label
		}
		if name == "" {
			continue
		}
		key := strings.ToLower(el.Role) + "|" + strings.ToLower(name)
		desc := name
		if el.State != "" {
			desc = name + " (" + el.State + ")"
		}
		out[key] = desc
	}
	return out
}

func capStrings(items []string, limit int) []string {
	if len(items) <= limit {
		return items
	}
	return items[:limit]
}
