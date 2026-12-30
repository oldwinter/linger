package mcpproxy

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"os"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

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
	s.rejectedDigests = parsed.RejectedDigests
	s.rejectedEntries = parsed.RejectedEntries
	s.seedRejectedPendingLocked()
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
	s.rejectedDigests = parsed.RejectedDigests
	s.rejectedEntries = parsed.RejectedEntries
	s.seedRejectedPendingLocked()
	for key, verifiedDigest := range s.verifiedDigests {
		entry, ok := s.approved[key]
		if !ok || s.rejectedDigests[key] != "" || subtle.ConstantTimeCompare([]byte(entry.ToolsListDigest), []byte(verifiedDigest)) != 1 {
			delete(s.verifiedDigests, key)
			delete(s.issuedCursors, key)
			delete(s.cursorTraversal, key)
		}
	}
	s.lastFileDigest = digest
	s.hasLoadedFile = true
}

func parseAndValidateBaselineFile(raw []byte) (storedToolsBaselineFile, string, bool) {
	if len(bytes.TrimSpace(raw)) == 0 {
		return storedToolsBaselineFile{}, "baseline_file_empty", false
	}
	if err := validateStrictJSON(raw, maxBaselineRPCJSONDepth); err != nil {
		return storedToolsBaselineFile{}, "baseline_file_corrupted", false
	}
	if !validateBaselineFileTopLevelKeys(raw) {
		return storedToolsBaselineFile{}, "baseline_file_corrupted", false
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
		if reason, ok := validateBaselineEntry(&entry); !ok {
			return storedToolsBaselineFile{}, reason, false
		}
		validated[key] = entry
	}
	if len(doc.RejectedDigests) > maxBaselineServers {
		return storedToolsBaselineFile{}, "baseline_rejected_limit_exceeded", false
	}
	validatedRejected := make(map[string]string, len(doc.RejectedDigests))
	for key, digest := range doc.RejectedDigests {
		if !baselineServerKeyPattern.MatchString(key) {
			return storedToolsBaselineFile{}, "baseline_rejected_key_invalid", false
		}
		if !sha256DigestPattern.MatchString(digest) {
			return storedToolsBaselineFile{}, "baseline_rejected_digest_invalid", false
		}
		validatedRejected[key] = digest
	}
	if len(doc.RejectedEntries) > maxBaselineServers {
		return storedToolsBaselineFile{}, "baseline_rejected_limit_exceeded", false
	}
	validatedRejectedEntries := make(map[string]ToolBaselineEntry, len(doc.RejectedEntries))
	for key, entry := range doc.RejectedEntries {
		if !baselineServerKeyPattern.MatchString(key) || entry.ServerKey != key {
			return storedToolsBaselineFile{}, "baseline_rejected_key_invalid", false
		}
		rejDigest, hasRejected := validatedRejected[key]
		if !hasRejected {
			return storedToolsBaselineFile{}, "baseline_rejected_entry_orphan", false
		}
		if _, hasApproved := validated[key]; hasApproved {
			return storedToolsBaselineFile{}, "baseline_rejected_entry_conflict", false
		}
		if reason, ok := validateBaselineEntry(&entry); !ok {
			return storedToolsBaselineFile{}, reason, false
		}
		if subtle.ConstantTimeCompare([]byte(entry.ToolsListDigest), []byte(rejDigest)) != 1 {
			return storedToolsBaselineFile{}, "baseline_rejected_digest_mismatch", false
		}
		validatedRejectedEntries[key] = entry
	}
	doc.Servers = validated
	doc.RejectedDigests = validatedRejected
	doc.RejectedEntries = validatedRejectedEntries
	return doc, "", true
}

func (s *ToolBaselineStore) persistLocked() error {
	if s.filePath == "" {
		return nil
	}
	if s.failClosed {
		return ErrBaselineStoreCorrupted
	}
	if len(s.approved) > maxBaselineServers || len(s.rejectedDigests) > maxBaselineServers || len(s.rejectedEntries) > maxBaselineServers {
		return errors.New("MCP tools baseline server limit exceeded")
	}
	if info, lstatErr := os.Lstat(s.filePath); lstatErr == nil && info.Mode()&os.ModeSymlink != 0 {
		s.failClosed = true
		s.failClosedReason = "baseline_file_symlink_rejected"
		return ErrBaselineStoreCorrupted
	}
	for key, entry := range s.approved {
		checkEntry := cloneBaselineEntry(entry)
		if entry.ServerKey != key {
			return errors.New("MCP tools baseline pre-write key mismatch")
		}
		if reason, ok := validateBaselineEntry(&checkEntry); !ok {
			return errors.New("MCP tools baseline pre-write validation failed: " + reason)
		}
	}
	for key, entry := range s.rejectedEntries {
		checkEntry := cloneBaselineEntry(entry)
		if entry.ServerKey != key {
			return errors.New("MCP tools baseline pre-write rejected entry key mismatch")
		}
		if reason, ok := validateBaselineEntry(&checkEntry); !ok {
			return errors.New("MCP tools baseline pre-write rejected entry validation failed: " + reason)
		}
	}
	nowStr := s.now().UTC().Format(time.RFC3339)
	doc := storedToolsBaselineFile{
		Version:         ToolsBaselineSchemaVersion,
		UpdatedAt:       nowStr,
		Servers:         s.approved,
		RejectedDigests: s.rejectedDigests,
		RejectedEntries: s.rejectedEntries,
	}
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	if int64(len(encoded)) > maxBaselineFileBytes {
		return errors.New("MCP tools baseline file exceeds size limit")
	}
	if _, reason, ok := parseAndValidateBaselineFile(encoded); !ok {
		return errors.New("MCP tools baseline self-validation failed: " + reason)
	}
	if err := privatefs.WriteFile(s.filePath, encoded, false); err != nil {
		return err
	}
	s.updatedAt = nowStr
	s.lastFileDigest = sha256.Sum256(encoded)
	s.hasLoadedFile = true
	return nil
}

