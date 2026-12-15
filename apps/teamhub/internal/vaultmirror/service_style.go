package vaultmirror

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

func (s *Service) loadStyleProfileLocked(owner OwnerIdentity) (string, time.Time, bool) {
	if s == nil || s.recoveryRoot == "" {
		return "", time.Time{}, false
	}
	recoveryDir := s.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID)
	raw, err := readContainedFile(recoveryDir, StyleProfileStoreFilename, MaxStyleProfileBytes)
	if err != nil {
		return "", time.Time{}, false
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return "", time.Time{}, false
	}
	updatedAt := s.now().UTC()
	if info, statErr := os.Stat(filepath.Join(recoveryDir, StyleProfileStoreFilename)); statErr == nil {
		updatedAt = info.ModTime().UTC()
	}
	return trimmed, updatedAt, true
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
	return atomicWriteContainedFile(recoveryDir, StyleProfileStoreFilename, []byte(cleaned+"\n"), 0o600)
}

// GetStyleProfile returns the Human owner's local writing style profile.
func (s *Service) GetStyleProfile(ctx context.Context, accountID, tenantID string) (StyleProfileRecord, error) {
	owner, err := s.backend.ResolveOwner(ctx, accountID, tenantID)
	if err != nil {
		return StyleProfileRecord{}, err
	}
	mu := s.coordinator.lockForOwner(owner.TenantID, owner.OwnerActorID)
	mu.Lock()
	defer mu.Unlock()

	body, updatedAt, ok := s.loadStyleProfileLocked(owner)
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
	mu := s.coordinator.lockForOwner(owner.TenantID, owner.OwnerActorID)
	mu.Lock()
	defer mu.Unlock()

	// Capture a reversible Time Machine snapshot before mutating style-profile.md.
	if ws, wsErr := s.backend.CollectWorkspace(ctx, owner); wsErr == nil {
		if rendered, _, redactions, rErr := s.renderWorkspace(ws); rErr == nil {
			recoveryDir := s.RecoveryDirForOwner(owner.TenantID, owner.OwnerActorID)
			policy, pErr := LoadPolicy(recoveryDir)
			if pErr != nil {
				policy = DefaultPolicy()
			}
			_, _, _ = WriteSnapshot(recoveryDir, WriteSnapshotInput{
				TenantID:     owner.TenantID,
				OwnerActorID: owner.OwnerActorID,
				Trigger:      TriggerPreStyleEdit,
				Scope:        ScopeWorkspace,
				Note:         "",
				Files:        mapValuesSorted(rendered),
				Redactions:   redactions,
				Now:          s.now().UTC(),
			}, policy)
		}
	}

	if err := s.saveStyleProfileLocked(owner, cleaned); err != nil {
		return StyleProfileRecord{}, err
	}
	if s.mirrorRoot != "" {
		if _, syncErr := s.syncLocked(ctx, owner, nil); syncErr != nil && s.logger != nil {
			s.logger.Warn("vaultmirror.style_profile_sync_failed", "tenant_id", owner.TenantID, "error", syncErr)
		}
	}

	body, updatedAt, ok := s.loadStyleProfileLocked(owner)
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
