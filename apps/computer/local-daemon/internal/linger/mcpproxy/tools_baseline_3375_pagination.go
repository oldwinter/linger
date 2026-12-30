package mcpproxy

import (
	"bytes"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

// isValidBaselineCursor verifies that a pagination cursor is valid UTF-8,
// within the byte cap, and free of ASCII or C1 control characters.
func isValidBaselineCursor(cursor string) bool {
	if len(cursor) > maxBaselineCursorBytes || !utf8.ValidString(cursor) {
		return false
	}
	for _, r := range cursor {
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r <= 0x9f) {
			return false
		}
	}
	return true
}

func buildBaselinePageRecord(snapshot ToolsListSnapshot) BaselinePageRecord {
	names := canonicalToolNames(snapshot.Tools)
	if names == nil {
		names = []string{}
	}
	return BaselinePageRecord{
		PageDigest:  snapshot.Digest,
		ToolNames:   names,
		ResultExtra: append(json.RawMessage(nil), snapshot.ResultExtra...),
	}
}

func cloneBaselinePages(src []BaselinePageRecord) []BaselinePageRecord {
	if len(src) == 0 {
		return nil
	}
	out := make([]BaselinePageRecord, len(src))
	for i, page := range src {
		out[i] = BaselinePageRecord{
			PageDigest:  page.PageDigest,
			ToolNames:   cloneStringSlice(page.ToolNames),
			ResultExtra: append(json.RawMessage(nil), page.ResultExtra...),
		}
	}
	return out
}

func effectiveBaselinePages(baseline ToolBaselineEntry) ([]BaselinePageRecord, bool) {
	if len(baseline.Pages) > 0 {
		return cloneBaselinePages(baseline.Pages), true
	}
	if !baseline.Paginated {
		return []BaselinePageRecord{{
			PageDigest:  baseline.ToolsListDigest,
			ToolNames:   canonicalToolNames(baseline.Tools),
			ResultExtra: append(json.RawMessage(nil), baseline.ResultExtra...),
		}}, true
	}
	if len(baseline.Page1ToolNames) > 0 && sha256DigestPattern.MatchString(baseline.Page1Digest) {
		p1Set := make(map[string]struct{}, len(baseline.Page1ToolNames))
		for _, name := range baseline.Page1ToolNames {
			p1Set[name] = struct{}{}
		}
		var rest []CanonicalTool
		for _, tool := range baseline.Tools {
			if _, ok := p1Set[tool.Name]; !ok {
				rest = append(rest, tool)
			}
		}
		pages := []BaselinePageRecord{{
			PageDigest:  baseline.Page1Digest,
			ToolNames:   cloneStringSlice(baseline.Page1ToolNames),
			ResultExtra: append(json.RawMessage(nil), baseline.ResultExtra...),
		}}
		if len(rest) > 0 {
			restSnap, err := computeToolsSnapshotFromCanonical(rest)
			if err != nil {
				return nil, false
			}
			pages = append(pages, buildBaselinePageRecord(restSnap))
		}
		return pages, true
	}
	if sha256DigestPattern.MatchString(baseline.Page1Digest) &&
		subtle.ConstantTimeCompare([]byte(baseline.Page1Digest), []byte(baseline.ToolsListDigest)) == 1 {
		return []BaselinePageRecord{{
			PageDigest:  baseline.Page1Digest,
			ToolNames:   canonicalToolNames(baseline.Tools),
			ResultExtra: append(json.RawMessage(nil), baseline.ResultExtra...),
		}}, true
	}
	return nil, false
}

func hasCrossPageDuplicate(pages []BaselinePageRecord, targetIdx int, page ToolsListSnapshot) bool {
	if len(pages) == 0 || len(page.Tools) == 0 {
		return false
	}
	// When pagination terminates on targetIdx (NextCursor == ""), trailing
	// pages after targetIdx are truncated and do not coexist with targetIdx.
	limit := len(pages)
	if page.NextCursor == "" && targetIdx >= 0 && targetIdx < limit {
		limit = targetIdx
	}
	otherOwned := make(map[string]struct{})
	for i := range limit {
		if i == targetIdx {
			continue
		}
		for _, name := range pages[i].ToolNames {
			otherOwned[name] = struct{}{}
		}
	}
	for _, tool := range page.Tools {
		if _, dup := otherOwned[tool.Name]; dup {
			return true
		}
	}
	return false
}

