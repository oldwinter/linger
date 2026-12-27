package uiruntime

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"
)

func mergeEffectiveExclusions(base []PrivacyExclusionRule, failClosed bool, extra []PrivacyExclusionRule) []PrivacyExclusionRule {
	if !failClosed && len(extra) == 0 {
		return base
	}
	extraLen := len(extra)
	if failClosed {
		extraLen++
	}
	out := make([]PrivacyExclusionRule, 0, len(base)+extraLen)
	out = append(out, base...)
	if failClosed {
		out = append(out, corruptedPrivacyExclusionsFailClosedRule)
	}
	out = append(out, extra...)
	return out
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
	var extra []PrivacyExclusionRule
	if c.privacyExclusionsProvider != nil {
		extra = c.privacyExclusionsProvider()
	}
	effective := mergeEffectiveExclusions(copied, failClosed, extra)
	effectiveDigest := computePrivacyExclusionsDigest(effective)

	c.mu.Lock()
	c.privacyExclusions = copied
	c.privacyFailClosed = failClosed
	if c.purgePendingCapsulesAgainstExclusionsLocked(effective, effectiveDigest, failClosed) {
		c.stateSeq++
		c.enqueueNotifyLocked()
	}
	c.mu.Unlock()
}

func (c *HumanTakeoverController) reconcilePendingCapsulesAgainstProvider() {
	if c == nil || c.privacyExclusionsProvider == nil {
		return
	}
	c.mu.Lock()
	needCheck := !c.closed && (c.pendingCapsule != nil || len(c.roomPendingCapsules) > 0)
	c.mu.Unlock()
	if !needCheck {
		return
	}
	c.capsulePersistMu.Lock()
	defer c.capsulePersistMu.Unlock()
	exclusions := c.EffectivePrivacyExclusions()
	digest := computePrivacyExclusionsDigest(exclusions)
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	if c.purgePendingCapsulesAgainstExclusionsLocked(exclusions, digest, c.privacyFailClosed) {
		c.stateSeq++
		c.enqueueNotifyLocked()
	}
}

