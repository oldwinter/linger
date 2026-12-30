package mcpproxy

import (
	"bytes"
	"crypto/subtle"
	"encoding/json"
	"sort"
	"strings"
)

type issuedCursorSet struct {
	verifiedDigest string
	order          []string
	present        map[string]struct{}
}

func (s *ToolBaselineStore) recordIssuedCursorLocked(serverKey, verifiedDigest, cursor string) {
	if cursor == "" || len(cursor) > maxBaselineCursorBytes {
		return
	}
	if s.issuedCursors == nil {
		s.issuedCursors = make(map[string]*issuedCursorSet)
	}
	cs := s.issuedCursors[serverKey]
	if cs == nil || subtle.ConstantTimeCompare([]byte(cs.verifiedDigest), []byte(verifiedDigest)) != 1 {
		cs = &issuedCursorSet{
			verifiedDigest: verifiedDigest,
			present:        make(map[string]struct{}),
		}
		s.issuedCursors[serverKey] = cs
	}
	if _, exists := cs.present[cursor]; exists {
		return
	}
	if len(cs.order) >= maxIssuedCursorsPerServer {
		evicted := cs.order[0]
		cs.order = cs.order[1:]
		delete(cs.present, evicted)
	}
	cs.order = append(cs.order, cursor)
	cs.present[cursor] = struct{}{}
}

func (s *ToolBaselineStore) isCursorIssuedLocked(serverKey, approvedDigest, cursor string) bool {
	if cursor == "" || len(cursor) > maxBaselineCursorBytes {
		return false
	}
	cs := s.issuedCursors[serverKey]
	if cs == nil || subtle.ConstantTimeCompare([]byte(cs.verifiedDigest), []byte(approvedDigest)) != 1 {
		return false
	}
	_, ok := cs.present[cursor]
	return ok
}

func (s *ToolBaselineStore) hasActivePaginationLocked(serverKey string, baseline ToolBaselineEntry) bool {
	if baseline.Paginated {
		return true
	}
	cs := s.issuedCursors[serverKey]
	return cs != nil &&
		subtle.ConstantTimeCompare([]byte(cs.verifiedDigest), []byte(baseline.ToolsListDigest)) == 1 &&
		len(cs.present) > 0
}

// CheckCursorAllowed verifies that serverKey is actively verified in this
// daemon process and that cursor was issued by an approved tools/list response
// for that exact server and baseline digest.
func (s *ToolBaselineStore) CheckCursorAllowed(serverKey, cursor string) error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	s.verifyBackingFileLocked()
	if s.failClosed {
		return ErrBaselineStoreCorrupted
	}
	if cursor == "" || len(cursor) > maxBaselineCursorBytes {
		return ErrToolsBaselineBlocked
	}
	if _, hasPending := s.pending[serverKey]; hasPending {
		return ErrToolsBaselineBlocked
	}
	if s.rejectedDigests[serverKey] != "" {
		return ErrToolsBaselineBlocked
	}
	baseline, exists := s.approved[serverKey]
	if !exists {
		return ErrToolsBaselineBlocked
	}
	verifiedDigest, verified := s.verifiedDigests[serverKey]
	if !verified || subtle.ConstantTimeCompare([]byte(verifiedDigest), []byte(baseline.ToolsListDigest)) != 1 {
		return ErrToolsBaselineBlocked
	}
	if !s.isCursorIssuedLocked(serverKey, baseline.ToolsListDigest, cursor) {
		return ErrToolsBaselineBlocked
	}
	return nil
}

// CheckServerNotBlocked fails closed when the baseline store is corrupted or
// serverKey currently has an unresolved drift or persisted owner rejection.
func (s *ToolBaselineStore) CheckServerNotBlocked(serverKey string) error {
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
	if s.rejectedDigests[serverKey] != "" {
		return ErrToolsBaselineBlocked
	}
	return nil
}