func replacePageAndBuildCandidate(
	baseline ToolBaselineEntry,
	pages []BaselinePageRecord,
	pageIdx int,
	page ToolsListSnapshot,
) (ToolsListSnapshot, []BaselinePageRecord, error) {
	if pageIdx < 0 || pageIdx >= maxIssuedCursorsPerServer || pageIdx > len(pages) {
		return ToolsListSnapshot{}, nil, ErrBaselineInvalidRequest
	}
	var newPages []BaselinePageRecord
	if pageIdx < len(pages) {
		if page.NextCursor == "" {
			newPages = cloneBaselinePages(pages[:pageIdx+1])
		} else {
			newPages = cloneBaselinePages(pages)
		}
		newPages[pageIdx] = buildBaselinePageRecord(page)
	} else {
		newPages = append(cloneBaselinePages(pages), buildBaselinePageRecord(page))
	}

	baseByName := make(map[string]CanonicalTool, len(baseline.Tools))
	for _, tool := range baseline.Tools {
		baseByName[tool.Name] = tool
	}
	mergedByName := make(map[string]CanonicalTool, len(baseline.Tools)+len(page.Tools))
	for idx, rec := range newPages {
		if idx == pageIdx {
			for _, tool := range page.Tools {
				if _, dup := mergedByName[tool.Name]; dup {
					return ToolsListSnapshot{}, nil, errors.New("cross-page duplicate tool name")
				}
				mergedByName[tool.Name] = tool
			}
			continue
		}
		for _, name := range rec.ToolNames {
			tool, ok := baseByName[name]
			if !ok {
				return ToolsListSnapshot{}, nil, errors.New("missing baseline tool for surviving page")
			}
			if _, dup := mergedByName[name]; dup {
				return ToolsListSnapshot{}, nil, errors.New("cross-page duplicate tool name")
			}
			mergedByName[name] = tool
		}
	}
	if len(mergedByName) > maxBaselineToolsPerServer {
		return ToolsListSnapshot{}, nil, ErrBaselineInvalidRequest
	}
	mergedTools := make([]CanonicalTool, 0, len(mergedByName))
	for _, tool := range mergedByName {
		mergedTools = append(mergedTools, tool)
	}
	sort.Slice(mergedTools, func(i, j int) bool { return mergedTools[i].Name < mergedTools[j].Name })

	candidate, err := computeToolsSnapshotWithPages(mergedTools, newPages[0].ResultExtra, newPages)
	if err != nil {
		return ToolsListSnapshot{}, nil, err
	}
	return candidate, newPages, nil
}

func validateBaselineEntry(entry *ToolBaselineEntry) (string, bool) {
	if !baselineServerKeyPattern.MatchString(entry.ServerKey) {
		return "baseline_server_key_invalid", false
	}
	if !sha256DigestPattern.MatchString(entry.ToolsListDigest) {
		return "baseline_digest_invalid", false
	}
	if entry.Paginated {
		if !sha256DigestPattern.MatchString(entry.Page1Digest) {
			return "baseline_pagination_invalid", false
		}
	} else if entry.Page1Digest != "" || len(entry.Page1ToolNames) > 0 || len(entry.Pages) > 0 {
		return "baseline_pagination_invalid", false
	}
	if len(entry.Tools) > maxBaselineToolsPerServer {
		return "baseline_tool_limit_exceeded", false
	}
	recomputed, err := computeToolsSnapshotWithPages(entry.Tools, entry.ResultExtra, entry.Pages)
	if err != nil || subtle.ConstantTimeCompare([]byte(recomputed.Digest), []byte(entry.ToolsListDigest)) != 1 {
		return "baseline_integrity_mismatch", false
	}
	entry.Tools = recomputed.Tools
	entry.ResultExtra = recomputed.ResultExtra
	entry.ToolCount = len(recomputed.Tools)
	if entry.Paginated {
		if len(entry.Pages) > 0 {
			if !validatePersistedPages(entry) {
				return "baseline_pagination_invalid", false
			}
		} else if !validatePersistedPage1ToolNames(entry) {
			return "baseline_pagination_invalid", false
		}
	}
	entry.ServerID = SanitizeServerID(entry.ServerID)
	entry.DisplayName = SanitizeDisplayName(entry.DisplayName, entry.ServerID)
	entry.Transport = normalizeBaselineTransport(entry.Transport)
	return "", true
}

