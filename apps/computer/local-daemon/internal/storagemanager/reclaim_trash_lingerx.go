package storagemanager

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	storageQuarantineDirName   = "storage-quarantine"
	quarantineRetentionDays    = 7
	quarantineManifestFileName = ".quarantine.json"
)

// TrashLocation identifies where a recoverable reclaim item was moved.
type TrashLocation string

// Supported recoverable destinations for mode="trash".
const (
	TrashLocationOSTrash        TrashLocation = "os_trash"
	TrashLocationSoftQuarantine TrashLocation = "soft_quarantine"
)

// TrashMoveOutcome describes one completed recoverable move.
type TrashMoveOutcome struct {
	Location    TrashLocation
	Destination string
}

type quarantineManifest struct {
	OriginalPath  string `json:"original_path"`
	ItemName      string `json:"item_name"`
	QuarantinedAt int64  `json:"quarantined_at_ms"`
	ExpiresAt     int64  `json:"expires_at_ms"`
}

var (
	errHistoryTrashUnavailable = errors.New("OS Trash is unavailable for this location")
	errHistoryTrashInvalidPath = errors.New("path is not eligible for OS Trash")
)

// moveToTrashOrQuarantine moves targetPath (verified real non-symlink file or
// directory) into OS Trash when available on the same volume, and falls back
// cleanly to a 7-day soft quarantine directory under stateDir/storage-quarantine
// whenever OS Trash is unavailable or resides on another filesystem. It NEVER
// silently permanently deletes targetPath.
func moveToTrashOrQuarantine(
	ctx context.Context,
	stateDir string,
	homeDir string,
	targetPath string,
	now time.Time,
) (TrashMoveOutcome, error) {
	if err := ctx.Err(); err != nil {
		return TrashMoveOutcome{}, err
	}
	cleaned := filepath.Clean(targetPath)
	if cleaned == "" || !filepath.IsAbs(cleaned) || cleaned == filepath.Dir(cleaned) {
		return TrashMoveOutcome{}, fmt.Errorf("%w: %q", errHistoryTrashInvalidPath, targetPath)
	}
	info, err := os.Lstat(cleaned)
	if err != nil {
		return TrashMoveOutcome{}, err
	}
	if isSymlinkOrReparse(info) {
		return TrashMoveOutcome{}, fmt.Errorf("%w: refusing to move symlink/reparse point: %q", errHistoryTrashInvalidPath, targetPath)
	}

	// Moving a read-only directory across parents on POSIX can require
	// permission to update its parent entry. Restore the mode through the
	// same handle after rename or on failure, without modifying descendants.
	// On Windows, holding an open handle to the directory blocks os.Rename
	// with ERROR_ACCESS_DENIED and File.Chmod is unsupported on directories.
	if runtime.GOOS != "windows" && info.IsDir() && info.Mode().Perm()&0o200 == 0 {
		dir, openErr := os.Open(cleaned)
		if openErr != nil {
			return TrashMoveOutcome{}, openErr
		}
		defer func() { _ = dir.Close() }()
		if dir.Chmod(info.Mode().Perm()|0o200) == nil {
			defer func() { _ = dir.Chmod(info.Mode().Perm()) }()
		}
	}

	dest, err := moveToOSTrashPlatform(ctx, cleaned, homeDir, now)
	if err == nil {
		return TrashMoveOutcome{
			Location:    TrashLocationOSTrash,
			Destination: dest,
		}, nil
	}
	if !errors.Is(err, errHistoryTrashUnavailable) {
		return TrashMoveOutcome{}, err
	}

	qDest, qErr := moveToSoftQuarantine(stateDir, cleaned, now)
	if qErr != nil {
		return TrashMoveOutcome{}, fmt.Errorf("move to Trash (%w) and soft-quarantine fallback failed: %w", err, qErr)
	}
	return TrashMoveOutcome{
		Location:    TrashLocationSoftQuarantine,
		Destination: qDest,
	}, nil
}

// moveToSoftQuarantine atomically creates a unique container directory under
// <stateDir>/storage-quarantine/ via os.Mkdir (O_EXCL semantics on every OS)
// and renames targetPath inside it so collisions can never overwrite an
// existing quarantined item.
func moveToSoftQuarantine(stateDir, targetPath string, now time.Time) (string, error) {
	cleanState := filepath.Clean(strings.TrimSpace(stateDir))
	if cleanState == "" {
		return "", ErrStateDirectoryMissing
	}
	qRoot := filepath.Join(cleanState, storageQuarantineDirName)
	if err := privatefs.EnsureDir(qRoot); err != nil {
		return "", err
	}
	base := sanitizeQuarantineBase(filepath.Base(targetPath))
	stamp := now.UTC().Format("20060102-150405")
	var slotDir string
	for range 32 {
		nonce := randomHex4()
		cand := filepath.Join(qRoot, fmt.Sprintf("%s-%s-%s", stamp, nonce, base))
		if err := os.Mkdir(cand, 0o700); err == nil {
			slotDir = cand
			break
		} else if !errors.Is(err, os.ErrExist) {
			return "", err
		}
	}
	if slotDir == "" {
		return "", errors.New("could not allocate unique quarantine slot")
	}

	// Reserve the recovery record's name, including on case-insensitive volumes.
	name := filepath.Base(targetPath)
	if strings.EqualFold(name, quarantineManifestFileName) {
		name = "payload"
	}
	dest := filepath.Join(slotDir, name)
	record := filepath.Join(slotDir, quarantineManifestFileName)
	manifest := quarantineManifest{
		OriginalPath:  targetPath,
		ItemName:      name,
		QuarantinedAt: now.UnixMilli(),
		ExpiresAt:     now.Add(quarantineRetentionDays * 24 * time.Hour).UnixMilli(),
	}
	encoded, err := json.MarshalIndent(manifest, "", "  ")
	if err == nil {
		err = privatefs.WriteFile(record, encoded, false)
	}
	if err == nil {
		err = os.Rename(targetPath, dest)
	}
	if err != nil {
		_ = os.Remove(record)
		_ = os.Remove(slotDir)
		return "", err
	}
	return dest, nil
}

func uniqueTrashNameCandidate(dir, base string, now time.Time) (string, error) {
	candidate := filepath.Join(dir, base)
	if _, err := os.Lstat(candidate); errors.Is(err, os.ErrNotExist) {
		return candidate, nil
	}
	ext := filepath.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	stamp := now.UTC().Format("20060102-150405")
	for i := 1; i <= 64; i++ {
		nonce := randomHex4()
		name := fmt.Sprintf("%s (%s-%s-%d)%s", stem, stamp, nonce, i, ext)
		cand := filepath.Join(dir, name)
		if _, err := os.Lstat(cand); errors.Is(err, os.ErrNotExist) {
			return cand, nil
		}
	}
	return "", fmt.Errorf("%w: could not allocate unique Trash name for %s", errHistoryTrashUnavailable, base)
}

func sanitizeQuarantineBase(base string) string {
	trimmed := strings.TrimSpace(base)
	if trimmed == "" || trimmed == "." || trimmed == ".." {
		return "item"
	}
	var b strings.Builder
	for _, r := range trimmed {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
		if b.Len() >= 48 {
			break
		}
	}
	out := b.String()
	if out == "" || out == "." || out == ".." {
		return "item"
	}
	return out
}

func randomHex4() string {
	var buf [4]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return fmt.Sprintf("%08x", time.Now().UnixNano()&0xffffffff)
	}
	return hex.EncodeToString(buf[:])
}
