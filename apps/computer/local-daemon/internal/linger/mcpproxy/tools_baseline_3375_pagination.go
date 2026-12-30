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

func cloneBaselinePage(page BaselinePageRecord) BaselinePageRecord {
	return BaselinePageRecord{
		PageDigest:  page.PageDigest,
		ToolNames:   cloneStringSlice(page.ToolNames),
		ResultExtra: append(json.RawMessage(nil), page.ResultExtra...),
	}
}

func cloneBaselinePages(src []BaselinePageRecord) []BaselinePageRecord {
	if len(src) == 0 {
		return nil
	}
	out := make([]BaselinePageRecord, len(src))
	for i, page := range src {
		out[i] = cloneBaselinePage(page)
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
	return nil, false
}

func (s *ToolBaselineStore) clearVerificationStateLocked(serverKey string) {
	delete(s.verifiedDigests, serverKey)
	delete(s.issuedCursors, serverKey)
	delete(s.cursorTraversal, serverKey)
}

type cursorTraversalState struct {
	verifiedDigest string
	seenTools      map[string]struct{}
	pages          []BaselinePageRecord
}

func cloneStringSet(src map[string]struct{}) map[string]struct{} {
	out := make(map[string]struct{}, len(src))
	for k := range src {
		out[k] = struct{}{}
	}
	return out
}

func (s *ToolBaselineStore) recordPage1TraversalLocked(serverKey, verifiedDigest, cursor string, snapshot ToolsListSnapshot) {
	seen := make(map[string]struct{}, len(snapshot.Tools))
	for _, tool := range snapshot.Tools {
		seen[tool.Name] = struct{}{}
	}
	pages := []BaselinePageRecord{buildBaselinePageRecord(snapshot)}
	s.setCursorTraversalLocked(serverKey, "", verifiedDigest, seen, pages)
	if cursor != "" && isValidBaselineCursor(cursor) {
		s.setCursorTraversalLocked(serverKey, cursor, verifiedDigest, seen, pages)
	}
}

func (s *ToolBaselineStore) setCursorTraversalLocked(
	serverKey, cursor, verifiedDigest string,
	seen map[string]struct{},
	pages []BaselinePageRecord,
) {
	if s.cursorTraversal == nil {
		s.cursorTraversal = make(map[string]map[string]*cursorTraversalState)
	}
	perServer := s.cursorTraversal[serverKey]
	if perServer == nil {
		perServer = make(map[string]*cursorTraversalState)
		s.cursorTraversal[serverKey] = perServer
	}
	cs := s.issuedCursors[serverKey]
	for existingCursor, st := range perServer {
		if existingCursor == "" {
			if st == nil || subtle.ConstantTimeCompare([]byte(st.verifiedDigest), []byte(verifiedDigest)) != 1 {
				delete(perServer, existingCursor)
			}
			continue
		}
		if cs == nil || subtle.ConstantTimeCompare([]byte(cs.verifiedDigest), []byte(verifiedDigest)) != 1 {
			delete(perServer, existingCursor)
			continue
		}
		if _, present := cs.present[existingCursor]; !present {
			delete(perServer, existingCursor)
		}
	}
	perServer[cursor] = &cursorTraversalState{
		verifiedDigest: verifiedDigest,
		seenTools:      cloneStringSet(seen),
		pages:          cloneBaselinePages(pages),
	}
}

func (s *ToolBaselineStore) lookupCursorTraversalLocked(serverKey, approvedDigest, cursor string) *cursorTraversalState {
	perServer := s.cursorTraversal[serverKey]
	if perServer == nil {
		return nil
	}
	st := perServer[cursor]
	if st == nil || subtle.ConstantTimeCompare([]byte(st.verifiedDigest), []byte(approvedDigest)) != 1 {
		return nil
	}
	return st
}

func hasEarlierPageDuplicate(pages []BaselinePageRecord, targetIdx int, page ToolsListSnapshot) bool {
	if len(pages) == 0 || len(page.Tools) == 0 || targetIdx <= 0 {
		return false
	}
	limit := min(targetIdx, len(pages))
	earlierOwned := make(map[string]struct{})
	for i := range limit {
		for _, name := range pages[i].ToolNames {
			earlierOwned[name] = struct{}{}
		}
	}
	for _, tool := range page.Tools {
		if _, dup := earlierOwned[tool.Name]; dup {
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
	baseByName := make(map[string]CanonicalTool, len(baseline.Tools))
	for _, tool := range baseline.Tools {
		baseByName[tool.Name] = tool
	}
	pageToolSet := make(map[string]struct{}, len(page.Tools))
	for _, tool := range page.Tools {
		pageToolSet[tool.Name] = struct{}{}
	}

	newPages := make([]BaselinePageRecord, 0, max(len(pages), pageIdx+1))
	for i := range pageIdx {
		newPages = append(newPages, cloneBaselinePage(pages[i]))
	}
	newPages = append(newPages, buildBaselinePageRecord(page))

	// When pagination continues beyond pageIdx, strip any tools that legitimately
	// moved earlier into pageIdx from later historical baseline pages so benign
	// page regrouping produces an approvable drift proposal instead of an
	// un-approvable invalid_catalog error.
	if page.NextCursor != "" && pageIdx+1 < len(pages) {
		for j := pageIdx + 1; j < len(pages); j++ {
			rec := pages[j]
			if len(rec.ToolNames) == 0 {
				newPages = append(newPages, cloneBaselinePage(rec))
				continue
			}
			survivingNames := make([]string, 0, len(rec.ToolNames))
			for _, name := range rec.ToolNames {
				if _, moved := pageToolSet[name]; !moved {
					survivingNames = append(survivingNames, name)
				}
			}
			if len(survivingNames) == 0 {
				// All tools from this historical page moved into pageIdx.
				continue
			}
			if len(survivingNames) == len(rec.ToolNames) {
				newPages = append(newPages, cloneBaselinePage(rec))
				continue
			}
			survivingTools := make([]CanonicalTool, 0, len(survivingNames))
			for _, name := range survivingNames {
				tool, ok := baseByName[name]
				if !ok {
					return ToolsListSnapshot{}, nil, errors.New("missing baseline tool for surviving page")
				}
				survivingTools = append(survivingTools, tool)
			}
			survivingSnap, err := computeToolsSnapshotFromCanonicalWithExtra(survivingTools, rec.ResultExtra)
			if err != nil {
				return ToolsListSnapshot{}, nil, err
			}
			newPages = append(newPages, buildBaselinePageRecord(survivingSnap))
		}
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
	if hasWrongCaseJSONKey(fields, "version", "updated_at", "servers", "rejected_digests", "rejected_entries") ||
		hasCaseCollidingJSONKeys(fields) ||
		!hasOnlyJSONKeys(fields, "version", "updated_at", "servers", "rejected_digests", "rejected_entries") {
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
		if matchedPage == -1 || owner < matchedPage {
			matchedPage = owner
		}
	}
	if matchedPage != -1 {
		return matchedPage, false, false
	}
	if len(page.Tools) == 0 && len(pages) > 1 {
		return len(pages) - 1, false, false
	}
	return len(pages), false, false
}

func (s *ToolBaselineStore) recordLegacyPage1DriftLocked(
	identity ToolBaselineServerIdentity,
	serverKey string,
	baseline ToolBaselineEntry,
	snapshot ToolsListSnapshot,
) ToolBaselineEvaluation {
	oldP1Set := make(map[string]struct{}, len(baseline.Page1ToolNames))
	for _, name := range baseline.Page1ToolNames {
		oldP1Set[name] = struct{}{}
	}
	newP1Set := make(map[string]struct{}, len(snapshot.Tools))
	for _, tool := range snapshot.Tools {
		newP1Set[tool.Name] = struct{}{}
	}
	merged := make([]CanonicalTool, 0, len(baseline.Tools)+len(snapshot.Tools))
	merged = append(merged, snapshot.Tools...)
	for _, tool := range baseline.Tools {
		if _, wasP1 := oldP1Set[tool.Name]; wasP1 {
			continue
		}
		if _, inNewP1 := newP1Set[tool.Name]; inNewP1 {
			continue
		}
		merged = append(merged, tool)
	}
	if len(merged) > maxBaselineToolsPerServer {
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionBlocked,
			Reason:         BaselineReasonInvalidCatalog,
			ServerKey:      serverKey,
			ApprovedDigest: baseline.ToolsListDigest,
			ObservedDigest: snapshot.Digest,
		}
	}
	candidate, err := computeToolsSnapshotFromCanonicalWithExtra(merged, snapshot.ResultExtra)
	if err != nil {
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionBlocked,
			Reason:         BaselineReasonInvalidCatalog,
			ServerKey:      serverKey,
			ApprovedDigest: baseline.ToolsListDigest,
			ObservedDigest: snapshot.Digest,
		}
	}
	return s.recordFullDriftLocked(
		identity,
		serverKey,
		baseline,
		candidate,
		true,
		snapshot.Digest,
		canonicalToolNames(snapshot.Tools),
		nil,
	)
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
			s.clearVerificationStateLocked(serverKey)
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

	if baseline.Paginated && len(baseline.Pages) == 0 {
		return s.evaluateLegacyCursorPageLocked(identity, serverKey, baseline, cursor, cursorMeta, requireCursor, page)
	}

	pages, hasPages := effectiveBaselinePages(baseline)
	pageIdx := -1
	exactPageMatch := false
	resultExtraDrifted := len(page.ResultExtra) > 0 && !bytes.Equal(page.ResultExtra, baseline.ResultExtra)
	if hasPages {
		if requireCursor {
			pageIdx = cursorMeta.targetPageIdx
			if hasEarlierPageDuplicate(pages, pageIdx, page) {
				s.clearVerificationStateLocked(serverKey)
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
				s.clearVerificationStateLocked(serverKey)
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
			s.clearVerificationStateLocked(serverKey)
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
		s.clearVerificationStateLocked(serverKey)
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

func (s *ToolBaselineStore) evaluateLegacyCursorPageLocked(
	identity ToolBaselineServerIdentity,
	serverKey string,
	baseline ToolBaselineEntry,
	cursor string,
	cursorMeta *issuedCursorMeta,
	requireCursor bool,
	page ToolsListSnapshot,
) ToolBaselineEvaluation {
	traversalKey := ""
	if requireCursor {
		traversalKey = cursor
	}
	traversal := s.lookupCursorTraversalLocked(serverKey, baseline.ToolsListDigest, traversalKey)
	seenTools := make(map[string]struct{}, len(baseline.Tools))
	var observedPages []BaselinePageRecord
	if traversal != nil {
		seenTools = cloneStringSet(traversal.seenTools)
		observedPages = cloneBaselinePages(traversal.pages)
	} else {
		for _, name := range baseline.Page1ToolNames {
			seenTools[name] = struct{}{}
		}
	}

	for _, tool := range page.Tools {
		if _, dup := seenTools[tool.Name]; dup {
			s.clearVerificationStateLocked(serverKey)
			return ToolBaselineEvaluation{
				Decision:       BaselineDecisionBlocked,
				Reason:         BaselineReasonInvalidCatalog,
				ServerKey:      serverKey,
				ApprovedDigest: baseline.ToolsListDigest,
				ObservedDigest: page.Digest,
			}
		}
	}

	subsetMatch := toolsMatchBaselineSubset(baseline.Tools, page.Tools)
	resultExtraDrifted := len(page.ResultExtra) > 0 && !bytes.Equal(page.ResultExtra, baseline.ResultExtra)
	nextSeen := cloneStringSet(seenTools)
	for _, tool := range page.Tools {
		nextSeen[tool.Name] = struct{}{}
	}
	exactPageMatch := subsetMatch && !resultExtraDrifted
	if exactPageMatch && page.NextCursor == "" {
		exactPageMatch = len(nextSeen) == len(baseline.Tools)
	}

	recordLegacyDrift := func() ToolBaselineEvaluation {
		s.clearVerificationStateLocked(serverKey)
		if page.NextCursor == "" && len(observedPages) > 0 {
			return s.recordLegacyFinalPageDriftLocked(identity, serverKey, baseline, seenTools, observedPages, page)
		}
		page1Digest, page1Names := baselinePage1Metadata(baseline)
		mergedResultExtra := baseline.ResultExtra
		if resultExtraDrifted {
			mergedResultExtra = page.ResultExtra
		}
		return s.recordMergedPageDriftLocked(identity, serverKey, baseline, page.Tools, page1Digest, page1Names, mergedResultExtra)
	}

	if _, hasPending := s.pending[serverKey]; hasPending || s.rejectedDigests[serverKey] != "" {
		if !exactPageMatch {
			return recordLegacyDrift()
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
		return recordLegacyDrift()
	}

	nextPages := observedPages
	if len(nextPages) > 0 {
		nextPages = append(nextPages, buildBaselinePageRecord(page))
	}
	if page.NextCursor != "" {
		if requireCursor {
			s.recordIssuedCursorWithMetaLocked(serverKey, baseline.ToolsListDigest, page.NextCursor, cursorMeta.targetPageIdx+1, cursorMeta.chain)
			s.setCursorTraversalLocked(serverKey, page.NextCursor, baseline.ToolsListDigest, nextSeen, nextPages)
		} else {
			nextIdx := max(len(nextPages), 1)
			s.recordIssuedCursorWithMetaLocked(serverKey, baseline.ToolsListDigest, page.NextCursor, nextIdx, nil)
			s.setCursorTraversalLocked(serverKey, "", baseline.ToolsListDigest, nextSeen, nextPages)
			s.setCursorTraversalLocked(serverKey, page.NextCursor, baseline.ToolsListDigest, nextSeen, nextPages)
		}
	} else if !requireCursor {
		s.setCursorTraversalLocked(serverKey, "", baseline.ToolsListDigest, nextSeen, nextPages)
	}
	return ToolBaselineEvaluation{
		Decision:       BaselineDecisionAllowed,
		Reason:         BaselineReasonUnchanged,
		ServerKey:      serverKey,
		ApprovedDigest: baseline.ToolsListDigest,
		ObservedDigest: page.Digest,
	}
}

func (s *ToolBaselineStore) recordLegacyFinalPageDriftLocked(
	identity ToolBaselineServerIdentity,
	serverKey string,
	baseline ToolBaselineEntry,
	priorSeen map[string]struct{},
	observedPages []BaselinePageRecord,
	page ToolsListSnapshot,
) ToolBaselineEvaluation {
	baseByName := make(map[string]CanonicalTool, len(baseline.Tools))
	for _, tool := range baseline.Tools {
		baseByName[tool.Name] = tool
	}
	mergedByName := make(map[string]CanonicalTool, len(priorSeen)+len(page.Tools))
	for name := range priorSeen {
		if tool, ok := baseByName[name]; ok {
			mergedByName[name] = tool
		}
	}
	for _, tool := range page.Tools {
		mergedByName[tool.Name] = tool
	}
	if len(mergedByName) > maxBaselineToolsPerServer {
		return ToolBaselineEvaluation{
			Decision:       BaselineDecisionBlocked,
			Reason:         BaselineReasonInvalidCatalog,
			ServerKey:      serverKey,
			ApprovedDigest: baseline.ToolsListDigest,
			ObservedDigest: page.Digest,
		}
	}
	mergedTools := make([]CanonicalTool, 0, len(mergedByName))
	for _, tool := range mergedByName {
		mergedTools = append(mergedTools, tool)
	}
	sort.Slice(mergedTools, func(i, j int) bool { return mergedTools[i].Name < mergedTools[j].Name })
	newPages := append(cloneBaselinePages(observedPages), buildBaselinePageRecord(page))
	candidate, err := computeToolsSnapshotWithPages(mergedTools, newPages[0].ResultExtra, newPages)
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
