package uiruntime

import (
	"context"
	"crypto/rand"
	"errors"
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

type capsulePrivacyBinding struct {
	lossy           bool
	exclusionDigest privacyExclusionDigest
}

type inFlightCapsuleSynthesis struct {
	gen         uint64
	opID        string
	pauseID     string
	roomID      string
	ctx         context.Context
	cancel      context.CancelFunc
	invalidated bool
}

type pendingCapsuleRecord struct {
	capsule         TakeoverHintCapsule
	workspaceDir    string
	expiresMono     time.Duration
	dismissed       bool
	privacyPurged   bool
	lossy           bool
	exclusionDigest privacyExclusionDigest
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

func (c *HumanTakeoverController) cancelCapsuleLocked(lease *activeOpLease) {
	lease.pauseCapture = nil
	lease.capsulePauseID = ""
	lease.capsuleFreshObsPending = false
	if lease.capsuleSynthesis != nil {
		lease.capsuleSynthesis.invalidated = true
		if lease.capsuleSynthesis.cancel != nil {
			lease.capsuleSynthesis.cancel()
		}
		lease.capsuleSynthesis = nil
	}
	if c.activeOpMap[lease.opID] == lease {
		delete(c.awaitingFreshObs, lease.opID)
	}
}

func (c *HumanTakeoverController) capsuleCurrentLocked(opID, pauseID string) bool {
	lease := c.activeOpMap[opID]
	return !c.closed && lease != nil && !lease.stopped && lease.capsulePauseID == pauseID
}

func (c *HumanTakeoverController) beginCapsuleSynthesisLocked(
	opID, pauseID, roomID string,
) *inFlightCapsuleSynthesis {
	if !c.capsuleCurrentLocked(opID, pauseID) {
		return nil
	}
	lease := c.activeOpMap[opID]
	if lease.capsuleSynthesis != nil {
		lease.capsuleSynthesis.invalidated = true
		if lease.capsuleSynthesis.cancel != nil {
			lease.capsuleSynthesis.cancel()
		}
		lease.capsuleSynthesis = nil
	}
	c.nextSynthesisGen++
	ctx, cancel := context.WithCancel(c.capsuleCtx)
	synth := &inFlightCapsuleSynthesis{
		gen:     c.nextSynthesisGen,
		opID:    opID,
		pauseID: pauseID,
		roomID:  roomID,
		ctx:     ctx,
		cancel:  cancel,
	}
	lease.capsuleSynthesis = synth
	return synth
}

func (c *HumanTakeoverController) isCapsuleSynthesisActiveLocked(synth *inFlightCapsuleSynthesis) bool {
	if synth == nil || synth.invalidated || c.closed {
		return false
	}
	lease := c.activeOpMap[synth.opID]
	return lease != nil && !lease.stopped &&
		lease.capsulePauseID == synth.pauseID &&
		lease.capsuleSynthesis == synth
}

func (c *HumanTakeoverController) finishCapsuleSynthesis(synth *inFlightCapsuleSynthesis) {
	if synth == nil {
		return
	}
	if synth.cancel != nil {
		synth.cancel()
	}
	c.mu.Lock()
	if lease := c.activeOpMap[synth.opID]; lease != nil && lease.capsuleSynthesis == synth {
		lease.capsuleSynthesis = nil
	}
	c.mu.Unlock()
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
// It is O(1) when no post-resume observation, in-flight synthesis, or pending
// capsule for this operation is active, and runs synthesis on a tracked
// background goroutine so CUA tool execution is never blocked.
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
	slot := c.awaitingFreshObs[key]
	if slot != nil && nowMono >= slot.expiresMono {
		delete(c.awaitingFreshObs, key)
		slot = nil
	}
	if slot == nil {
		lease := c.activeOpMap[key]
		if lease != nil && !lease.stopped && lease.capsulePauseID != "" {
			pauseID := lease.capsulePauseID
			meta := lease.meta
			inFlight := lease.capsuleSynthesis != nil &&
				!lease.capsuleSynthesis.invalidated &&
				lease.capsuleSynthesis.pauseID == pauseID
			hasPendingForPause := c.hasLivePendingCapsuleForPauseLocked(pauseID, meta.RoomID, nowMono)
			if obsSensitive && (lease.capsuleFreshObsPending || inFlight || hasPendingForPause) {
				var cancelFn context.CancelFunc
				if lease.capsuleSynthesis != nil {
					lease.capsuleSynthesis.invalidated = true
					cancelFn = lease.capsuleSynthesis.cancel
					lease.capsuleSynthesis = nil
				}
				lease.capsuleFreshObsPending = false
				c.mu.Unlock()
				if cancelFn != nil {
					cancelFn()
				}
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
	if obsSensitive {
		c.mu.Unlock()
		c.recordSensitiveSkipped(slot.pauseID, slot.meta)
		return
	}
	synth := c.beginCapsuleSynthesisLocked(key, slot.pauseID, slot.meta.RoomID)
	if synth == nil {
		c.mu.Unlock()
		return
	}
	c.capsuleWG.Add(1)
	c.mu.Unlock()

	go func() {
		defer c.capsuleWG.Done()
		c.finalizeCapsuleWithFreshObservation(slot, sanitized, synth)
	}()
}

// needsFreshObservationLocked performs strictly O(1) per-operation/room checks
// without scanning unrelated rooms so idle observations stay constant-time.
func (c *HumanTakeoverController) needsFreshObservationLocked(key string, nowMono time.Duration) bool {
	if c.closed {
		return false
	}
	if slot := c.awaitingFreshObs[key]; slot != nil {
		if nowMono >= slot.expiresMono {
			delete(c.awaitingFreshObs, key)
		} else {
			return true
		}
	}
	lease := c.activeOpMap[key]
	if lease == nil || lease.stopped || lease.capsulePauseID == "" {
		return false
	}
	if lease.capsuleFreshObsPending {
		return true
	}
	if lease.capsuleSynthesis != nil &&
		!lease.capsuleSynthesis.invalidated &&
		lease.capsuleSynthesis.pauseID == lease.capsulePauseID {
		return true
	}
	return c.hasLivePendingCapsuleForPauseLocked(lease.capsulePauseID, lease.meta.RoomID, nowMono)
}

func (c *HumanTakeoverController) hasLivePendingCapsuleForPauseLocked(pauseID, roomID string, nowMono time.Duration) bool {
	if pauseID == "" {
		return false
	}
	if c.pendingCapsule != nil {
		if nowMono >= c.pendingCapsule.expiresMono {
			c.pendingCapsule.dismissed = true
			c.pendingCapsule = nil
		} else if c.pendingCapsule.capsule.PauseID == pauseID {
			return true
		}
	}
	if roomID != "" {
		if rec := c.roomPendingCapsules[roomID]; rec != nil {
			if nowMono >= rec.expiresMono {
				rec.dismissed = true
				delete(c.roomPendingCapsules, roomID)
			} else if rec.capsule.PauseID == pauseID {
				return true
			}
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
	exclDigest := computePrivacyExclusionsDigest(exclusions)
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
	var earlySynth *inFlightCapsuleSynthesis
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
			earlySynth = c.beginCapsuleSynthesisLocked(opKey, job.pauseID, job.meta.RoomID)
		}
		c.mu.Unlock()
	}
	if earlyObs != nil {
		if earlySensitive || EvaluateTakeoverSnapshotPrivacy(earlyObs, exclusions).Sensitive {
			c.finishCapsuleSynthesis(earlySynth)
			c.recordSensitiveSkipped(job.pauseID, job.meta)
			return
		}
		if req, ok := buildTakeoverSummaryRequest(beforeSnap, hasBefore, *earlyObs); ok {
			if earlySynth == nil {
				return
			}
			binding := capsulePrivacyBinding{
				lossy:           (hasBefore && beforeSnap.lossy) || earlyObs.lossy,
				exclusionDigest: exclDigest,
			}
			c.synthesizeAndPublishCapsule(earlySynth, job.pauseID, job.meta, req, binding)
			return
		}
		c.finishCapsuleSynthesis(earlySynth)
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
			if lease := c.activeOpMap[opKey]; lease != nil && lease.capsulePauseID == job.pauseID {
				lease.capsuleFreshObsPending = false
			}
			synth := c.beginCapsuleSynthesisLocked(opKey, job.pauseID, job.meta.RoomID)
			c.mu.Unlock()
			if synth == nil {
				return
			}
			binding := capsulePrivacyBinding{
				lossy:           (hasBefore && beforeSnap.lossy) || afterSnap.lossy,
				exclusionDigest: exclDigest,
			}
			c.synthesizeAndPublishCapsule(synth, job.pauseID, job.meta, req, binding)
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
	var lateSynth *inFlightCapsuleSynthesis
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
				if !slot.earlySensitive {
					lateSynth = c.beginCapsuleSynthesisLocked(opKey, slot.pauseID, slot.meta.RoomID)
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
		if lateSynth == nil {
			return
		}
		c.finalizeCapsuleWithFreshObservation(readySlot, lateEarlyObs, lateSynth)
	}
}

func (c *HumanTakeoverController) finalizeCapsuleWithFreshObservation(
	slot *awaitingFreshObsSlot,
	freshSnap TakeoverBoundarySnapshot,
	synth *inFlightCapsuleSynthesis,
) {
	defer c.finishCapsuleSynthesis(synth)
	if slot == nil || synth == nil || synth.ctx.Err() != nil {
		return
	}
	exclusions := c.EffectivePrivacyExclusions()
	exclDigest := computePrivacyExclusionsDigest(exclusions)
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
	binding := capsulePrivacyBinding{
		lossy:           (slot.hasBefore && slot.beforeSnap.lossy) || freshSnap.lossy,
		exclusionDigest: exclDigest,
	}
	c.synthesizeAndPublishCapsule(synth, slot.pauseID, slot.meta, req, binding)
}

func (c *HumanTakeoverController) synthesizeAndPublishCapsule(
	synth *inFlightCapsuleSynthesis,
	pauseID string,
	meta HumanTakeoverOperation,
	req TakeoverSummaryRequest,
	binding capsulePrivacyBinding,
) {
	defer c.finishCapsuleSynthesis(synth)
	if synth == nil || synth.ctx.Err() != nil {
		return
	}

	var summary string
	if c.capsuleSummarizer != nil {
		sumCtx, cancelSum := context.WithTimeout(synth.ctx, takeoverSummarizeTimeout)
		candidate, sumErr := c.capsuleSummarizer(sumCtx, req)
		cancelSum()
		if sumErr == nil {
			summary = strings.TrimSpace(candidate)
		}
	}

	// Abort immediately if a late sensitive observation or pause reset
	// invalidated this synthesis while the summarizer was in-flight.
	c.mu.Lock()
	stillActive := c.isCapsuleSynthesisActiveLocked(synth)
	c.mu.Unlock()
	if !stillActive {
		return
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
		capsule:         capsule,
		workspaceDir:    workspaceDir,
		expiresMono:     nowMono + ttl,
		lossy:           binding.lossy,
		exclusionDigest: binding.exclusionDigest,
	}
	outcome := &TakeoverCapsuleOutcome{
		PauseID:          pauseID,
		RoomID:           meta.RoomID,
		SensitiveSkipped: false,
		HasCapsule:       true,
		UpdatedAt:        nowWall.Format(time.RFC3339),
	}

	// Serialize publication against SetPrivacyExclusionsWithFailClosed and
	// re-verify both in-flight synthesis validity and current effective
	// exclusion digest / fail-closed state before publishing.
	c.capsulePersistMu.Lock()
	effectiveExclusions := c.EffectivePrivacyExclusions()
	currentDigest := computePrivacyExclusionsDigest(effectiveExclusions)
	c.mu.Lock()
	if !c.isCapsuleSynthesisActiveLocked(synth) {
		c.mu.Unlock()
		c.capsulePersistMu.Unlock()
		return
	}
	if c.privacyFailClosed ||
		(binding.lossy && currentDigest != binding.exclusionDigest) ||
		c.capsuleTripsPrivacyLocked(capsule, effectiveExclusions) ||
		c.capsuleTripsPrivacyLocked(capsule, c.privacyExclusions) {
		c.mu.Unlock()
		c.capsulePersistMu.Unlock()
		c.recordSensitiveSkipped(pauseID, meta)
		return
	}
	rec.exclusionDigest = currentDigest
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
	c.capsulePersistMu.Unlock()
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
	var cancelFn context.CancelFunc
	c.mu.Lock()
	if !c.capsuleCurrentLocked(meta.OperationID, pauseID) {
		c.mu.Unlock()
		return
	}
	if lease := c.activeOpMap[meta.OperationID]; lease != nil && lease.capsulePauseID == pauseID {
		// Prevent duplicate sensitive_skipped counts or resurrection for this pause.
		lease.capsulePauseID = ""
		lease.capsuleFreshObsPending = false
		if lease.capsuleSynthesis != nil {
			lease.capsuleSynthesis.invalidated = true
			cancelFn = lease.capsuleSynthesis.cancel
			lease.capsuleSynthesis = nil
		}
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
	if cancelFn != nil {
		cancelFn()
	}
}
