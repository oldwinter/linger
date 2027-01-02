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
	"runtime"
	"sort"
	"strings"
	"syscall"
	"time"
)

//go:embed localmodels_multimodal/*.py localmodels_multimodal/workers/*.py
var pythonFS embed.FS

const (
	extractedSubdir = "localmodels-multimodal-pkg"
	digestFilename  = ".digest"

	winErrorAccessDenied     = syscall.Errno(5)
	winErrorSharingViolation = syscall.Errno(32)
)

var windowsActivateRetryDelays = []time.Duration{
	15 * time.Millisecond,
	30 * time.Millisecond,
	60 * time.Millisecond,
	120 * time.Millisecond,
	200 * time.Millisecond,
	300 * time.Millisecond,
}

func isTransientWindowsFSErrorForOS(goos string, err error) bool {
	if goos != "windows" || err == nil {
		return false
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return errno == winErrorAccessDenied || errno == winErrorSharingViolation
	}
	return false
}

func extractedDirMatchesDigest(targetRoot, digestPath, digest string) bool {
	if filepath.Clean(digestPath) != filepath.Join(filepath.Clean(targetRoot), digestFilename) {
		return false
	}
	rootInfo, err := os.Lstat(targetRoot)
	if err != nil || rootInfo.Mode()&os.ModeSymlink != 0 || !rootInfo.IsDir() {
		return false
	}
	digestInfo, err := os.Lstat(digestPath)
	if err != nil || digestInfo.Mode()&os.ModeSymlink != 0 || !digestInfo.Mode().IsRegular() {
		return false
	}
	pkgDir := filepath.Join(targetRoot, "localmodels_multimodal")
	pkgInfo, err := os.Lstat(pkgDir)
	if err != nil || pkgInfo.Mode()&os.ModeSymlink != 0 || !pkgInfo.IsDir() {
		return false
	}
	mainInfo, err := os.Lstat(filepath.Join(pkgDir, "__main__.py"))
	if err != nil || mainInfo.Mode()&os.ModeSymlink != 0 || !mainInfo.Mode().IsRegular() {
		return false
	}
	raw, err := os.ReadFile(digestPath)
	if err != nil {
		return false
	}
	return strings.TrimSpace(string(raw)) == digest
}

func activateExtractedDir(
	staging string,
	targetRoot string,
	digestPath string,
	digest string,
	renameFn func(string, string) error,
	removeAllFn func(string) error,
	isRetryable func(error) bool,
	delays []time.Duration,
	sleepFn func(time.Duration),
) error {
	digestMatches := func() bool {
		return extractedDirMatchesDigest(targetRoot, digestPath, digest)
	}

	for attempt := 0; ; attempt++ {
		if info, statErr := os.Lstat(targetRoot); statErr == nil {
			if info.Mode()&os.ModeSymlink != 0 {
				return errors.New("refusing to extract into symlinked target directory")
			}
			if removeErr := removeAllFn(targetRoot); removeErr != nil {
				if digestMatches() {
					return nil
				}
				if isRetryable(removeErr) && attempt < len(delays) {
					sleepFn(delays[attempt])
					continue
				}
			}
		}

		err := renameFn(staging, targetRoot)
		if err == nil {
			return nil
		}
		// Another concurrent call may have extracted the identical digest first.
		if digestMatches() {
			return nil
		}
		if isRetryable(err) && attempt < len(delays) {
			sleepFn(delays[attempt])
			continue
		}
		return fmt.Errorf("activate extracted localmodels-multimodal: %w", err)
	}
}

func embeddedPythonFiles() ([]string, error) {
	paths := make([]string, 0, 16)
	err := fs.WalkDir(pythonFS, "localmodels_multimodal", func(rel string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".py") {
			return nil
		}
		paths = append(paths, rel)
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
	paths, err := embeddedPythonFiles()
	if err != nil {
		return "", err
	}
	sum := sha256.New()
	for _, rel := range paths {
		data, readErr := pythonFS.ReadFile(rel)
		if readErr != nil {
			return "", fmt.Errorf("read embedded %s: %w", rel, readErr)
		}
		_, _ = sum.Write([]byte(rel))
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
	if extractedDirMatchesDigest(targetRoot, digestPath, digest) {
		return targetRoot, nil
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

	paths, err := embeddedPythonFiles()
	if err != nil {
		return "", err
	}
	for _, rel := range paths {
		data, readErr := pythonFS.ReadFile(rel)
		if readErr != nil {
			return "", fmt.Errorf("read embedded %s: %w", rel, readErr)
		}
		dest := filepath.Join(staging, filepath.FromSlash(rel))
		if mkErr := os.MkdirAll(filepath.Dir(dest), 0o700); mkErr != nil {
			return "", fmt.Errorf("create dir for %s: %w", rel, mkErr)
		}
		if writeErr := os.WriteFile(dest, data, 0o600); writeErr != nil {
			return "", fmt.Errorf("write %s: %w", rel, writeErr)
		}
	}
	if err := os.WriteFile(filepath.Join(staging, digestFilename), []byte(digest+"\n"), 0o600); err != nil {
		return "", fmt.Errorf("write package digest: %w", err)
	}

	if err := activateExtractedDir(
		staging,
		targetRoot,
		digestPath,
		digest,
		os.Rename,
		os.RemoveAll,
		func(err error) bool {
			return isTransientWindowsFSErrorForOS(runtime.GOOS, err)
		},
		windowsActivateRetryDelays,
		time.Sleep,
	); err != nil {
		return "", err
	}
	if _, statErr := os.Lstat(staging); os.IsNotExist(statErr) {
		cleanup = false
	}
	return targetRoot, nil
}
