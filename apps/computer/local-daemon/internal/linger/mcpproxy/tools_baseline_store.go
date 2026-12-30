package mcpproxy

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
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

func (s *ToolBaselineStore) loadFromDiskLocked() {
	if s.filePath == "" {
		return
	}
	if info, lstatErr := os.Lstat(s.filePath); lstatErr == nil && info.Mode()&os.ModeSymlink != 0 {
		s.failClosed = true
		s.failClosedReason = "baseline_file_symlink_rejected"
		return
	}
	raw, err := privatefs.ReadFile(s.filePath, maxBaselineFileBytes)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return
		}
		s.failClosed = true
		s.failClosedReason = "baseline_file_unsafe_or_unreadable"
		return
	}
	parsed, reason, ok := parseAndValidateBaselineFile(raw)
	if !ok {
		s.failClosed = true
		s.failClosedReason = reason
		return
	}
	s.failClosed = false
	s.failClosedReason = ""
	s.updatedAt = parsed.UpdatedAt
	s.approved = parsed.Servers
	s.lastFileDigest = sha256.Sum256(raw)
	s.hasLoadedFile = true
}

func (s *ToolBaselineStore) verifyBackingFileLocked() {
	if s.filePath == "" || s.failClosed {
		return
	}
	if info, lstatErr := os.Lstat(s.filePath); lstatErr == nil && info.Mode()&os.ModeSymlink != 0 {
		s.failClosed = true
		s.failClosedReason = "baseline_file_symlink_rejected"
		return
	}
	raw, err := privatefs.ReadFile(s.filePath, maxBaselineFileBytes)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			if s.hasLoadedFile {
				// A previously persisted baseline file vanished unexpectedly.
				s.failClosed = true
				s.failClosedReason = "baseline_file_missing"
			}
			return
		}
		s.failClosed = true
		s.failClosedReason = "baseline_file_unsafe_or_unreadable"
		return
	}
	digest := sha256.Sum256(raw)
	if s.hasLoadedFile && subtle.ConstantTimeCompare(digest[:], s.lastFileDigest[:]) == 1 {
		return
	}
	parsed, reason, ok := parseAndValidateBaselineFile(raw)
	if !ok {
		s.failClosed = true
		s.failClosedReason = reason
		return
	}
	s.updatedAt = parsed.UpdatedAt
	s.approved = parsed.Servers
	s.lastFileDigest = digest
	s.hasLoadedFile = true
}