func (c *HumanTakeoverController) purgePendingCapsulesAgainstExclusionsLocked(
	exclusions []PrivacyExclusionRule,
	digest privacyExclusionDigest,
	failClosed bool,
) bool {
	purged := false
	var purgedRecs map[*pendingCapsuleRecord]struct{}
	markPurged := func(rec *pendingCapsuleRecord) {
		rec.privacyPurged = true
		rec.dismissed = true
		purged = true
		if purgedRecs == nil {
			purgedRecs = map[*pendingCapsuleRecord]struct{}{}
		}
		if _, seen := purgedRecs[rec]; seen {
			return
		}
		purgedRecs[rec] = struct{}{}
		c.sensitiveSkippedCount++
		nowWall := c.clock.NowWall().UTC().Format(time.RFC3339)
		outcome := &TakeoverCapsuleOutcome{
			PauseID:          rec.capsule.PauseID,
			RoomID:           rec.capsule.RoomID,
			SensitiveSkipped: true,
			HasCapsule:       false,
			UpdatedAt:        nowWall,
		}
		if c.lastCapsuleOutcome != nil && c.lastCapsuleOutcome.PauseID == rec.capsule.PauseID {
			c.lastCapsuleOutcome = outcome
		}
		if rec.capsule.RoomID != "" {
			if c.roomCapsuleOutcomes == nil {
				c.roomCapsuleOutcomes = map[string]*TakeoverCapsuleOutcome{}
			}
			if cur := c.roomCapsuleOutcomes[rec.capsule.RoomID]; cur == nil || cur.PauseID == rec.capsule.PauseID {
				c.roomCapsuleOutcomes[rec.capsule.RoomID] = outcome
			}
		}
	}
	shouldPurge := func(rec *pendingCapsuleRecord) bool {
		if rec == nil {
			return false
		}
		return failClosed ||
			rec.exclusionDigest != digest ||
			c.capsuleTripsPrivacyLocked(rec.capsule, exclusions)
	}
	if shouldPurge(c.pendingCapsule) {
		markPurged(c.pendingCapsule)
		c.pendingCapsule = nil
	}
	for rid, rec := range c.roomPendingCapsules {
		if shouldPurge(rec) {
			markPurged(rec)
			delete(c.roomPendingCapsules, rid)
		}
	}
	return purged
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

var errRememberPrivacyInvalidated = errors.New("takeover capsule privacy state invalidated before commit")

func (c *HumanTakeoverController) isCapsulePrivacyInvalidatedLocked(
	rec *pendingCapsuleRecord,
	liveExclusions []PrivacyExclusionRule,
	liveDigest privacyExclusionDigest,
) bool {
	capsule := rec.capsule
	return c.privacyFailClosed || rec.privacyPurged || capsule.SensitiveSkipped ||
		rec.exclusionDigest != liveDigest ||
		c.capsuleTripsPrivacyLocked(capsule, c.privacyExclusions) ||
		c.capsuleTripsPrivacyLocked(capsule, liveExclusions)
}

func (c *HumanTakeoverController) retractPendingCapsulePrivacyLocked(
	cid string,
	rec *pendingCapsuleRecord,
	recNow *pendingCapsuleRecord,
) {
	if recNow == nil || recNow != rec {
		return
	}
	capsule := rec.capsule
	rec.privacyPurged = true
	rec.dismissed = true
	if !c.clearPendingCapsuleLocked(cid, capsule.RoomID) {
		return
	}
	c.sensitiveSkippedCount++
	nowWall := c.clock.NowWall().UTC().Format(time.RFC3339)
	outcome := &TakeoverCapsuleOutcome{
		PauseID:          capsule.PauseID,
		RoomID:           capsule.RoomID,
		SensitiveSkipped: true,
		HasCapsule:       false,
		UpdatedAt:        nowWall,
	}
	if c.lastCapsuleOutcome != nil && c.lastCapsuleOutcome.PauseID == capsule.PauseID {
		c.lastCapsuleOutcome = outcome
	}
	if capsule.RoomID != "" {
		if c.roomCapsuleOutcomes == nil {
			c.roomCapsuleOutcomes = map[string]*TakeoverCapsuleOutcome{}
		}
		c.roomCapsuleOutcomes[capsule.RoomID] = outcome
	}
	c.stateSeq++
	c.enqueueNotifyLocked()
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
	// concurrent fail-closed switches, provider updates, or dismissals cannot
	// be bypassed.
	c.capsulePersistMu.Lock()
	exclusions := c.EffectivePrivacyExclusions()
	currentDigest := computePrivacyExclusionsDigest(exclusions)

	c.mu.Lock()
	c.pruneExpiredCapsulesLocked(c.clock.NowMono())
	recNow := c.findPendingCapsuleLocked(cid, rid)
	if c.isCapsulePrivacyInvalidatedLocked(rec, exclusions, currentDigest) {
		c.retractPendingCapsulePrivacyLocked(cid, rec, recNow)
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
	// Lock order: capsulePersistMu -> workspace lock -> mu (never reversed).
	// Re-validate live provider rules and controller privacy state inside the
	// workspace-locked critical section immediately before writing to disk so
	// provider updates arriving during a contended workspace-lock wait abort
	// with zero disk writes and zero callbacks.
	saved, err := store.RememberWithGuard(CUAHintEntry{
		AppBundleID:        capsule.AppBundleID,
		AppName:            capsule.AppName,
		WindowTitlePattern: capsule.WindowTitlePattern,
		ConciseHint:        capsule.Summary,
		CreatedAt:          capsule.CreatedAt,
	}, exclusions, func() error {
		liveExclusions := c.EffectivePrivacyExclusions()
		liveDigest := computePrivacyExclusionsDigest(liveExclusions)
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.isCapsulePrivacyInvalidatedLocked(rec, liveExclusions, liveDigest) {
			return errRememberPrivacyInvalidated
		}
		c.pruneExpiredCapsulesLocked(c.clock.NowMono())
		recNow := c.findPendingCapsuleLocked(cid, rid)
		if c.closed || rec.dismissed || recNow == nil || recNow != rec {
			return ErrCapsuleNotFound
		}
		return nil
	})
	if err != nil {
		if errors.Is(err, errRememberPrivacyInvalidated) {
			c.mu.Lock()
			c.retractPendingCapsulePrivacyLocked(cid, rec, c.findPendingCapsuleLocked(cid, rid))
			snap := c.snapshotLocked(c.clock.NowMono())
			c.mu.Unlock()
			c.capsulePersistMu.Unlock()
			return CUAHintEntry{}, snap, ErrCapsuleSensitiveSkipped
		}
		if errors.Is(err, ErrCapsuleNotFound) {
			c.mu.Lock()
			snap := c.snapshotLocked(c.clock.NowMono())
			c.mu.Unlock()
			c.capsulePersistMu.Unlock()
			return CUAHintEntry{}, snap, ErrCapsuleNotFound
		}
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
	var extra []PrivacyExclusionRule
	if provider != nil {
		extra = provider()
	}
	return mergeEffectiveExclusions(base, failClosed, extra)
}