func buildPendingBaselineEntry(key string, pend *pendingDriftRecord, timestamp string) (ToolBaselineEntry, bool) {
	if pend == nil || pend.reapproveBaseline || pend.rejectedOnly {
		return ToolBaselineEntry{}, false
	}
	recomputed, err := computeToolsSnapshotWithPages(pend.snapshot.Tools, pend.snapshot.ResultExtra, pend.pages)
	if err != nil || subtle.ConstantTimeCompare([]byte(recomputed.Digest), []byte(pend.view.PendingDigest)) != 1 {
		return ToolBaselineEntry{}, false
	}
	nextPaginated := pend.paginated
	nextPage1Digest := pend.page1Digest
	nextPage1ToolNames := cloneStringSlice(pend.page1ToolNames)
	nextPages := cloneBaselinePages(pend.pages)
	if nextPaginated && len(nextPages) > 0 {
		nextPage1Digest = nextPages[0].PageDigest
		nextPage1ToolNames = cloneStringSlice(nextPages[0].ToolNames)
	} else if nextPaginated && !sha256DigestPattern.MatchString(nextPage1Digest) {
		nextPage1Digest = recomputed.Digest
		nextPage1ToolNames = canonicalToolNames(recomputed.Tools)
	}
	if !nextPaginated {
		nextPage1Digest = ""
		nextPage1ToolNames = nil
		nextPages = nil
	}
	entry := ToolBaselineEntry{
		ServerKey:           key,
		ServerID:            pend.view.ServerID,
		DisplayName:         pend.view.DisplayName,
		Transport:           pend.view.Transport,
		EndpointFingerprint: pend.view.EndpointFingerprint,
		ToolsListDigest:     recomputed.Digest,
		Paginated:           nextPaginated,
		Page1Digest:         nextPage1Digest,
		Page1ToolNames:      nextPage1ToolNames,
		Pages:               nextPages,
		ResultExtra:         recomputed.ResultExtra,
		ApprovedAt:          timestamp,
		ToolCount:           len(recomputed.Tools),
		Tools:               recomputed.Tools,
	}
	if _, ok := validateBaselineEntry(&entry); !ok {
		return ToolBaselineEntry{}, false
	}
	return entry, true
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
		if existing, hasPending := s.pending[key]; hasPending && !existing.rejectedOnly {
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
		if rejectedEntry, hasRejectedEntry := s.rejectedEntries[key]; hasRejectedEntry {
			s.recordRejectedEntryPendingLocked(key, rejectedEntry, observedAt)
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

func (s *ToolBaselineStore) recordRejectedEntryPendingLocked(key string, entry ToolBaselineEntry, observedAt string) ToolBaselinePendingView {
	diff := ComputeToolsBaselineDiff(nil, entry.Tools, true)
	view := ToolBaselinePendingView{
		ServerKey:           key,
		ServerID:            entry.ServerID,
		DisplayName:         entry.DisplayName,
		Transport:           entry.Transport,
		EndpointFingerprint: entry.EndpointFingerprint,
		PendingDigest:       entry.ToolsListDigest,
		Reason:              BaselineReasonRejectedByOwner,
		Rejected:            true,
		ObservedAt:          observedAt,
		Diff:                diff,
	}
	ident := ToolBaselineServerIdentity{
		ServerID:            entry.ServerID,
		DisplayName:         entry.DisplayName,
		Transport:           entry.Transport,
		EndpointFingerprint: entry.EndpointFingerprint,
		OwnerConfigured:     true,
	}
	s.recordPendingLocked(key, pendingDriftRecord{
		view: view,
		snapshot: ToolsListSnapshot{
			Digest:      entry.ToolsListDigest,
			Tools:       cloneCanonicalTools(entry.Tools),
			ResultExtra: append(json.RawMessage(nil), entry.ResultExtra...),
		},
		identity:       ident,
		paginated:      entry.Paginated,
		page1Digest:    entry.Page1Digest,
		page1ToolNames: cloneStringSlice(entry.Page1ToolNames),
		pages:          cloneBaselinePages(entry.Pages),
	})
	return clonePendingView(view)
}

func (s *ToolBaselineStore) ensureRejectedPendingLocked(
	identity ToolBaselineServerIdentity,
	serverKey, baselineDigest, rejectedDigest string,
) ToolBaselinePendingView {
	if existing, ok := s.pending[serverKey]; ok && !existing.rejectedOnly {
		existing.view.Rejected = true
		existing.view.Reason = BaselineReasonRejectedByOwner
		return clonePendingView(existing.view)
	}
	if baselineDigest == "" {
		if rejectedEntry, ok := s.rejectedEntries[serverKey]; ok {
			return s.recordRejectedEntryPendingLocked(serverKey, rejectedEntry, s.now().UTC().Format(time.RFC3339))
		}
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
	prevRejectedEntry, hadRejectedEntry := s.rejectedEntries[key]
	delete(s.rejectedDigests, key)
	delete(s.rejectedEntries, key)
	if err := s.persistLocked(); err != nil {
		if hadRejected {
			s.rejectedDigests[key] = prevRejected
		}
		if hadRejectedEntry {
			s.rejectedEntries[key] = prevRejectedEntry
		}
		return ToolBaselineEntry{}, err
	}
	delete(s.pending, key)
	s.clearVerificationStateLocked(key)
	s.verifiedDigests[key] = approved.ToolsListDigest
	return cloneBaselineEntry(approved), nil
}