func validatePersistedPages(entry *ToolBaselineEntry) bool {
	if len(entry.Pages) == 0 || len(entry.Pages) > maxIssuedCursorsPerServer {
		return false
	}
	toolByName := make(map[string]CanonicalTool, len(entry.Tools))
	for _, tool := range entry.Tools {
		toolByName[tool.Name] = tool
	}
	seenAcrossPages := make(map[string]struct{}, len(entry.Tools))
	for i := range entry.Pages {
		page := &entry.Pages[i]
		if !sha256DigestPattern.MatchString(page.PageDigest) || len(page.ToolNames) > len(entry.Tools) {
			return false
		}
		pageTools := make([]CanonicalTool, 0, len(page.ToolNames))
		normalizedNames := make([]string, 0, len(page.ToolNames))
		for _, name := range page.ToolNames {
			if strings.TrimSpace(name) == "" {
				return false
			}
			if _, dup := seenAcrossPages[name]; dup {
				return false
			}
			tool, ok := toolByName[name]
			if !ok {
				return false
			}
			seenAcrossPages[name] = struct{}{}
			pageTools = append(pageTools, tool)
			normalizedNames = append(normalizedNames, name)
		}
		sort.Strings(normalizedNames)
		pageSnap, err := computeToolsSnapshotFromCanonicalWithExtra(pageTools, page.ResultExtra)
		if err != nil || subtle.ConstantTimeCompare([]byte(pageSnap.Digest), []byte(page.PageDigest)) != 1 {
			return false
		}
		page.ToolNames = normalizedNames
		page.ResultExtra = pageSnap.ResultExtra
	}
	if len(seenAcrossPages) != len(entry.Tools) {
		return false
	}
	if subtle.ConstantTimeCompare([]byte(entry.Pages[0].PageDigest), []byte(entry.Page1Digest)) != 1 {
		return false
	}
	if !bytes.Equal(entry.Pages[0].ResultExtra, entry.ResultExtra) {
		return false
	}
	if len(entry.Page1ToolNames) > 0 {
		sortedP1 := cloneStringSlice(entry.Page1ToolNames)
		sort.Strings(sortedP1)
		if !slices.Equal(sortedP1, entry.Pages[0].ToolNames) {
			return false
		}
		entry.Page1ToolNames = sortedP1
	} else {
		entry.Page1ToolNames = cloneStringSlice(entry.Pages[0].ToolNames)
	}
	return true
}

func validateBaselineFileTopLevelKeys(raw []byte) bool {
	fields, ok := decodeSerdeStruct(raw)
	if !ok {
		return false
	}
	if hasWrongCaseJSONKey(fields, "version", "updated_at", "servers", "rejected_digests") ||
		hasCaseCollidingJSONKeys(fields) ||
		!hasOnlyJSONKeys(fields, "version", "updated_at", "servers", "rejected_digests") {
		return false
	}
	return true
}

func resolveCursorlessPageIndex(pages []BaselinePageRecord, page ToolsListSnapshot) (pageIdx int, exactMatch bool, crossPageDup bool) {
	for i := 1; i < len(pages); i++ {
		if subtle.ConstantTimeCompare([]byte(pages[i].PageDigest), []byte(page.Digest)) == 1 &&
			bytes.Equal(pages[i].ResultExtra, page.ResultExtra) {
			return i, true, false
		}
	}
	ownerByTool := make(map[string]int)
	for i, rec := range pages {
		for _, name := range rec.ToolNames {
			ownerByTool[name] = i
		}
	}
	matchedPage := -1
	for _, tool := range page.Tools {
		owner, owned := ownerByTool[tool.Name]
		if !owned {
			continue
		}
		if owner == 0 {
			return -1, false, true
		}
		if matchedPage != -1 && matchedPage != owner {
			return -1, false, true
		}
		matchedPage = owner
	}
	if matchedPage != -1 {
		return matchedPage, false, false
	}
	if len(page.Tools) == 0 && len(pages) > 1 {
		return len(pages) - 1, false, false
	}
	return len(pages), false, false
}

func (s *ToolBaselineStore) recordPageDriftLocked(
	identity ToolBaselineServerIdentity,
	serverKey string,
	baseline ToolBaselineEntry,
	pages []BaselinePageRecord,
	pageIdx int,
	page ToolsListSnapshot,
) ToolBaselineEvaluation {
	candidate, newPages, err := replacePageAndBuildCandidate(baseline, pages, pageIdx, page)
	if err != nil {
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionBlocked,
			Reason:         BaselineReasonInvalidCatalog,
			ServerKey:      serverKey,
			ApprovedDigest: baseline.ToolsListDigest,
			ObservedDigest: page.Digest,
		}
	}
	return s.recordFullDriftLocked(
		identity,
		serverKey,
		baseline,
		candidate,
		true,
		newPages[0].PageDigest,
		newPages[0].ToolNames,
		newPages,
	)
}

