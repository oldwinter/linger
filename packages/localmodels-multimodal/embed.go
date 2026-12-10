// Package localmodelsmultimodal embeds the companion Python multimodal engine
// and model manager so linger-computer-daemon can materialize and execute it
// without relying on a source checkout path. Once merged upstream into the
// external LocalModels repository, this package can be retired.
package localmodelsmultimodal

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

//go:embed localmodels_multimodal/*.py
var pythonFS embed.FS

const (
	extractedSubdir = "localmodels-multimodal-pkg"
	digestFilename  = ".digest"
)

// ContentDigest returns a deterministic SHA-256 hex digest over all embedded
// Python source files.
func ContentDigest() (string, error) {
	entries, err := fs.ReadDir(pythonFS, "localmodels_multimodal")
	if err != nil {
		return "", fmt.Errorf("read embedded localmodels_multimodal: %w", err)
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".py") {
			continue
		}
		names = append(names, entry.Name())
	}
	sort.Strings(names)
	if len(names) == 0 {
		return "", errors.New("no embedded python files in localmodels_multimodal")
	}
	sum := sha256.New()
	for _, name := range names {
		data, readErr := pythonFS.ReadFile("localmodels_multimodal/" + name)
		if readErr != nil {
			return "", fmt.Errorf("read embedded %s: %w", name, readErr)
		}
		_, _ = sum.Write([]byte(name))
		_, _ = sum.Write([]byte{0})
		_, _ = sum.Write(data)
		_, _ = sum.Write([]byte{0})
	}
	return hex.EncodeToString(sum.Sum(nil)), nil
}

// EnsureExtracted materializes the embedded Python package under
// <stateDir>/localmodels-multimodal-pkg so `python3 -P -s -m localmodels_multimodal`
// can run with PYTHONPATH set to the returned module directory.
func EnsureExtracted(stateDir string) (string, error) {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" {
		return "", errors.New("state directory is required to extract localmodels-multimodal")
	}
	cleanState := filepath.Clean(trimmed)
	targetRoot := filepath.Join(cleanState, extractedSubdir)
	digest, err := ContentDigest()
	if err != nil {
		return "", err
	}
	digestPath := filepath.Join(targetRoot, digestFilename)
	if existing, readErr := os.ReadFile(digestPath); readErr == nil && strings.TrimSpace(string(existing)) == digest {
		pkgDir := filepath.Join(targetRoot, "localmodels_multimodal")
		if info, statErr := os.Stat(filepath.Join(pkgDir, "__main__.py")); statErr == nil && !info.IsDir() {
			return targetRoot, nil
		}
	}

	if err := os.MkdirAll(cleanState, 0o700); err != nil {
		return "", fmt.Errorf("create state directory: %w", err)
	}
	staging, err := os.MkdirTemp(cleanState, ".localmodels-multimodal-stage-*")
	if err != nil {
		return "", fmt.Errorf("create staging directory: %w", err)
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.RemoveAll(staging)
		}
	}()

	pkgDir := filepath.Join(staging, "localmodels_multimodal")
	if err := os.MkdirAll(pkgDir, 0o700); err != nil {
		return "", fmt.Errorf("create staging package dir: %w", err)
	}
	entries, err := fs.ReadDir(pythonFS, "localmodels_multimodal")
	if err != nil {
		return "", fmt.Errorf("read embedded package dir: %w", err)
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".py") {
			continue
		}
		data, readErr := pythonFS.ReadFile("localmodels_multimodal/" + entry.Name())
		if readErr != nil {
			return "", fmt.Errorf("read embedded %s: %w", entry.Name(), readErr)
		}
		if writeErr := os.WriteFile(filepath.Join(pkgDir, entry.Name()), data, 0o600); writeErr != nil {
			return "", fmt.Errorf("write %s: %w", entry.Name(), writeErr)
		}
	}
	if err := os.WriteFile(filepath.Join(staging, digestFilename), []byte(digest+"\n"), 0o600); err != nil {
		return "", fmt.Errorf("write package digest: %w", err)
	}

	if info, statErr := os.Lstat(targetRoot); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return "", errors.New("refusing to extract into symlinked target directory")
		}
		_ = os.RemoveAll(targetRoot)
	}
	if err := os.Rename(staging, targetRoot); err != nil {
		// Another concurrent call may have extracted the identical digest first.
		if existing, readErr := os.ReadFile(digestPath); readErr == nil && strings.TrimSpace(string(existing)) == digest {
			return targetRoot, nil
		}
		return "", fmt.Errorf("activate extracted localmodels-multimodal: %w", err)
	}
	cleanup = false
	return targetRoot, nil
}
