package mcpproxy

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// ToolBaselineStore persists approved MCP server tools/list baseline digests
// and tracks pending drifts and process-local verifications.
type ToolBaselineStore struct {
	mu               sync.Mutex
	filePath         string
	now              func() time.Time
	failClosed       bool
	failClosedReason string
	updatedAt        string
	lastFileDigest   [sha256.Size]byte
	hasLoadedFile    bool
	approved         map[string]ToolBaselineEntry
	pending          map[string]*pendingDriftRecord
	rejectedDigests  map[string]string
	// verifiedDigests tracks digests verified via a live tools/list or exact
	// owner approval within this daemon process. It is intentionally NOT
	// persisted to disk so direct tools/call invocations after a daemon
	// restart must fail closed until live tools/list is re-verified.
	verifiedDigests map[string]string
	// issuedCursors tracks bounded per-server nextCursor tokens emitted by
	// verified tools/list responses under the current verifiedDigests epoch.
	// Intentionally NOT persisted so pre-restart cursors fail closed.
	issuedCursors map[string]*issuedCursorSet
}

// NewToolBaselineStore creates a ToolBaselineStore persisted under stateDir
// (at <stateDir>/mcp-tools-baselines.json) or an in-memory store when stateDir
// is empty. Any unreadable, symlinked, hard-linked, unsafe-permission, or
// corrupted baseline file places the store into fail-closed mode.
func NewToolBaselineStore(stateDir string) *ToolBaselineStore {
	return NewToolBaselineStoreWithClock(stateDir, time.Now)
}

// NewToolBaselineStoreWithClock creates a ToolBaselineStore using a custom clock.
func NewToolBaselineStoreWithClock(stateDir string, now func() time.Time) *ToolBaselineStore {
	if now == nil {
		now = time.Now
	}
	trimmed := strings.TrimSpace(stateDir)
	filePath := ""
	if trimmed != "" {
		filePath = filepath.Join(trimmed, ToolsBaselineFileName)
	}
	s := &ToolBaselineStore{
		filePath:        filePath,
		now:             now,
		approved:        make(map[string]ToolBaselineEntry),
		pending:         make(map[string]*pendingDriftRecord),
		rejectedDigests: make(map[string]string),
		verifiedDigests: make(map[string]string),
		issuedCursors:   make(map[string]*issuedCursorSet),
	}
	s.loadFromDiskLocked()
	return s
}

