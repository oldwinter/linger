package vaultmirror

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"
)

func (s *Service) loadStyleProfileLocked(owner OwnerIdentity) (string, time.Time, bool, error) {
	if s == nil || s.recoveryRoot == "" {
		return "", time.Time{}, false, nil
	}
	recoveryDir := s.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID)
	// Allow one extra byte on disk for the optional trailing newline appended on save.
	raw, err := readContainedFile(recoveryDir, StyleProfileStoreFilename, MaxStyleProfileBytes+1)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", time.Time{}, false, nil
		}
		return "", time.Time{}, false, err
	}
	if !utf8.Valid(raw) || strings.ContainsRune(string(raw), 0) {
		return "", time.Time{}, false, fmt.Errorf("%w: style-profile.md contains invalid UTF-8 or NUL byte", ErrInvalid)
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return "", time.Time{}, false, nil
	}
	if len(trimmed) > MaxStyleProfileBytes {
		return "", time.Time{}, false, fmt.Errorf("%w: style-profile.md exceeds %d bytes", ErrInvalid, MaxStyleProfileBytes)
	}
	updatedAt := s.now().UTC()
	if info, statErr := os.Stat(filepath.Join(recoveryDir, StyleProfileStoreFilename)); statErr == nil {
		updatedAt = info.ModTime().UTC()
	}
	return trimmed, updatedAt, true, nil
}

func (s *Service) saveStyleProfileLocked(owner OwnerIdentity, markdown string) error {
	if s == nil || s.recoveryRoot == "" {
		return ErrUnavailable
	}
	cleaned, err := ParseStyleProfile(markdown)
	if err != nil {
		return err
	}
	recoveryDir := s.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID)
	if cleaned == "" {
		if rmErr := os.Remove(filepath.Join(recoveryDir, StyleProfileStoreFilename)); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			return rmErr
		}
		return nil
	}
	payload := []byte(cleaned)
	if len(payload) < MaxStyleProfileBytes {
		payload = append(payload, '\n')
	}
	return atomicWriteContainedFile(recoveryDir, StyleProfileStoreFilename, payload, 0o600)
}

// GetStyleProfile returns the Human owner's local writing style profile.
func (s *Service) GetStyleProfile(ctx context.Context, accountID, tenantID string) (StyleProfileRecord, error) {
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return StyleProfileRecord{}, ErrUnavailable
	}
	defer done()
	owner, err := s.backend.ResolveOwner(opCtx, accountID, tenantID)
	if err != nil {
		return StyleProfileRecord{}, err
	}
	unlock, err := s.lockOwnerCtx(opCtx, owner)
	if err != nil {
		return StyleProfileRecord{}, err
	}
	defer unlock()

	body, updatedAt, ok, err := s.loadStyleProfileLocked(owner)
	if err != nil {
		return StyleProfileRecord{}, err
	}
	if !ok {
		return StyleProfileRecord{
			Exists:     false,
			Markdown:   "",
			MirrorPath: StyleProfileRelativePath,
		}, nil
	}
	ts := updatedAt.UTC()
	return StyleProfileRecord{
		Exists:     true,
		Markdown:   body,
		MirrorPath: StyleProfileRelativePath,
		UpdatedAt:  &ts,
	}, nil
}

// PutStyleProfile validates, secret-scans, snapshots, saves, and mirrors the
// Human owner's local writing style profile to profile/style-profile.md.
func (s *Service) PutStyleProfile(ctx context.Context, accountID, tenantID, rawMarkdown string) (StyleProfileRecord, error) {
	opCtx, done, ok := s.beginOp(ctx)
	if !ok {
		return StyleProfileRecord{}, ErrUnavailable
	}
	defer done()
	ctx = opCtx
	cleaned, err := ParseStyleProfile(rawMarkdown)
	if err != nil {
		return StyleProfileRecord{}, err
	}
	if cleaned != "" {
		if findings := ScanLocalEdit(StyleProfileRelativePath, rawMarkdown); len(findings) > 0 {
			return StyleProfileRecord{}, fmt.Errorf("%w: remove secrets before saving style-profile.md", ErrSecretBlocked)
		}
	}
	owner, err := s.backend.ResolveOwner(ctx, accountID, tenantID)
	if err != nil {
		return StyleProfileRecord{}, err
	}
	unlock, err := s.lockOwnerCtx(ctx, owner)
	if err != nil {
		return StyleProfileRecord{}, err
	}
	defer unlock()

	// Capture a reversible Time Machine snapshot before mutating style-profile.md.
	if ws, wsErr := s.backend.CollectWorkspace(ctx, owner); wsErr == nil && s.opErr(ctx) == nil {
		if rendered, _, redactions, rErr := s.renderWorkspace(ws); rErr == nil && s.opErr(ctx) == nil {
			recoveryDir := s.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID)
			policy, pErr := LoadPolicy(recoveryDir)
			if pErr != nil {
				policy = DefaultPolicy()
			}
			snapshotFiles := mapValuesSorted(rendered)
			snapshotNow := s.now().UTC()
			if s.opErr(ctx) == nil {
				_, _, _ = WriteSnapshot(recoveryDir, WriteSnapshotInput{
					TenantID:     owner.TenantID,
					OwnerActorID: owner.OwnerActorID,
					Trigger:      TriggerPreStyleEdit,
					Scope:        ScopeWorkspace,
					Note:         "",
					Files:        snapshotFiles,
					Redactions:   redactions,
					Now:          snapshotNow,
				}, policy)
			}
		}
	}
	if err := s.opErr(ctx); err != nil {
		return StyleProfileRecord{}, err
	}

	if err := s.saveStyleProfileLocked(owner, cleaned); err != nil {
		return StyleProfileRecord{}, err
	}
	if s.mirrorRoot != "" {
		if _, syncErr := s.syncLocked(ctx, owner, nil); syncErr != nil && s.logger != nil {
			s.logger.Warn("vaultmirror.style_profile_sync_failed", "tenant_id", owner.TenantID, "error", syncErr)
		}
	}

	body, updatedAt, ok, err := s.loadStyleProfileLocked(owner)
	if err != nil {
		return StyleProfileRecord{}, err
	}
	if !ok {
		return StyleProfileRecord{
			Exists:     false,
			Markdown:   "",
			MirrorPath: StyleProfileRelativePath,
		}, nil
	}
	ts := updatedAt.UTC()
	return StyleProfileRecord{
		Exists:     true,
		Markdown:   body,
		MirrorPath: StyleProfileRelativePath,
		UpdatedAt:  &ts,
	}, nil
}
