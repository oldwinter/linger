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

//go:embed localmodels_multimodal/*.py localmodels_multimodal/workers/*.py
var pythonFS embed.FS

const (
	extractedSubdir = "localmodels-multimodal-pkg"
	digestFilename  = ".digest"
)

func embeddedPythonPaths() ([]string, error) {
	paths := make([]string, 0, 16)
	err := fs.WalkDir(pythonFS, "localmodels_multimodal", func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".py") {
			return nil
		}
		paths = append(paths, path)
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("walk embedded localmodels_multimodal: %w", err)
	}
	sort.Strings(paths)
	if len(paths) == 0 {
		return nil, errors.New("no embedded python files in localmodels_multimodal")
	}
	return paths, nil
}

// ContentDigest returns a deterministic SHA-256 hex digest over all embedded
// Python source files.
func ContentDigest() (string, error) {
	paths, err := embeddedPythonPaths()
	if err != nil {
		return "", err
	}
	sum := sha256.New()
	for _, relPath := range paths {
		data, readErr := pythonFS.ReadFile(relPath)
		if readErr != nil {
			return "", fmt.Errorf("read embedded %s: %w", relPath, readErr)
		}
		_, _ = sum.Write([]byte(relPath))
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

	paths, err := embeddedPythonPaths()
	if err != nil {
		return "", err
	}
	for _, relPath := range paths {
		data, readErr := pythonFS.ReadFile(relPath)
		if readErr != nil {
			return "", fmt.Errorf("read embedded %s: %w", relPath, readErr)
		}
		dest := filepath.Join(staging, filepath.FromSlash(relPath))
		if mkErr := os.MkdirAll(filepath.Dir(dest), 0o700); mkErr != nil {
			return "", fmt.Errorf("create dir for %s: %w", relPath, mkErr)
		}
		if writeErr := os.WriteFile(dest, data, 0o600); writeErr != nil {
			return "", fmt.Errorf("write %s: %w", relPath, writeErr)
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