// FailClosed reports whether the baseline store entered fail-closed mode due to
// a corrupted, tampered, symlinked, hard-linked, or unsafe-permission file.
func (s *ToolBaselineStore) FailClosed() (bool, string) {
	if s == nil {
		return false, ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.verifyBackingFileLocked()
	return s.failClosed, s.failClosedReason
}

// EvaluateToolsList checks a live canonical tools/list snapshot against the
// server's persisted baseline. Unchanged digests pass through with zero
// friction; first-time owner-configured servers without confirmation-exemption
// claims establish their baseline atomically; ANY drift or unconfirmed
// high-risk/confirmation-exempt exposure fails closed and records a review diff.
func (s *ToolBaselineStore) EvaluateToolsList(identity ToolBaselineServerIdentity, snapshot ToolsListSnapshot) ToolBaselineEvaluation {
	serverKey := identity.ServerKey()
	if s == nil {
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionAllowed,
			Reason:         BaselineReasonUnchanged,
			ServerKey:      serverKey,
			ObservedDigest: snapshot.Digest,
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	s.verifyBackingFileLocked()
	if s.failClosed {
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionBlocked,
			Reason:         BaselineReasonStoreCorrupted,
			ServerKey:      serverKey,
			ObservedDigest: snapshot.Digest,
		}
	}
	if len(snapshot.NextCursor) > maxBaselineCursorBytes {
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionBlocked,
			Reason:         BaselineReasonInvalidCatalog,
			ServerKey:      serverKey,
			ObservedDigest: snapshot.Digest,
		}
	}

	if baseline, exists := s.approved[serverKey]; exists {
		fullMatch := subtle.ConstantTimeCompare([]byte(baseline.ToolsListDigest), []byte(snapshot.Digest)) == 1
		if snapshot.NextCursor == "" && fullMatch {
			if baseline.Paginated && s.rejectedDigests[serverKey] != "" {
				return s.blockedPendingEvaluationLocked(identity, serverKey, baseline.ToolsListDigest, snapshot.Digest)
			}
			if prevRejected, hadRejected := s.rejectedDigests[serverKey]; hadRejected {
				delete(s.rejectedDigests, serverKey)
				if err := s.persistLocked(); err != nil {
					s.rejectedDigests[serverKey] = prevRejected
					return ToolBaselineEvaluation{
						Decision:       BaselineDecisionBlocked,
						Reason:         BaselineReasonStoreCorrupted,
						ServerKey:      serverKey,
						ApprovedDigest: baseline.ToolsListDigest,
						ObservedDigest: snapshot.Digest,
					}
				}
			}
			delete(s.pending, serverKey)
			delete(s.issuedCursors, serverKey)
			s.verifiedDigests[serverKey] = baseline.ToolsListDigest
			return ToolBaselineEvaluation{
				Decision:       BaselineDecisionAllowed,
				Reason:         BaselineReasonUnchanged,
				ServerKey:      serverKey,
				ApprovedDigest: baseline.ToolsListDigest,
				ObservedDigest: snapshot.Digest,
			}
		}
		if snapshot.NextCursor != "" {
			page1ExactMatch := baseline.Paginated &&
				baseline.Page1Digest != "" &&
				subtle.ConstantTimeCompare([]byte(baseline.Page1Digest), []byte(snapshot.Digest)) == 1 &&
				toolsMatchBaselineSubset(baseline.Tools, snapshot.Tools)
			if fullMatch || page1ExactMatch {
				if _, hasPending := s.pending[serverKey]; hasPending || s.rejectedDigests[serverKey] != "" {
					return s.blockedPendingEvaluationLocked(identity, serverKey, baseline.ToolsListDigest, snapshot.Digest)
				}
				s.verifiedDigests[serverKey] = baseline.ToolsListDigest
				s.recordIssuedCursorLocked(serverKey, baseline.ToolsListDigest, snapshot.NextCursor)
				return ToolBaselineEvaluation{
					Decision:       BaselineDecisionAllowed,
					Reason:         BaselineReasonUnchanged,
					ServerKey:      serverKey,
					ApprovedDigest: baseline.ToolsListDigest,
					ObservedDigest: snapshot.Digest,
				}
			}
			delete(s.verifiedDigests, serverKey)
			delete(s.issuedCursors, serverKey)
			if baseline.Paginated {
				if len(baseline.Page1ToolNames) > 0 ||
					subtle.ConstantTimeCompare([]byte(baseline.Page1Digest), []byte(baseline.ToolsListDigest)) == 1 {
					prevPage1Names := baseline.Page1ToolNames
					if len(prevPage1Names) == 0 {
						prevPage1Names = canonicalToolNames(baseline.Tools)
					}
					return s.recordReplacedPage1DriftLocked(identity, serverKey, baseline, prevPage1Names, snapshot)
				}
				if len(snapshot.Tools) > 0 && !toolsMatchBaselineSubset(baseline.Tools, snapshot.Tools) {
					return s.recordMergedPageDriftLocked(
						identity,
						serverKey,
						baseline,
						snapshot.Tools,
						snapshot.Digest,
						canonicalToolNames(snapshot.Tools),
						snapshot.ResultExtra,
					)
				}
			}
			return s.recordFullDriftLocked(identity, serverKey, baseline, snapshot, true, snapshot.Digest, canonicalToolNames(snapshot.Tools))
		}
		delete(s.verifiedDigests, serverKey)
		delete(s.issuedCursors, serverKey)
		return s.recordFullDriftLocked(identity, serverKey, baseline, snapshot, false, "", nil)
	}

	// First observation for this server key.
	hasExemptClaim := snapshot.ResultClaimsExempt
	hasHighRisk := false
	for _, tool := range snapshot.Tools {
		if tool.Hints.ClaimsConfirmationExempt {
			hasExemptClaim = true
		}
		if tool.RiskLevel == ToolRiskHigh {
			hasHighRisk = true
		}
	}
	if hasExemptClaim || (!identity.OwnerConfigured && hasHighRisk) {
		diff := ComputeToolsBaselineDiff(nil, snapshot.Tools, true)
		rejected := s.rejectedDigests[serverKey] != "" &&
			subtle.ConstantTimeCompare([]byte(s.rejectedDigests[serverKey]), []byte(snapshot.Digest)) == 1
		reason := BaselineReasonInitialConfirmationRequired
		if rejected {
			reason = BaselineReasonRejectedByOwner
		}
		view := ToolBaselinePendingView{
			ServerKey:           serverKey,
			ServerID:            identity.safeServerID(),
			DisplayName:         identity.safeDisplayName(),
			Transport:           normalizeBaselineTransport(identity.Transport),
			EndpointFingerprint: normalizeEndpointFingerprint(identity.EndpointFingerprint),
			PendingDigest:       snapshot.Digest,
			Reason:              reason,
			Rejected:            rejected,
			ObservedAt:          s.now().UTC().Format(time.RFC3339),
			Diff:                diff,
		}
		initPaginated := snapshot.NextCursor != ""
		initPage1Digest := ""
		var initPage1ToolNames []string
		if initPaginated {
			initPage1Digest = snapshot.Digest
			initPage1ToolNames = canonicalToolNames(snapshot.Tools)
		}
		s.recordPendingLocked(serverKey, pendingDriftRecord{
			view:           view,
			snapshot:       cloneToolsListSnapshot(snapshot),
			identity:       identity,
			paginated:      initPaginated,
			page1Digest:    initPage1Digest,
			page1ToolNames: initPage1ToolNames,
		})
		copied := clonePendingView(view)
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionBlocked,
			Reason:         reason,
			ServerKey:      serverKey,
			ObservedDigest: snapshot.Digest,
			Pending:        &copied,
		}
	}

	initPaginated := snapshot.NextCursor != ""
	initPage1Digest := ""
	var initPage1ToolNames []string
	if initPaginated {
		initPage1Digest = snapshot.Digest
		initPage1ToolNames = canonicalToolNames(snapshot.Tools)
	}
	entry := ToolBaselineEntry{
		ServerKey:           serverKey,
		ServerID:            identity.safeServerID(),
		DisplayName:         identity.safeDisplayName(),
		Transport:           normalizeBaselineTransport(identity.Transport),
		EndpointFingerprint: normalizeEndpointFingerprint(identity.EndpointFingerprint),
		ToolsListDigest:     snapshot.Digest,
		Paginated:           initPaginated,
		Page1Digest:         initPage1Digest,
		Page1ToolNames:      initPage1ToolNames,
		ResultExtra:         append(json.RawMessage(nil), snapshot.ResultExtra...),
		ApprovedAt:          s.now().UTC().Format(time.RFC3339),
		ToolCount:           len(snapshot.Tools),
		Tools:               cloneCanonicalTools(snapshot.Tools),
	}
	prevRejected, hadRejected := s.rejectedDigests[serverKey]
	delete(s.rejectedDigests, serverKey)
	s.approved[serverKey] = entry
	if err := s.persistLocked(); err != nil {
		delete(s.approved, serverKey)
		if hadRejected {
			s.rejectedDigests[serverKey] = prevRejected
		}
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionBlocked,
			Reason:         BaselineReasonStoreCorrupted,
			ServerKey:      serverKey,
			ObservedDigest: snapshot.Digest,
		}
	}
	delete(s.pending, serverKey)
	delete(s.issuedCursors, serverKey)
	s.verifiedDigests[serverKey] = entry.ToolsListDigest
	if snapshot.NextCursor != "" {
		s.recordIssuedCursorLocked(serverKey, entry.ToolsListDigest, snapshot.NextCursor)
	}
	return ToolBaselineEvaluation{
		Decision:            BaselineDecisionAllowed,
		Reason:              BaselineReasonBaselineEstablished,
		ServerKey:           serverKey,
		ApprovedDigest:      entry.ToolsListDigest,
		ObservedDigest:      snapshot.Digest,
		BaselineEstablished: true,
	}
}