func parseAndValidateBaselineFile(raw []byte) (storedToolsBaselineFile, string, bool) {
	if len(bytes.TrimSpace(raw)) == 0 {
		return storedToolsBaselineFile{}, "baseline_file_empty", false
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var doc storedToolsBaselineFile
	if err := dec.Decode(&doc); err != nil {
		return storedToolsBaselineFile{}, "baseline_file_corrupted", false
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return storedToolsBaselineFile{}, "baseline_file_corrupted", false
	}
	if doc.Version != ToolsBaselineSchemaVersion {
		return storedToolsBaselineFile{}, "baseline_schema_unsupported", false
	}
	if len(doc.Servers) > maxBaselineServers {
		return storedToolsBaselineFile{}, "baseline_server_limit_exceeded", false
	}
	validated := make(map[string]ToolBaselineEntry, len(doc.Servers))
	for key, entry := range doc.Servers {
		if !baselineServerKeyPattern.MatchString(key) || entry.ServerKey != key {
			return storedToolsBaselineFile{}, "baseline_server_key_invalid", false
		}
		if !sha256DigestPattern.MatchString(entry.ToolsListDigest) {
			return storedToolsBaselineFile{}, "baseline_digest_invalid", false
		}
		if entry.Paginated {
			if !sha256DigestPattern.MatchString(entry.Page1Digest) {
				return storedToolsBaselineFile{}, "baseline_pagination_invalid", false
			}
		} else if entry.Page1Digest != "" {
			return storedToolsBaselineFile{}, "baseline_pagination_invalid", false
		}
		if len(entry.Tools) > maxBaselineToolsPerServer {
			return storedToolsBaselineFile{}, "baseline_tool_limit_exceeded", false
		}
		recomputed, err := computeToolsSnapshotFromCanonical(entry.Tools)
		if err != nil || subtle.ConstantTimeCompare([]byte(recomputed.Digest), []byte(entry.ToolsListDigest)) != 1 {
			return storedToolsBaselineFile{}, "baseline_integrity_mismatch", false
		}
		entry.Tools = recomputed.Tools
		entry.ToolCount = len(recomputed.Tools)
		entry.ServerID = SanitizeServerID(entry.ServerID)
		entry.DisplayName = SanitizeDisplayName(entry.DisplayName, entry.ServerID)
		entry.Transport = normalizeBaselineTransport(entry.Transport)
		validated[key] = entry
	}
	doc.Servers = validated
	return doc, "", true
}

func (s *ToolBaselineStore) persistLocked() error {
	if s.filePath == "" {
		return nil
	}
	if s.failClosed {
		return ErrBaselineStoreCorrupted
	}
	if len(s.approved) > maxBaselineServers {
		return errors.New("MCP tools baseline server limit exceeded")
	}
	if info, lstatErr := os.Lstat(s.filePath); lstatErr == nil && info.Mode()&os.ModeSymlink != 0 {
		s.failClosed = true
		s.failClosedReason = "baseline_file_symlink_rejected"
		return ErrBaselineStoreCorrupted
	}
	nowStr := s.now().UTC().Format(time.RFC3339)
	doc := storedToolsBaselineFile{
		Version:   ToolsBaselineSchemaVersion,
		UpdatedAt: nowStr,
		Servers:   s.approved,
	}
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	if int64(len(encoded)) > maxBaselineFileBytes {
		return errors.New("MCP tools baseline file exceeds size limit")
	}
	if err := privatefs.WriteFile(s.filePath, encoded, false); err != nil {
		return err
	}
	s.updatedAt = nowStr
	s.lastFileDigest = sha256.Sum256(encoded)
	s.hasLoadedFile = true
	return nil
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

	if baseline, exists := s.approved[serverKey]; exists {
		fullMatch := subtle.ConstantTimeCompare([]byte(baseline.ToolsListDigest), []byte(snapshot.Digest)) == 1
		if snapshot.NextCursor == "" && fullMatch {
			delete(s.pending, serverKey)
			delete(s.rejectedDigests, serverKey)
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
					return s.blockedPendingEvaluationLocked(serverKey, baseline.ToolsListDigest, snapshot.Digest)
				}
				s.verifiedDigests[serverKey] = baseline.ToolsListDigest
				return ToolBaselineEvaluation{
					Decision:       BaselineDecisionAllowed,
					Reason:         BaselineReasonUnchanged,
					ServerKey:      serverKey,
					ApprovedDigest: baseline.ToolsListDigest,
					ObservedDigest: snapshot.Digest,
				}
			}
			delete(s.verifiedDigests, serverKey)
			if baseline.Paginated && len(snapshot.Tools) > 0 && !toolsMatchBaselineSubset(baseline.Tools, snapshot.Tools) {
				return s.recordMergedPageDriftLocked(identity, serverKey, baseline, snapshot.Tools, snapshot.Digest)
			}
			return s.recordFullDriftLocked(identity, serverKey, baseline, snapshot, true, snapshot.Digest)
		}
		delete(s.verifiedDigests, serverKey)
		return s.recordFullDriftLocked(identity, serverKey, baseline, snapshot, false, "")
	}

	// First observation for this server key.
	hasExemptClaim := false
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
		if initPaginated {
			initPage1Digest = snapshot.Digest
		}
		s.recordPendingLocked(serverKey, pendingDriftRecord{
			view:        view,
			snapshot:    cloneToolsListSnapshot(snapshot),
			identity:    identity,
			paginated:   initPaginated,
			page1Digest: initPage1Digest,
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
	if initPaginated {
		initPage1Digest = snapshot.Digest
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
		ApprovedAt:          s.now().UTC().Format(time.RFC3339),
		ToolCount:           len(snapshot.Tools),
		Tools:               cloneCanonicalTools(snapshot.Tools),
	}
	s.approved[serverKey] = entry
	if err := s.persistLocked(); err != nil {
		delete(s.approved, serverKey)
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionBlocked,
			Reason:         BaselineReasonStoreCorrupted,
			ServerKey:      serverKey,
			ObservedDigest: snapshot.Digest,
		}
	}
	delete(s.pending, serverKey)
	delete(s.rejectedDigests, serverKey)
	s.verifiedDigests[serverKey] = entry.ToolsListDigest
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
	baseline, exists := s.approved[serverKey]
	if !exists {
		return ToolBaselineEvaluation{Decision: BaselineDecisionBlocked, Reason: BaselineReasonBaselineDrift, ServerKey: serverKey, ObservedDigest: page.Digest}
	}
	if !toolsMatchBaselineSubset(baseline.Tools, page.Tools) {
		delete(s.verifiedDigests, serverKey)
		page1Digest := baseline.Page1Digest
		if !baseline.Paginated || page1Digest == "" {
			page1Digest = baseline.ToolsListDigest
		}
		return s.recordMergedPageDriftLocked(identity, serverKey, baseline, page.Tools, page1Digest)
	}
	if _, hasPending := s.pending[serverKey]; hasPending || s.rejectedDigests[serverKey] != "" {
		return s.blockedPendingEvaluationLocked(serverKey, baseline.ToolsListDigest, page.Digest)
	}
	return ToolBaselineEvaluation{
		Decision:       BaselineDecisionAllowed,
		Reason:         BaselineReasonUnchanged,
		ServerKey:      serverKey,
		ApprovedDigest: baseline.ToolsListDigest,
		ObservedDigest: page.Digest,
	}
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

func buildMergedBaselineSnapshot(baseline, page []CanonicalTool) (ToolsListSnapshot, error) {
	merged := mergePageToolsForDiff(baseline, page)
	if len(merged) > maxBaselineToolsPerServer {
		return ToolsListSnapshot{}, ErrBaselineInvalidRequest
	}
	return computeToolsSnapshotFromCanonical(merged)
}

func (s *ToolBaselineStore) recordFullDriftLocked(
	identity ToolBaselineServerIdentity,
	serverKey string,
	baseline ToolBaselineEntry,
	candidate ToolsListSnapshot,
	paginated bool,
	page1Digest string,
) ToolBaselineEvaluation {
	if !paginated {
		page1Digest = ""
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
		view:        view,
		snapshot:    cloneToolsListSnapshot(candidate),
		identity:    identity,
		paginated:   paginated,
		page1Digest: page1Digest,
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
) ToolBaselineEvaluation {
	mergedSnapshot, err := buildMergedBaselineSnapshot(baseline.Tools, pageTools)
	if err != nil {
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionBlocked,
			Reason:         BaselineReasonInvalidCatalog,
			ServerKey:      serverKey,
			ApprovedDigest: baseline.ToolsListDigest,
		}
	}
	return s.recordFullDriftLocked(identity, serverKey, baseline, mergedSnapshot, true, page1Digest)
}

func (s *ToolBaselineStore) blockedPendingEvaluationLocked(serverKey, baselineDigest, observedDigest string) ToolBaselineEvaluation {
	reason := BaselineReasonBaselineDrift
	var pendingCopy *ToolBaselinePendingView
	if pend, ok := s.pending[serverKey]; ok {
		copied := clonePendingView(pend.view)
		pendingCopy = &copied
		if copied.Rejected {
			reason = BaselineReasonRejectedByOwner
		}
	}
	if s.rejectedDigests[serverKey] != "" {
		reason = BaselineReasonRejectedByOwner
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

func mergePageToolsForDiff(baseline, page []CanonicalTool) []CanonicalTool {
	merged := make(map[string]CanonicalTool, len(baseline)+len(page))
	for _, t := range baseline {
		merged[t.Name] = t
	}
	for _, t := range page {
		merged[t.Name] = t
	}
	out := make([]CanonicalTool, 0, len(merged))
	for _, t := range merged {
		out = append(out, t)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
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
		if livePaginated {
			livePage1Digest = liveSnapshot.Digest
		}
		s.recordPendingLocked(key, pendingDriftRecord{
			view:        view,
			snapshot:    cloneToolsListSnapshot(*liveSnapshot),
			identity:    ident,
			paginated:   livePaginated,
			page1Digest: livePage1Digest,
		})
		delete(s.verifiedDigests, key)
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
	recomputed, err := computeToolsSnapshotFromCanonical(pend.snapshot.Tools)
	if err != nil ||
		subtle.ConstantTimeCompare([]byte(pend.view.PendingDigest), []byte(digest)) != 1 ||
		subtle.ConstantTimeCompare([]byte(recomputed.Digest), []byte(digest)) != 1 {
		return ToolBaselineEntry{}, ErrBaselineDigestMismatch
	}

	nextPaginated := pend.paginated
	nextPage1Digest := pend.page1Digest
	if nextPaginated && !sha256DigestPattern.MatchString(nextPage1Digest) {
		nextPage1Digest = recomputed.Digest
	}
	if !nextPaginated {
		nextPage1Digest = ""
	}
	prev, hadPrev := s.approved[key]
	next := ToolBaselineEntry{
		ServerKey:           key,
		ServerID:            pend.view.ServerID,
		DisplayName:         pend.view.DisplayName,
		Transport:           pend.view.Transport,
		EndpointFingerprint: pend.view.EndpointFingerprint,
		ToolsListDigest:     recomputed.Digest,
		Paginated:           nextPaginated,
		Page1Digest:         nextPage1Digest,
		ApprovedAt:          s.now().UTC().Format(time.RFC3339),
		ToolCount:           len(recomputed.Tools),
		Tools:               recomputed.Tools,
	}
	s.approved[key] = next
	if err := s.persistLocked(); err != nil {
		if hadPrev {
			s.approved[key] = prev
		} else {
			delete(s.approved, key)
		}
		return ToolBaselineEntry{}, err
	}
	delete(s.pending, key)
	delete(s.rejectedDigests, key)
	s.verifiedDigests[key] = next.ToolsListDigest
	return cloneBaselineEntry(next), nil
}

// Reject records the owner's denial of a drifted tools/list snapshot while
// preserving the prior approved baseline untouched and keeping the drifted
// server blocked for tool invocation.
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
	pend.view.Rejected = true
	pend.view.Reason = BaselineReasonRejectedByOwner
	s.rejectedDigests[key] = pend.view.PendingDigest
	delete(s.verifiedDigests, key)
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

// HTTPHandler returns an owner-only HTTP handler mounted under /v1/mcp-baselines
// on the local control socket for listing, approving (with anti-TOCTOU exact
// digest verification), and rejecting MCP tool baseline changes.

func cloneCanonicalTools(src []CanonicalTool) []CanonicalTool {
	if len(src) == 0 {
		return nil
	}
	out := make([]CanonicalTool, len(src))
	for i, t := range src {
		c := t
		c.InputSchema = append(json.RawMessage(nil), t.InputSchema...)
		if len(t.OutputSchema) > 0 {
			c.OutputSchema = append(json.RawMessage(nil), t.OutputSchema...)
		}
		if len(t.Annotations) > 0 {
			c.Annotations = append(json.RawMessage(nil), t.Annotations...)
		}
		if len(t.Meta) > 0 {
			c.Meta = append(json.RawMessage(nil), t.Meta...)
		}
		if len(t.RiskReasons) > 0 {
			c.RiskReasons = append([]string(nil), t.RiskReasons...)
		}
		c.Hints = cloneHints(t.Hints)
		out[i] = c
	}
	return out
}

func cloneHints(h ToolAnnotationsSummary) ToolAnnotationsSummary {
	out := ToolAnnotationsSummary{ClaimsConfirmationExempt: h.ClaimsConfirmationExempt}
	if h.ReadOnlyHint != nil {
		v := *h.ReadOnlyHint
		out.ReadOnlyHint = &v
	}
	if h.DestructiveHint != nil {
		v := *h.DestructiveHint
		out.DestructiveHint = &v
	}
	if h.IdempotentHint != nil {
		v := *h.IdempotentHint
		out.IdempotentHint = &v
	}
	if h.OpenWorldHint != nil {
		v := *h.OpenWorldHint
		out.OpenWorldHint = &v
	}
	return out
}

func cloneToolsListSnapshot(src ToolsListSnapshot) ToolsListSnapshot {
	return ToolsListSnapshot{
		Digest:     src.Digest,
		Tools:      cloneCanonicalTools(src.Tools),
		NextCursor: src.NextCursor,
	}
}

func cloneBaselineEntry(src ToolBaselineEntry) ToolBaselineEntry {
	out := src
	out.Tools = cloneCanonicalTools(src.Tools)
	return out
}

func cloneDiffEntries(src []ToolBaselineDiffEntry) []ToolBaselineDiffEntry {
	if len(src) == 0 {
		return nil
	}
	out := make([]ToolBaselineDiffEntry, len(src))
	for i, item := range src {
		c := item
		if len(item.RiskReasons) > 0 {
			c.RiskReasons = append([]string(nil), item.RiskReasons...)
		}
		if len(item.ChangeKinds) > 0 {
			c.ChangeKinds = append([]string(nil), item.ChangeKinds...)
		}
		out[i] = c
	}
	return out
}

func clonePendingView(src ToolBaselinePendingView) ToolBaselinePendingView {
	out := src
	out.Diff = ToolBaselineDiff{
		Added:             cloneDiffEntries(src.Diff.Added),
		Modified:          cloneDiffEntries(src.Diff.Modified),
		Removed:           cloneDiffEntries(src.Diff.Removed),
		HighRiskCount:     src.Diff.HighRiskCount,
		ExemptClaimCount:  src.Diff.ExemptClaimCount,
		PlainSummary:      src.Diff.PlainSummary,
		InitialUnverified: src.Diff.InitialUnverified,
	}
	return out
}