// AllowMethodNotFoundPassThrough checks whether a standard JSON-RPC -32601
// Method not found reply to tools/list may pass through cleanly. Rejected,
// drifted, or store-corrupted servers always fail closed, and passing through
// -32601 never grants tools/call verification.
func (s *ToolBaselineStore) AllowMethodNotFoundPassThrough(serverKey string) bool {
	if s == nil {
		return true
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	s.verifyBackingFileLocked()
	if s.failClosed {
		return false
	}
	if _, hasPending := s.pending[serverKey]; hasPending {
		return false
	}
	if s.rejectedDigests[serverKey] != "" {
		return false
	}
	delete(s.verifiedDigests, serverKey)
	delete(s.issuedCursors, serverKey)
	return true
}

func canonicalToolNames(tools []CanonicalTool) []string {
	if len(tools) == 0 {
		return nil
	}
	names := make([]string, 0, len(tools))
	for _, t := range tools {
		names = append(names, t.Name)
	}
	sort.Strings(names)
	return names
}

func validatePersistedPage1ToolNames(entry *ToolBaselineEntry) bool {
	if len(entry.Page1ToolNames) == 0 {
		return true
	}
	if len(entry.Page1ToolNames) > len(entry.Tools) {
		return false
	}
	toolByName := make(map[string]CanonicalTool, len(entry.Tools))
	for _, t := range entry.Tools {
		toolByName[t.Name] = t
	}
	seen := make(map[string]struct{}, len(entry.Page1ToolNames))
	page1Tools := make([]CanonicalTool, 0, len(entry.Page1ToolNames))
	normalizedNames := make([]string, 0, len(entry.Page1ToolNames))
	for _, name := range entry.Page1ToolNames {
		if strings.TrimSpace(name) == "" {
			return false
		}
		if _, dup := seen[name]; dup {
			return false
		}
		tool, ok := toolByName[name]
		if !ok {
			return false
		}
		seen[name] = struct{}{}
		page1Tools = append(page1Tools, tool)
		normalizedNames = append(normalizedNames, name)
	}
	sort.Strings(normalizedNames)
	recomputedWithExtra, err := computeToolsSnapshotFromCanonicalWithExtra(page1Tools, entry.ResultExtra)
	if err != nil {
		return false
	}
	matched := subtle.ConstantTimeCompare([]byte(recomputedWithExtra.Digest), []byte(entry.Page1Digest)) == 1
	if !matched && len(bytes.TrimSpace(entry.ResultExtra)) > 0 {
		recomputedPlain, plainErr := computeToolsSnapshotFromCanonical(page1Tools)
		if plainErr == nil && subtle.ConstantTimeCompare([]byte(recomputedPlain.Digest), []byte(entry.Page1Digest)) == 1 {
			matched = true
		}
	}
	if !matched {
		return false
	}
	entry.Page1ToolNames = normalizedNames
	return true
}

func replacePage1Tools(baseline []CanonicalTool, prevPage1Names []string, newPage1 []CanonicalTool) []CanonicalTool {
	drop := make(map[string]struct{}, len(prevPage1Names))
	for _, name := range prevPage1Names {
		drop[name] = struct{}{}
	}
	merged := make(map[string]CanonicalTool, len(baseline)+len(newPage1))
	for _, t := range baseline {
		if _, ownedByPage1 := drop[t.Name]; !ownedByPage1 {
			merged[t.Name] = t
		}
	}
	for _, t := range newPage1 {
		merged[t.Name] = t
	}
	out := make([]CanonicalTool, 0, len(merged))
	for _, t := range merged {
		out = append(out, t)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func buildReplacedPage1Snapshot(
	baseline []CanonicalTool,
	prevPage1Names []string,
	newPage1 ToolsListSnapshot,
) (ToolsListSnapshot, error) {
	replaced := replacePage1Tools(baseline, prevPage1Names, newPage1.Tools)
	if len(replaced) > maxBaselineToolsPerServer {
		return ToolsListSnapshot{}, ErrBaselineInvalidRequest
	}
	return computeToolsSnapshotFromCanonicalWithExtra(replaced, newPage1.ResultExtra)
}

func (s *ToolBaselineStore) recordReplacedPage1DriftLocked(
	identity ToolBaselineServerIdentity,
	serverKey string,
	baseline ToolBaselineEntry,
	prevPage1Names []string,
	page1Snapshot ToolsListSnapshot,
) ToolBaselineEvaluation {
	candidate, err := buildReplacedPage1Snapshot(baseline.Tools, prevPage1Names, page1Snapshot)
	if err != nil {
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionBlocked,
			Reason:         BaselineReasonInvalidCatalog,
			ServerKey:      serverKey,
			ApprovedDigest: baseline.ToolsListDigest,
		}
	}
	return s.recordFullDriftLocked(
		identity,
		serverKey,
		baseline,
		candidate,
		true,
		page1Snapshot.Digest,
		canonicalToolNames(page1Snapshot.Tools),
	)
}

func buildMergedBaselineSnapshot(baseline, page []CanonicalTool, resultExtra json.RawMessage) (ToolsListSnapshot, error) {
	merged := mergePageToolsForDiff(baseline, page)
	if len(merged) > maxBaselineToolsPerServer {
		return ToolsListSnapshot{}, ErrBaselineInvalidRequest
	}
	return computeToolsSnapshotFromCanonicalWithExtra(merged, resultExtra)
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

func cloneStringSlice(src []string) []string {
	if len(src) == 0 {
		return nil
	}
	return append([]string(nil), src...)
}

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
		if len(t.ExtraFields) > 0 {
			c.ExtraFields = append(json.RawMessage(nil), t.ExtraFields...)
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
	var resExtra json.RawMessage
	if len(src.ResultExtra) > 0 {
		resExtra = append(json.RawMessage(nil), src.ResultExtra...)
	}
	return ToolsListSnapshot{
		Digest:             src.Digest,
		Tools:              cloneCanonicalTools(src.Tools),
		NextCursor:         src.NextCursor,
		ResultExtra:        resExtra,
		ResultClaimsExempt: src.ResultClaimsExempt,
	}
}

func cloneBaselineEntry(src ToolBaselineEntry) ToolBaselineEntry {
	out := src
	out.Tools = cloneCanonicalTools(src.Tools)
	out.Page1ToolNames = cloneStringSlice(src.Page1ToolNames)
	if len(src.ResultExtra) > 0 {
		out.ResultExtra = append(json.RawMessage(nil), src.ResultExtra...)
	}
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