func (s *ToolBaselineStore) seedRejectedPendingLocked() {
	if len(s.rejectedDigests) == 0 {
		return
	}
	observedAt := s.updatedAt
	if observedAt == "" {
		observedAt = s.now().UTC().Format(time.RFC3339)
	}
	for key, rejDigest := range s.rejectedDigests {
		if existing, hasPending := s.pending[key]; hasPending {
			existing.view.Rejected = true
			existing.view.Reason = BaselineReasonRejectedByOwner
			continue
		}
		if approved, hasApproved := s.approved[key]; hasApproved {
			view := ToolBaselinePendingView{
				ServerKey:           key,
				ServerID:            approved.ServerID,
				DisplayName:         approved.DisplayName,
				Transport:           approved.Transport,
				EndpointFingerprint: approved.EndpointFingerprint,
				BaselineDigest:      approved.ToolsListDigest,
				PendingDigest:       approved.ToolsListDigest,
				Reason:              BaselineReasonRejectedByOwner,
				Rejected:            true,
				ObservedAt:          observedAt,
				Diff: ToolBaselineDiff{
					PlainSummary: "Server rejected by owner; approve to restore baseline",
				},
			}
			s.recordPendingLocked(key, pendingDriftRecord{
				view:              view,
				reapproveBaseline: true,
			})
			continue
		}
		view := ToolBaselinePendingView{
			ServerKey:     key,
			ServerID:      key,
			DisplayName:   key,
			Transport:     "relay",
			PendingDigest: rejDigest,
			Reason:        BaselineReasonRejectedByOwner,
			Rejected:      true,
			ObservedAt:    observedAt,
			Diff: ToolBaselineDiff{
				InitialUnverified: true,
				PlainSummary:      "Server rejected by owner before initial approval",
			},
		}
		s.recordPendingLocked(key, pendingDriftRecord{
			view:         view,
			rejectedOnly: true,
		})
	}
}

func (s *ToolBaselineStore) ensureRejectedPendingLocked(
	identity ToolBaselineServerIdentity,
	serverKey, baselineDigest, rejectedDigest string,
) ToolBaselinePendingView {
	if existing, ok := s.pending[serverKey]; ok {
		existing.view.Rejected = true
		existing.view.Reason = BaselineReasonRejectedByOwner
		return clonePendingView(existing.view)
	}
	pendingDigest := rejectedDigest
	reapprove := false
	rejectedOnly := true
	summary := "Server rejected by owner before initial approval"
	if baselineDigest != "" {
		pendingDigest = baselineDigest
		reapprove = true
		rejectedOnly = false
		summary = "Server rejected by owner; approve to restore baseline"
	}
	view := ToolBaselinePendingView{
		ServerKey:           serverKey,
		ServerID:            identity.safeServerID(),
		DisplayName:         identity.safeDisplayName(),
		Transport:           normalizeBaselineTransport(identity.Transport),
		EndpointFingerprint: normalizeEndpointFingerprint(identity.EndpointFingerprint),
		BaselineDigest:      baselineDigest,
		PendingDigest:       pendingDigest,
		Reason:              BaselineReasonRejectedByOwner,
		Rejected:            true,
		ObservedAt:          s.now().UTC().Format(time.RFC3339),
		Diff: ToolBaselineDiff{
			InitialUnverified: baselineDigest == "",
			PlainSummary:      summary,
		},
	}
	s.recordPendingLocked(serverKey, pendingDriftRecord{
		view:              view,
		identity:          identity,
		reapproveBaseline: reapprove,
		rejectedOnly:      rejectedOnly,
	})
	return clonePendingView(view)
}

