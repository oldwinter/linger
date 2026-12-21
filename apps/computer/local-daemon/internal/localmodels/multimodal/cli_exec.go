package multimodal

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
)

const (
	// maxCapturedCLIOutputBytes caps captured stdout/stderr diagnostics from
	// local multimodal CLI subprocesses so runaway progress bars never bloat RAM.
	maxCapturedCLIOutputBytes = 8 << 10
)

// DefaultUserBinDirs returns standard user and Homebrew binary directories
// where tools installed via `uv tool install`, `pipx`, or Homebrew live even
// when a macOS GUI app (such as Electron Desktop) launches the Daemon with a
// minimal LaunchAgent PATH.
func DefaultUserBinDirs() []string {
	var dirs []string
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		dirs = append(dirs, filepath.Join(home, ".local", "bin"))
	}
	if runtime.GOOS != "windows" {
		dirs = append(dirs, "/opt/homebrew/bin", "/usr/local/bin")
	}
	return dedupeCleanDirs(dirs)
}

// LookPathWithFallback resolves an executable using exec.LookPath first and,
// for bare binary names, falls back to extraDirs and DefaultUserBinDirs so
// `uv tool install` shims under ~/.local/bin are discovered reliably under
// macOS GUI environments.
func LookPathWithFallback(file string, extraDirs []string) (string, error) {
	trimmed := strings.TrimSpace(file)
	if trimmed == "" {
		return "", errors.New("empty executable name")
	}
	if resolved, err := exec.LookPath(trimmed); err == nil && strings.TrimSpace(resolved) != "" {
		return resolved, nil
	}
	// Do not search fallback directories for explicit paths.
	if strings.ContainsAny(trimmed, `/\`) {
		return "", &exec.Error{Name: trimmed, Err: exec.ErrNotFound}
	}

	searchDirs := make([]string, 0, len(extraDirs)+4)
	searchDirs = append(searchDirs, extraDirs...)
	searchDirs = append(searchDirs, DefaultUserBinDirs()...)
	searchDirs = dedupeCleanDirs(searchDirs)

	candidates := executableNameCandidates(trimmed)
	for _, dir := range searchDirs {
		for _, candidate := range candidates {
			fullPath := filepath.Join(dir, candidate)
			if isExecutableFile(fullPath) {
				return fullPath, nil
			}
		}
	}
	return "", &exec.Error{Name: trimmed, Err: exec.ErrNotFound}
}

func executableNameCandidates(name string) []string {
	if runtime.GOOS != "windows" {
		return []string{name}
	}
	lower := strings.ToLower(name)
	if strings.HasSuffix(lower, ".exe") || strings.HasSuffix(lower, ".cmd") || strings.HasSuffix(lower, ".bat") {
		return []string{name}
	}
	return []string{name + ".exe", name + ".cmd", name + ".bat", name}
}

func isExecutableFile(path string) bool {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return false
	}
	if runtime.GOOS == "windows" {
		return true
	}
	return info.Mode()&0o111 != 0
}

func dedupeCleanDirs(dirs []string) []string {
	seen := make(map[string]struct{}, len(dirs))
	out := make([]string, 0, len(dirs))
	for _, dir := range dirs {
		trimmed := strings.TrimSpace(dir)
		if trimmed == "" {
			continue
		}
		cleaned := filepath.Clean(trimmed)
		if _, ok := seen[cleaned]; ok {
			continue
		}
		seen[cleaned] = struct{}{}
		out = append(out, cleaned)
	}
	return out
}

func extractPathDirsFromEnv(env []string) []string {
	for _, entry := range env {
		key, val, ok := strings.Cut(entry, "=")
		if !ok || !strings.EqualFold(strings.TrimSpace(key), "PATH") {
			continue
		}
		return dedupeCleanDirs(filepath.SplitList(val))
	}
	return nil
}

// buildIsolatedCLIEnv builds a host-secret-stripped environment for one-shot
// local multimodal CLIs while augmenting PATH with the resolved binary's
// directory, any configured extraPathDirs, and DefaultUserBinDirs (such as
// ~/.local/bin and /opt/homebrew/bin) so Python shims and ffmpeg are found.
func buildIsolatedCLIEnv(hostEnv, extraEnv []string, resolvedBin string, extraPathDirs []string) []string {
	base := buildIsolatedSidecarEnv(hostEnv, extraEnv)
	appendDirs := make([]string, 0, len(extraPathDirs)+5)
	if binDir := strings.TrimSpace(filepath.Dir(resolvedBin)); binDir != "" && binDir != "." {
		appendDirs = append(appendDirs, binDir)
	}
	appendDirs = append(appendDirs, extraPathDirs...)
	appendDirs = append(appendDirs, DefaultUserBinDirs()...)

	pathIdx := -1
	var existingDirs []string
	filtered := make([]string, 0, len(base)+1)
	for _, entry := range base {
		key, val, ok := strings.Cut(entry, "=")
		if ok && strings.EqualFold(key, "PATH") {
			existingDirs = append(existingDirs, filepath.SplitList(val)...)
			if pathIdx < 0 {
				pathIdx = len(filtered)
				filtered = append(filtered, entry)
			}
			continue
		}
		filtered = append(filtered, entry)
	}
	mergedDirs := dedupeCleanDirs(append(existingDirs, appendDirs...))
	if len(mergedDirs) == 0 {
		return filtered
	}
	joinedPath := strings.Join(mergedDirs, string(os.PathListSeparator))
	if pathIdx >= 0 {
		filtered[pathIdx] = "PATH=" + joinedPath
		return filtered
	}
	return append(filtered, "PATH="+joinedPath)
}

// appendOfflineInferenceEnv enforces HuggingFace/Transformers/Diffusers offline
// mode on local media inference subprocesses so inference never triggers
// implicit background weight downloads.
func appendOfflineInferenceEnv(env []string) []string {
	forced := map[string]string{
		"HF_HUB_OFFLINE":           "1",
		"TRANSFORMERS_OFFLINE":     "1",
		"DIFFUSERS_OFFLINE":        "1",
		"HF_HUB_DISABLE_TELEMETRY": "1",
	}
	out := make([]string, 0, len(env)+len(forced))
	for _, entry := range env {
		key, _, ok := strings.Cut(entry, "=")
		if ok {
			if _, override := forced[strings.ToUpper(strings.TrimSpace(key))]; override {
				continue
			}
		}
		out = append(out, entry)
	}
	for _, key := range []string{"HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "DIFFUSERS_OFFLINE", "HF_HUB_DISABLE_TELEMETRY"} {
		out = append(out, key+"="+forced[key])
	}
	return out
}

var localWeightExtensions = []string{
	".safetensors",
	".onnx",
	".ort",
	".gguf",
	".bin",
	".pth",
	".npz",
	".mlx",
}

func hasLocalWeightExtension(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	for _, ext := range localWeightExtensions {
		if strings.HasSuffix(lower, ext) {
			return true
		}
	}
	return false
}

func isSafeRelModelPath(rel string) bool {
	cleaned := strings.TrimSpace(rel)
	if cleaned == "" || strings.HasPrefix(cleaned, "/") || strings.Contains(cleaned, `\`) || strings.ContainsRune(cleaned, 0) {
		return false
	}
	for _, part := range strings.Split(cleaned, "/") {
		if part == "" || part == "." || part == ".." || strings.ContainsRune(part, ':') {
			return false
		}
	}
	return true
}

// verifyLocalModelWeightsDir verifies that candidateDir is a real non-symlink
// directory (contained within trustedRoot when non-empty), contains no
// leftover .part files, has a valid manifest when .complete.json is present
// (with every declared file present and non-empty), and contains at least one
// non-empty local weight file.
func verifyLocalModelWeightsDir(trustedRoot, candidateDir string) bool {
	cleanCandidate := filepath.Clean(strings.TrimSpace(candidateDir))
	if cleanCandidate == "" || cleanCandidate == "." {
		return false
	}
	if strings.TrimSpace(trustedRoot) != "" {
		if err := ensureNoSymlinkPath(trustedRoot, cleanCandidate); err != nil {
			return false
		}
	}
	info, err := os.Lstat(cleanCandidate)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return false
	}

	manifestPath := filepath.Join(cleanCandidate, ".complete.json")
	if mInfo, mErr := os.Lstat(manifestPath); mErr == nil {
		if mInfo.Mode()&os.ModeSymlink != 0 || !mInfo.Mode().IsRegular() || mInfo.Size() <= 0 || mInfo.Size() > 256<<10 {
			return false
		}
		raw, readErr := os.ReadFile(manifestPath)
		if readErr != nil || len(raw) == 0 || len(raw) > 256<<10 {
			return false
		}
		var manifest struct {
			Artifacts []struct {
				Subdir string `json:"subdir"`
				Files  []struct {
					Path string `json:"path"`
					Size int64  `json:"size"`
				} `json:"files"`
			} `json:"artifacts"`
			Files []struct {
				Path string `json:"path"`
				Size int64  `json:"size"`
			} `json:"files"`
		}
		if json.Unmarshal(raw, &manifest) != nil {
			return false
		}
		checkListedFile := func(subdir, rel string, declaredSize int64) bool {
			if !isSafeRelModelPath(rel) {
				return false
			}
			fullPath := filepath.Join(cleanCandidate, filepath.FromSlash(rel))
			if strings.TrimSpace(subdir) != "" {
				if !isSafeRelModelPath(subdir) {
					return false
				}
				fullPath = filepath.Join(cleanCandidate, filepath.FromSlash(subdir), filepath.FromSlash(rel))
			}
			if ensureNoSymlinkPath(cleanCandidate, fullPath) != nil {
				return false
			}
			fInfo, fErr := os.Lstat(fullPath)
			if fErr != nil || fInfo.Mode()&os.ModeSymlink != 0 || !fInfo.Mode().IsRegular() || fInfo.Size() <= 0 {
				return false
			}
			if declaredSize > 0 && fInfo.Size() != declaredSize {
				return false
			}
			return true
		}
		for _, art := range manifest.Artifacts {
			if len(art.Files) == 0 {
				return false
			}
			for _, f := range art.Files {
				if !checkListedFile(art.Subdir, f.Path, f.Size) {
					return false
				}
			}
		}
		for _, f := range manifest.Files {
			if !checkListedFile("", f.Path, f.Size) {
				return false
			}
		}
	}

	foundWeight := false
	hasPartOrSymlink := false
	walkErr := filepath.WalkDir(cleanCandidate, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.Type()&os.ModeSymlink != 0 {
			hasPartOrSymlink = true
			return fs.SkipAll
		}
		if d.IsDir() {
			return nil
		}
		nameLower := strings.ToLower(d.Name())
		if strings.HasSuffix(nameLower, ".part") || strings.HasSuffix(nameLower, ".part.meta.json") {
			hasPartOrSymlink = true
			return fs.SkipAll
		}
		if hasLocalWeightExtension(nameLower) {
			fInfo, statErr := d.Info()
			if statErr == nil && fInfo.Mode().IsRegular() && fInfo.Size() > 0 {
				foundWeight = true
			}
		}
		return nil
	})
	if walkErr != nil || hasPartOrSymlink {
		return false
	}
	return foundWeight
}

func createSecureTempDir(prefix string) (string, error) {
	dir, err := os.MkdirTemp("", prefix)
	if err != nil {
		return "", err
	}
	if runtime.GOOS != "windows" {
		//nolint:gosec // G302: owner-only temporary directory requires execute bit (0o700) to traverse.
		if err := os.Chmod(dir, 0o700); err != nil {
			_ = os.RemoveAll(dir)
			return "", err
		}
	}
	return dir, nil
}

func readVerifiedOutputFile(path string, maxBytes int64, errSentinel error) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, fmt.Errorf("%w: generated output file missing: %w", errSentinel, err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%w: generated output path is not a regular file", errSentinel)
	}
	if info.Size() <= 0 {
		return nil, fmt.Errorf("%w: generated output file is empty", errSentinel)
	}
	if info.Size() > maxBytes {
		return nil, fmt.Errorf("%w: generated output exceeds %d byte limit", errSentinel, maxBytes)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("%w: open generated output: %w", errSentinel, err)
	}
	defer func() { _ = f.Close() }()
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, fmt.Errorf("%w: read generated output: %w", errSentinel, err)
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("%w: generated output exceeds %d byte limit", errSentinel, maxBytes)
	}
	if len(data) == 0 {
		return nil, fmt.Errorf("%w: generated output file is empty", errSentinel)
	}
	return data, nil
}

type boundedOutputBuffer struct {
	mu        sync.Mutex
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func newBoundedOutputBuffer(limit int) *boundedOutputBuffer {
	if limit <= 0 {
		limit = maxCapturedCLIOutputBytes
	}
	return &boundedOutputBuffer{limit: limit}
}

func (b *boundedOutputBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	remaining := b.limit - b.buf.Len()
	if remaining > 0 {
		if len(p) <= remaining {
			_, _ = b.buf.Write(p)
		} else {
			_, _ = b.buf.Write(p[:remaining])
			b.truncated = true
		}
	} else if len(p) > 0 {
		b.truncated = true
	}
	return len(p), nil
}

func (b *boundedOutputBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := strings.TrimSpace(b.buf.String())
	if b.truncated && out != "" {
		return out + " [truncated]"
	}
	return out
}

func formatCLIExitError(err error, diagnosticOutput string) string {
	cleaned := sanitizeCLIDiagnostic(diagnosticOutput)
	if cleaned == "" {
		return err.Error()
	}
	return fmt.Sprintf("%v: %s", err, cleaned)
}

func sanitizeCLIDiagnostic(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(min(len(trimmed), 512))
	for i := 0; i < len(trimmed) && b.Len() < 512; i++ {
		ch := trimmed[i]
		// Strip ANSI CSI escape sequences (e.g. \x1b[96m).
		if ch == 0x1b && i+1 < len(trimmed) && trimmed[i+1] == '[' {
			i += 2
			for i < len(trimmed) && (trimmed[i] < '@' || trimmed[i] > '~') {
				i++
			}
			continue
		}
		if ch == '\r' || ch == '\n' || ch == '\t' {
			b.WriteByte(' ')
			continue
		}
		if ch < 0x20 || ch == 0x7f {
			continue
		}
		b.WriteByte(ch)
	}
	return strings.Join(strings.Fields(b.String()), " ")
}