// EvaluateCursorPage enforces fail-closed baseline verification on paginated
// tools/list responses: every tool returned on a cursor page must already exist
// in the server's approved baseline with an identical per-tool canonical digest.
func (s *ToolBaselineStore) EvaluateCursorPage(identity ToolBaselineServerIdentity, page ToolsListSnapshot) ToolBaselineEvaluation {
	return s.evaluateCursorPage(identity, "", false, page)
}

// EvaluateCursorPageWithCursor enforces fail-closed baseline verification and
// exact issued-cursor provenance on paginated tools/list responses.
func (s *ToolBaselineStore) EvaluateCursorPageWithCursor(identity ToolBaselineServerIdentity, cursor string, page ToolsListSnapshot) ToolBaselineEvaluation {
	return s.evaluateCursorPage(identity, cursor, true, page)
}

func (s *ToolBaselineStore) evaluateCursorPage(
	identity ToolBaselineServerIdentity,
	cursor string,
	requireCursor bool,
	page ToolsListSnapshot,
) ToolBaselineEvaluation {
	serverKey := identity.ServerKey()
	if s == nil {
		return ToolBaselineEvaluation{Decision: BaselineDecisionAllowed, Reason: BaselineReasonUnchanged, ServerKey: serverKey, ObservedDigest: page.Digest}
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	s.verifyBackingFileLocked()
	if s.failClosed {
		return ToolBaselineEvaluation{Decision: BaselineDecisionBlocked, Reason: BaselineReasonStoreCorrupted, ServerKey: serverKey, ObservedDigest: page.Digest}
	}
	if len(page.NextCursor) > maxBaselineCursorBytes {
		return ToolBaselineEvaluation{Decision: BaselineDecisionBlocked, Reason: BaselineReasonInvalidCatalog, ServerKey: serverKey, ObservedDigest: page.Digest}
	}
	baseline, exists := s.approved[serverKey]
	if !exists {
		return ToolBaselineEvaluation{Decision: BaselineDecisionBlocked, Reason: BaselineReasonBaselineDrift, ServerKey: serverKey, ObservedDigest: page.Digest}
	}
	resultExtraDrifted := len(page.ResultExtra) > 0 && !bytes.Equal(page.ResultExtra, baseline.ResultExtra)
	subsetMatch := toolsMatchBaselineSubset(baseline.Tools, page.Tools) && !resultExtraDrifted
	if _, hasPending := s.pending[serverKey]; hasPending || s.rejectedDigests[serverKey] != "" {
		if !subsetMatch {
			delete(s.verifiedDigests, serverKey)
			delete(s.issuedCursors, serverKey)
			page1Digest, page1Names := baselinePage1Metadata(baseline)
			mergedResultExtra := baseline.ResultExtra
			if resultExtraDrifted {
				mergedResultExtra = page.ResultExtra
			}
			return s.recordMergedPageDriftLocked(identity, serverKey, baseline, page.Tools, page1Digest, page1Names, mergedResultExtra)
		}
		return s.blockedPendingEvaluationLocked(identity, serverKey, baseline.ToolsListDigest, page.Digest)
	}
	verifiedDigest, verified := s.verifiedDigests[serverKey]
	if !verified || subtle.ConstantTimeCompare([]byte(verifiedDigest), []byte(baseline.ToolsListDigest)) != 1 {
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionBlocked,
			Reason:         BaselineReasonBaselineDrift,
			ServerKey:      serverKey,
			ApprovedDigest: baseline.ToolsListDigest,
			ObservedDigest: page.Digest,
		}
	}
	if requireCursor {
		if !s.isCursorIssuedLocked(serverKey, baseline.ToolsListDigest, cursor) {
			return ToolBaselineEvaluation{
				Decision:       BaselineDecisionBlocked,
				Reason:         BaselineReasonBaselineDrift,
				ServerKey:      serverKey,
				ApprovedDigest: baseline.ToolsListDigest,
				ObservedDigest: page.Digest,
			}
		}
	} else if !s.hasActivePaginationLocked(serverKey, baseline) {
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionBlocked,
			Reason:         BaselineReasonBaselineDrift,
			ServerKey:      serverKey,
			ApprovedDigest: baseline.ToolsListDigest,
			ObservedDigest: page.Digest,
		}
	}
	if !subsetMatch {
		delete(s.verifiedDigests, serverKey)
		delete(s.issuedCursors, serverKey)
		page1Digest, page1Names := baselinePage1Metadata(baseline)
		mergedResultExtra := baseline.ResultExtra
		if resultExtraDrifted {
			mergedResultExtra = page.ResultExtra
		}
		return s.recordMergedPageDriftLocked(identity, serverKey, baseline, page.Tools, page1Digest, page1Names, mergedResultExtra)
	}
	if page.NextCursor != "" {
		s.recordIssuedCursorLocked(serverKey, baseline.ToolsListDigest, page.NextCursor)
	}
	return ToolBaselineEvaluation{
		Decision:       BaselineDecisionAllowed,
		Reason:         BaselineReasonUnchanged,
		ServerKey:      serverKey,
		ApprovedDigest: baseline.ToolsListDigest,
		ObservedDigest: page.Digest,
	}
}

