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
	for key, verifiedDigest := range s.verifiedDigests {
		entry, ok := s.approved[key]
		if !ok || s.rejectedDigests[key] != "" || subtle.ConstantTimeCompare([]byte(entry.ToolsListDigest), []byte(verifiedDigest)) != 1 {
			delete(s.verifiedDigests, key)
			delete(s.issuedCursors, key)
		}
	}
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
		} else if entry.Page1Digest != "" || len(entry.Page1ToolNames) > 0 {
			return storedToolsBaselineFile{}, "baseline_pagination_invalid", false
		}
		if len(entry.Tools) > maxBaselineToolsPerServer {
			return storedToolsBaselineFile{}, "baseline_tool_limit_exceeded", false
		}
		recomputed, err := computeToolsSnapshotFromCanonicalWithExtra(entry.Tools, entry.ResultExtra)
		if err != nil || subtle.ConstantTimeCompare([]byte(recomputed.Digest), []byte(entry.ToolsListDigest)) != 1 {
			return storedToolsBaselineFile{}, "baseline_integrity_mismatch", false
		}
		entry.Tools = recomputed.Tools
		entry.ResultExtra = recomputed.ResultExtra
		entry.ToolCount = len(recomputed.Tools)
		if entry.Paginated && !validatePersistedPage1ToolNames(&entry) {
			return storedToolsBaselineFile{}, "baseline_pagination_invalid", false
		}
		entry.ServerID = SanitizeServerID(entry.ServerID)
		entry.DisplayName = SanitizeDisplayName(entry.DisplayName, entry.ServerID)
		entry.Transport = normalizeBaselineTransport(entry.Transport)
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
	doc.Servers = validated
	doc.RejectedDigests = validatedRejected
	return doc, "", true
}

func (s *ToolBaselineStore) persistLocked() error {
	if s.filePath == "" {
		return nil
	}
	if s.failClosed {
		return ErrBaselineStoreCorrupted
	}
	if len(s.approved) > maxBaselineServers || len(s.rejectedDigests) > maxBaselineServers {
		return errors.New("MCP tools baseline server limit exceeded")
	}
	if info, lstatErr := os.Lstat(s.filePath); lstatErr == nil && info.Mode()&os.ModeSymlink != 0 {
		s.failClosed = true
		s.failClosedReason = "baseline_file_symlink_rejected"
		return ErrBaselineStoreCorrupted
	}
	nowStr := s.now().UTC().Format(time.RFC3339)
	doc := storedToolsBaselineFile{
		Version:         ToolsBaselineSchemaVersion,
		UpdatedAt:       nowStr,
		Servers:         s.approved,
		RejectedDigests: s.rejectedDigests,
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