func (s *ToolBaselineStore) reapproveBaselineLocked(key string, approved ToolBaselineEntry) (ToolBaselineEntry, error) {
	candidate := cloneBaselineEntry(approved)
	if _, ok := validateBaselineEntry(&candidate); !ok {
		return ToolBaselineEntry{}, ErrBaselineStoreCorrupted
	}
	prevRejected, hadRejected := s.rejectedDigests[key]
	delete(s.rejectedDigests, key)
	if err := s.persistLocked(); err != nil {
		if hadRejected {
			s.rejectedDigests[key] = prevRejected
		}
		return ToolBaselineEntry{}, err
	}
	delete(s.pending, key)
	delete(s.issuedCursors, key)
	s.verifiedDigests[key] = approved.ToolsListDigest
	return cloneBaselineEntry(approved), nil
}

func (s *ToolBaselineStore) recordInitialBlockedLocked(
	identity ToolBaselineServerIdentity,
	serverKey string,
	snapshot ToolsListSnapshot,
	reason string,
	rejected bool,
) ToolBaselineEvaluation {
	diff := ComputeToolsBaselineDiff(nil, snapshot.Tools, true)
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
	var initPages []BaselinePageRecord
	if initPaginated {
		initPage1Digest = snapshot.Digest
		initPage1ToolNames = canonicalToolNames(snapshot.Tools)
		initPages = []BaselinePageRecord{buildBaselinePageRecord(snapshot)}
	}
	s.recordPendingLocked(serverKey, pendingDriftRecord{
		view:           view,
		snapshot:       cloneToolsListSnapshot(snapshot),
		identity:       identity,
		paginated:      initPaginated,
		page1Digest:    initPage1Digest,
		page1ToolNames: initPage1ToolNames,
		pages:          initPages,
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

func (s *ToolBaselineStore) evaluateCursorPageLocked(
	identity ToolBaselineServerIdentity,
	serverKey, cursor string,
	requireCursor bool,
	page ToolsListSnapshot,
) ToolBaselineEvaluation {
	s.verifyBackingFileLocked()
	if s.failClosed {
		return ToolBaselineEvaluation{Decision: BaselineDecisionBlocked, Reason: BaselineReasonStoreCorrupted, ServerKey: serverKey, ObservedDigest: page.Digest}
	}
	if !isValidBaselineCursor(page.NextCursor) {
		return ToolBaselineEvaluation{Decision: BaselineDecisionBlocked, Reason: BaselineReasonInvalidCatalog, ServerKey: serverKey, ObservedDigest: page.Digest}
	}
	baseline, exists := s.approved[serverKey]
	if !exists {
		return ToolBaselineEvaluation{Decision: BaselineDecisionBlocked, Reason: BaselineReasonBaselineDrift, ServerKey: serverKey, ObservedDigest: page.Digest}
	}
	var cursorMeta *issuedCursorMeta
	if requireCursor {
		verifiedDigest, verified := s.verifiedDigests[serverKey]
		var issued bool
		if verified && subtle.ConstantTimeCompare([]byte(verifiedDigest), []byte(baseline.ToolsListDigest)) == 1 {
			cursorMeta, issued = s.lookupIssuedCursorLocked(serverKey, baseline.ToolsListDigest, cursor)
		}
		if !issued {
			reason := BaselineReasonBaselineDrift
			if s.rejectedDigests[serverKey] != "" {
				reason = BaselineReasonRejectedByOwner
			}
			return ToolBaselineEvaluation{
				Decision:       BaselineDecisionBlocked,
				Reason:         reason,
				ServerKey:      serverKey,
				ApprovedDigest: baseline.ToolsListDigest,
				ObservedDigest: page.Digest,
			}
		}
		if cursorCausesCycle(cursorMeta, cursor, page.NextCursor) ||
			(page.NextCursor != "" && cursorMeta.targetPageIdx+1 >= maxIssuedCursorsPerServer) {
			delete(s.verifiedDigests, serverKey)
			delete(s.issuedCursors, serverKey)
			return ToolBaselineEvaluation{
				Decision:       BaselineDecisionBlocked,
				Reason:         BaselineReasonInvalidCatalog,
				ServerKey:      serverKey,
				ApprovedDigest: baseline.ToolsListDigest,
				ObservedDigest: page.Digest,
			}
		}
		cursorMeta.consumed = true
	}

	pages, hasPages := effectiveBaselinePages(baseline)
	pageIdx := -1
	exactPageMatch := false
	resultExtraDrifted := len(page.ResultExtra) > 0 && !bytes.Equal(page.ResultExtra, baseline.ResultExtra)
	if hasPages {
		if requireCursor {
			pageIdx = cursorMeta.targetPageIdx
			if hasCrossPageDuplicate(pages, pageIdx, page) {
				delete(s.verifiedDigests, serverKey)
				delete(s.issuedCursors, serverKey)
				return ToolBaselineEvaluation{
					Decision:       BaselineDecisionBlocked,
					Reason:         BaselineReasonInvalidCatalog,
					ServerKey:      serverKey,
					ApprovedDigest: baseline.ToolsListDigest,
					ObservedDigest: page.Digest,
				}
			}
			tailTruncated := page.NextCursor == "" && pageIdx+1 < len(pages)
			if pageIdx < len(pages) && !tailTruncated &&
				subtle.ConstantTimeCompare([]byte(pages[pageIdx].PageDigest), []byte(page.Digest)) == 1 &&
				bytes.Equal(pages[pageIdx].ResultExtra, page.ResultExtra) {
				exactPageMatch = true
			}
		} else {
			var crossPageDup bool
			pageIdx, exactPageMatch, crossPageDup = resolveCursorlessPageIndex(pages, page)
			if crossPageDup {
				delete(s.verifiedDigests, serverKey)
				delete(s.issuedCursors, serverKey)
				return ToolBaselineEvaluation{
					Decision:       BaselineDecisionBlocked,
					Reason:         BaselineReasonInvalidCatalog,
					ServerKey:      serverKey,
					ApprovedDigest: baseline.ToolsListDigest,
					ObservedDigest: page.Digest,
				}
			}
		}
	} else {
		exactPageMatch = toolsMatchBaselineSubset(baseline.Tools, page.Tools) && !resultExtraDrifted
	}

	if _, hasPending := s.pending[serverKey]; hasPending || s.rejectedDigests[serverKey] != "" {
		if !exactPageMatch {
			delete(s.verifiedDigests, serverKey)
			delete(s.issuedCursors, serverKey)
			if hasPages {
				return s.recordPageDriftLocked(identity, serverKey, baseline, pages, pageIdx, page)
			}
			page1Digest, page1Names := baselinePage1Metadata(baseline)
			mergedResultExtra := baseline.ResultExtra
			if resultExtraDrifted {
				mergedResultExtra = page.ResultExtra
			}
			return s.recordMergedPageDriftLocked(identity, serverKey, baseline, page.Tools, page1Digest, page1Names, mergedResultExtra)
		}
		return s.blockedPendingEvaluationLocked(identity, serverKey, baseline.ToolsListDigest, page.Digest)
	}
	if !requireCursor {
		verifiedDigest, verified := s.verifiedDigests[serverKey]
		if !verified || subtle.ConstantTimeCompare([]byte(verifiedDigest), []byte(baseline.ToolsListDigest)) != 1 ||
			!s.hasActivePaginationLocked(serverKey, baseline) {
			return ToolBaselineEvaluation{
				Decision:       BaselineDecisionBlocked,
				Reason:         BaselineReasonBaselineDrift,
				ServerKey:      serverKey,
				ApprovedDigest: baseline.ToolsListDigest,
				ObservedDigest: page.Digest,
			}
		}
	}
	if !exactPageMatch {
		delete(s.verifiedDigests, serverKey)
		delete(s.issuedCursors, serverKey)
		if hasPages {
			return s.recordPageDriftLocked(identity, serverKey, baseline, pages, pageIdx, page)
		}
		page1Digest, page1Names := baselinePage1Metadata(baseline)
		mergedResultExtra := baseline.ResultExtra
		if resultExtraDrifted {
			mergedResultExtra = page.ResultExtra
		}
		return s.recordMergedPageDriftLocked(identity, serverKey, baseline, page.Tools, page1Digest, page1Names, mergedResultExtra)
	}
	if page.NextCursor != "" {
		if requireCursor {
			s.recordIssuedCursorWithMetaLocked(serverKey, baseline.ToolsListDigest, page.NextCursor, cursorMeta.targetPageIdx+1, cursorMeta.chain)
		} else {
			nextIdx := pageIdx + 1
			if nextIdx < 1 {
				nextIdx = 1
			}
			s.recordIssuedCursorWithMetaLocked(serverKey, baseline.ToolsListDigest, page.NextCursor, nextIdx, nil)
		}
	}
	return ToolBaselineEvaluation{
		Decision:       BaselineDecisionAllowed,
		Reason:         BaselineReasonUnchanged,
		ServerKey:      serverKey,
		ApprovedDigest: baseline.ToolsListDigest,
		ObservedDigest: page.Digest,
	}
}