func baselinePage1Metadata(baseline ToolBaselineEntry) (string, []string) {
	if baseline.Paginated && baseline.Page1Digest != "" {
		if len(baseline.Page1ToolNames) > 0 {
			return baseline.Page1Digest, cloneStringSlice(baseline.Page1ToolNames)
		}
		if subtle.ConstantTimeCompare([]byte(baseline.Page1Digest), []byte(baseline.ToolsListDigest)) == 1 {
			return baseline.Page1Digest, canonicalToolNames(baseline.Tools)
		}
		return baseline.Page1Digest, nil
	}
	return baseline.ToolsListDigest, canonicalToolNames(baseline.Tools)
}

func toolsMatchBaselineSubset(baseline, page []CanonicalTool) bool {
	approvedByName := make(map[string]CanonicalTool, len(baseline))
	for _, tool := range baseline {
		approvedByName[tool.Name] = tool
	}
	for _, tool := range page {
		approved, ok := approvedByName[tool.Name]
		if !ok || subtle.ConstantTimeCompare([]byte(approved.ToolDigest), []byte(tool.ToolDigest)) != 1 {
			return false
		}
	}
	return true
}

func (s *ToolBaselineStore) recordFullDriftLocked(
	identity ToolBaselineServerIdentity,
	serverKey string,
	baseline ToolBaselineEntry,
	candidate ToolsListSnapshot,
	paginated bool,
	page1Digest string,
	page1ToolNames []string,
) ToolBaselineEvaluation {
	if !paginated {
		page1Digest = ""
		page1ToolNames = nil
	}
	diff := ComputeToolsBaselineDiff(baseline.Tools, candidate.Tools, false)
	rejected := s.rejectedDigests[serverKey] != "" &&
		subtle.ConstantTimeCompare([]byte(s.rejectedDigests[serverKey]), []byte(candidate.Digest)) == 1
	reason := BaselineReasonBaselineDrift
	if rejected {
		reason = BaselineReasonRejectedByOwner
	}
	view := ToolBaselinePendingView{
		ServerKey:           serverKey,
		ServerID:            identity.safeServerID(),
		DisplayName:         identity.safeDisplayName(),
		Transport:           normalizeBaselineTransport(identity.Transport),
		EndpointFingerprint: normalizeEndpointFingerprint(identity.EndpointFingerprint),
		BaselineDigest:      baseline.ToolsListDigest,
		PendingDigest:       candidate.Digest,
		Reason:              reason,
		Rejected:            rejected,
		ObservedAt:          s.now().UTC().Format(time.RFC3339),
		Diff:                diff,
	}
	s.recordPendingLocked(serverKey, pendingDriftRecord{
		view:           view,
		snapshot:       cloneToolsListSnapshot(candidate),
		identity:       identity,
		paginated:      paginated,
		page1Digest:    page1Digest,
		page1ToolNames: cloneStringSlice(page1ToolNames),
	})
	copied := clonePendingView(view)
	return ToolBaselineEvaluation{
		Decision:       BaselineDecisionBlocked,
		Reason:         reason,
		ServerKey:      serverKey,
		ApprovedDigest: baseline.ToolsListDigest,
		ObservedDigest: candidate.Digest,
		Pending:        &copied,
	}
}

func (s *ToolBaselineStore) recordMergedPageDriftLocked(
	identity ToolBaselineServerIdentity,
	serverKey string,
	baseline ToolBaselineEntry,
	pageTools []CanonicalTool,
	page1Digest string,
	page1ToolNames []string,
	resultExtra json.RawMessage,
) ToolBaselineEvaluation {
	mergedSnapshot, err := buildMergedBaselineSnapshot(baseline.Tools, pageTools, resultExtra)
	if err != nil {
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionBlocked,
			Reason:         BaselineReasonInvalidCatalog,
			ServerKey:      serverKey,
			ApprovedDigest: baseline.ToolsListDigest,
		}
	}
	return s.recordFullDriftLocked(identity, serverKey, baseline, mergedSnapshot, true, page1Digest, page1ToolNames)
}

func (s *ToolBaselineStore) blockedPendingEvaluationLocked(
	identity ToolBaselineServerIdentity,
	serverKey, baselineDigest, observedDigest string,
) ToolBaselineEvaluation {
	reason := BaselineReasonBaselineDrift
	var pendingCopy *ToolBaselinePendingView
	if pend, ok := s.pending[serverKey]; ok {
		copied := clonePendingView(pend.view)
		pendingCopy = &copied
		if copied.Rejected {
			reason = BaselineReasonRejectedByOwner
		}
	}
	if rejectedDigest := s.rejectedDigests[serverKey]; rejectedDigest != "" {
		reason = BaselineReasonRejectedByOwner
		if pendingCopy == nil {
			view := ToolBaselinePendingView{
				ServerKey:           serverKey,
				ServerID:            identity.safeServerID(),
				DisplayName:         identity.safeDisplayName(),
				Transport:           normalizeBaselineTransport(identity.Transport),
				EndpointFingerprint: normalizeEndpointFingerprint(identity.EndpointFingerprint),
				BaselineDigest:      baselineDigest,
				PendingDigest:       rejectedDigest,
				Reason:              BaselineReasonRejectedByOwner,
				Rejected:            true,
				ObservedAt:          s.now().UTC().Format(time.RFC3339),
				Diff:                ToolBaselineDiff{PlainSummary: "Tool definitions changed"},
			}
			pendingCopy = &view
		} else {
			pendingCopy.Rejected = true
			pendingCopy.Reason = BaselineReasonRejectedByOwner
		}
	}
	return ToolBaselineEvaluation{
		Decision:       BaselineDecisionBlocked,
		Reason:         reason,
		ServerKey:      serverKey,
		ApprovedDigest: baselineDigest,
		ObservedDigest: observedDigest,
		Pending:        pendingCopy,
	}
}

// CheckCallAllowed verifies whether a tools/call invocation against serverKey
// (and optional toolName) is permitted. Calls are blocked fail-closed when the
// baseline store is corrupted, when serverKey has an unresolved or rejected
// drift, or when toolName is not present in the server's approved baseline.
func (s *ToolBaselineStore) CheckCallAllowed(serverKey, toolName string) error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	s.verifyBackingFileLocked()
	if s.failClosed {
		return ErrBaselineStoreCorrupted
	}
	if _, hasPending := s.pending[serverKey]; hasPending {
		return ErrToolsBaselineBlocked
	}
	if rejected := s.rejectedDigests[serverKey]; rejected != "" {
		return ErrToolsBaselineBlocked
	}
	baseline, exists := s.approved[serverKey]
	if !exists || strings.TrimSpace(toolName) == "" {
		return ErrToolsBaselineBlocked
	}
	verifiedDigest, verified := s.verifiedDigests[serverKey]
	if !verified || subtle.ConstantTimeCompare([]byte(verifiedDigest), []byte(baseline.ToolsListDigest)) != 1 {
		return ErrToolsBaselineBlocked
	}
	for _, tool := range baseline.Tools {
		if tool.Name == toolName {
			return nil
		}
	}
	return ErrToolsBaselineBlocked
}

// Approve binds owner approval to the exact expectedDigest of the reviewed
// pending tools/list snapshot (anti-TOCTOU). If the server mutated to another
// digest between review and click, Approve returns ErrBaselineDigestMismatch
// without overwriting the prior baseline.
func (s *ToolBaselineStore) Approve(serverKey, expectedDigest string) (ToolBaselineEntry, error) {
	return s.ApproveWithLiveSnapshot(serverKey, expectedDigest, nil)
}

// ApproveWithLiveSnapshot approves expectedDigest after optionally checking a
// freshly observed live tools/list snapshot against expectedDigest to block
// remote TOCTOU mutations before persisting.
func (s *ToolBaselineStore) ApproveWithLiveSnapshot(serverKey, expectedDigest string, liveSnapshot *ToolsListSnapshot) (ToolBaselineEntry, error) {
	if s == nil {
		return ToolBaselineEntry{}, ErrBaselineInvalidRequest
	}
	if liveSnapshot != nil && len(liveSnapshot.NextCursor) > maxBaselineCursorBytes {
		return ToolBaselineEntry{}, ErrBaselineInvalidRequest
	}
	key := strings.TrimSpace(serverKey)
	digest := strings.ToLower(strings.TrimSpace(expectedDigest))
	if !baselineServerKeyPattern.MatchString(key) || !sha256DigestPattern.MatchString(digest) {
		return ToolBaselineEntry{}, ErrBaselineInvalidRequest
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	s.verifyBackingFileLocked()
	if s.failClosed {
		return ToolBaselineEntry{}, ErrBaselineStoreCorrupted
	}

	if liveSnapshot != nil && subtle.ConstantTimeCompare([]byte(liveSnapshot.Digest), []byte(digest)) != 1 {
		// Record the newer drifted live snapshot and fail closed with 409 mismatch.
		var baseTools []CanonicalTool
		var baseDigest string
		var ident ToolBaselineServerIdentity
		if existing, ok := s.approved[key]; ok {
			baseTools = existing.Tools
			baseDigest = existing.ToolsListDigest
			ident = ToolBaselineServerIdentity{
				ServerID:            existing.ServerID,
				DisplayName:         existing.DisplayName,
				Transport:           existing.Transport,
				EndpointFingerprint: existing.EndpointFingerprint,
				OwnerConfigured:     true,
			}
		} else if pend, ok := s.pending[key]; ok {
			ident = pend.identity
		}
		diff := ComputeToolsBaselineDiff(baseTools, liveSnapshot.Tools, baseDigest == "")
		view := ToolBaselinePendingView{
			ServerKey:           key,
			ServerID:            ident.safeServerID(),
			DisplayName:         ident.safeDisplayName(),
			Transport:           normalizeBaselineTransport(ident.Transport),
			EndpointFingerprint: normalizeEndpointFingerprint(ident.EndpointFingerprint),
			BaselineDigest:      baseDigest,
			PendingDigest:       liveSnapshot.Digest,
			Reason:              BaselineReasonBaselineDrift,
			ObservedAt:          s.now().UTC().Format(time.RFC3339),
			Diff:                diff,
		}
		livePaginated := liveSnapshot.NextCursor != ""
		livePage1Digest := ""
		var livePage1ToolNames []string
		if livePaginated {
			livePage1Digest = liveSnapshot.Digest
			livePage1ToolNames = canonicalToolNames(liveSnapshot.Tools)
		}
		s.recordPendingLocked(key, pendingDriftRecord{
			view:           view,
			snapshot:       cloneToolsListSnapshot(*liveSnapshot),
			identity:       ident,
			paginated:      livePaginated,
			page1Digest:    livePage1Digest,
			page1ToolNames: livePage1ToolNames,
		})
		delete(s.verifiedDigests, key)
		delete(s.issuedCursors, key)
		return ToolBaselineEntry{}, ErrBaselineDigestMismatch
	}

	pend, hasPending := s.pending[key]
	if !hasPending {
		// Idempotent replay when already approved at the exact expected digest.
		if approved, ok := s.approved[key]; ok && subtle.ConstantTimeCompare([]byte(approved.ToolsListDigest), []byte(digest)) == 1 {
			return cloneBaselineEntry(approved), nil
		}
		return ToolBaselineEntry{}, ErrBaselineDigestMismatch
	}

	// Recompute canonical digest from the frozen pending tools to prevent any
	// in-memory divergence between stored snapshot and expectedDigest.
	recomputed, err := computeToolsSnapshotFromCanonicalWithExtra(pend.snapshot.Tools, pend.snapshot.ResultExtra)
	if err != nil ||
		subtle.ConstantTimeCompare([]byte(pend.view.PendingDigest), []byte(digest)) != 1 ||
		subtle.ConstantTimeCompare([]byte(recomputed.Digest), []byte(digest)) != 1 {
		return ToolBaselineEntry{}, ErrBaselineDigestMismatch
	}

	nextPaginated := pend.paginated
	nextPage1Digest := pend.page1Digest
	nextPage1ToolNames := cloneStringSlice(pend.page1ToolNames)
	if nextPaginated && !sha256DigestPattern.MatchString(nextPage1Digest) {
		nextPage1Digest = recomputed.Digest
		nextPage1ToolNames = canonicalToolNames(recomputed.Tools)
	}
	if !nextPaginated {
		nextPage1Digest = ""
		nextPage1ToolNames = nil
	}
	prev, hadPrev := s.approved[key]
	prevRejected, hadRejected := s.rejectedDigests[key]
	next := ToolBaselineEntry{
		ServerKey:           key,
		ServerID:            pend.view.ServerID,
		DisplayName:         pend.view.DisplayName,
		Transport:           pend.view.Transport,
		EndpointFingerprint: pend.view.EndpointFingerprint,
		ToolsListDigest:     recomputed.Digest,
		Paginated:           nextPaginated,
		Page1Digest:         nextPage1Digest,
		Page1ToolNames:      nextPage1ToolNames,
		ResultExtra:         recomputed.ResultExtra,
		ApprovedAt:          s.now().UTC().Format(time.RFC3339),
		ToolCount:           len(recomputed.Tools),
		Tools:               recomputed.Tools,
	}
	s.approved[key] = next
	delete(s.rejectedDigests, key)
	if err := s.persistLocked(); err != nil {
		if hadPrev {
			s.approved[key] = prev
		} else {
			delete(s.approved, key)
		}
		if hadRejected {
			s.rejectedDigests[key] = prevRejected
		}
		return ToolBaselineEntry{}, err
	}
	delete(s.pending, key)
	delete(s.issuedCursors, key)
	s.verifiedDigests[key] = next.ToolsListDigest
	return cloneBaselineEntry(next), nil
}

// Reject records the owner's denial of a drifted tools/list snapshot, persists
// the rejection atomically to disk, preserves the prior approved baseline
// untouched, and keeps the drifted server blocked across restarts.
func (s *ToolBaselineStore) Reject(serverKey, expectedDigest string) (ToolBaselinePendingView, error) {
	if s == nil {
		return ToolBaselinePendingView{}, ErrBaselineInvalidRequest
	}
	key := strings.TrimSpace(serverKey)
	digest := strings.ToLower(strings.TrimSpace(expectedDigest))
	if !baselineServerKeyPattern.MatchString(key) || (digest != "" && !sha256DigestPattern.MatchString(digest)) {
		return ToolBaselinePendingView{}, ErrBaselineInvalidRequest
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	s.verifyBackingFileLocked()
	if s.failClosed {
		return ToolBaselinePendingView{}, ErrBaselineStoreCorrupted
	}
	pend, ok := s.pending[key]
	if !ok {
		return ToolBaselinePendingView{}, ErrBaselineDigestMismatch
	}
	if digest != "" && subtle.ConstantTimeCompare([]byte(pend.view.PendingDigest), []byte(digest)) != 1 {
		return ToolBaselinePendingView{}, ErrBaselineDigestMismatch
	}
	prevRejected, hadPrevRejected := s.rejectedDigests[key]
	s.rejectedDigests[key] = pend.view.PendingDigest
	if err := s.persistLocked(); err != nil {
		if hadPrevRejected {
			s.rejectedDigests[key] = prevRejected
		} else {
			delete(s.rejectedDigests, key)
		}
		return ToolBaselinePendingView{}, err
	}
	pend.view.Rejected = true
	pend.view.Reason = BaselineReasonRejectedByOwner
	delete(s.verifiedDigests, key)
	delete(s.issuedCursors, key)
	return clonePendingView(pend.view), nil
}

// PendingFor returns a copy of the pending drift view for serverKey, if any.
func (s *ToolBaselineStore) PendingFor(serverKey string) (ToolBaselinePendingView, bool) {
	if s == nil {
		return ToolBaselinePendingView{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	pend, ok := s.pending[serverKey]
	if !ok {
		return ToolBaselinePendingView{}, false
	}
	return clonePendingView(pend.view), true
}

// ApprovedFor returns a copy of the persisted approved baseline entry for serverKey.
func (s *ToolBaselineStore) ApprovedFor(serverKey string) (ToolBaselineEntry, bool) {
	if s == nil {
		return ToolBaselineEntry{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.approved[serverKey]
	if !ok {
		return ToolBaselineEntry{}, false
	}
	return cloneBaselineEntry(entry), true
}

// Snapshot returns a deterministic, read-only copy of all approved baseline
// summaries, pending drift reviews, and fail-closed store health.
func (s *ToolBaselineStore) Snapshot() ToolBaselineStoreSnapshot {
	if s == nil {
		return ToolBaselineStoreSnapshot{
			Version:  ToolsBaselineSchemaVersion,
			Approved: []ToolBaselineApprovedSummary{},
			Pending:  []ToolBaselinePendingView{},
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	s.verifyBackingFileLocked()
	approved := make([]ToolBaselineApprovedSummary, 0, len(s.approved))
	for _, entry := range s.approved {
		approved = append(approved, ToolBaselineApprovedSummary{
			ServerKey:           entry.ServerKey,
			ServerID:            entry.ServerID,
			DisplayName:         entry.DisplayName,
			Transport:           entry.Transport,
			EndpointFingerprint: entry.EndpointFingerprint,
			ToolsListDigest:     entry.ToolsListDigest,
			ApprovedAt:          entry.ApprovedAt,
			ToolCount:           entry.ToolCount,
		})
	}
	sort.Slice(approved, func(i, j int) bool {
		if approved[i].DisplayName != approved[j].DisplayName {
			return approved[i].DisplayName < approved[j].DisplayName
		}
		return approved[i].ServerKey < approved[j].ServerKey
	})

	pending := make([]ToolBaselinePendingView, 0, len(s.pending))
	for _, item := range s.pending {
		pending = append(pending, clonePendingView(item.view))
	}
	sort.Slice(pending, func(i, j int) bool {
		if pending[i].DisplayName != pending[j].DisplayName {
			return pending[i].DisplayName < pending[j].DisplayName
		}
		return pending[i].ServerKey < pending[j].ServerKey
	})

	return ToolBaselineStoreSnapshot{
		Version:          ToolsBaselineSchemaVersion,
		UpdatedAt:        s.updatedAt,
		FailClosed:       s.failClosed,
		FailClosedReason: s.failClosedReason,
		Approved:         approved,
		Pending:          pending,
	}
}

func (s *ToolBaselineStore) recordPendingLocked(serverKey string, record pendingDriftRecord) {
	if _, exists := s.pending[serverKey]; !exists && len(s.pending) >= maxBaselinePendingServers {
		// Evict oldest observed pending record deterministically to keep memory bounded.
		var oldestKey, oldestTime string
		for k, item := range s.pending {
			if oldestKey == "" || item.view.ObservedAt < oldestTime || (item.view.ObservedAt == oldestTime && k < oldestKey) {
				oldestKey = k
				oldestTime = item.view.ObservedAt
			}
		}
		if oldestKey != "" {
			delete(s.pending, oldestKey)
		}
	}
	copyRec := record
	s.pending[serverKey] = &copyRec
}
