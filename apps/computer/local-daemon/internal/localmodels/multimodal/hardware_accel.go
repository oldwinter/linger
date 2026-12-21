package multimodal

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const (
	hardwareAccelDirName      = "multimodal"
	hardwareAccelFileName     = "hardware_accel.json"
	hardwareAccelSchemaVer    = 1
	maxHardwareAccelFileBytes = 64 << 10
)

// HardwareAccelStatus reports the owner's local hardware acceleration toggle
// along with the detected and effective accelerator backend on this computer.
type HardwareAccelStatus struct {
	Enabled            bool     `json:"enabled"`
	DetectedBackend    string   `json:"detected_backend"`
	EffectiveBackend   string   `json:"effective_backend"`
	AvailableProviders []string `json:"available_providers"`
	DeviceLabel        string   `json:"device_label"`
	AppliesTo          []string `json:"applies_to,omitempty"`
	ExcludedEngines    []string `json:"excluded_engines,omitempty"`
	Seq                int64    `json:"seq,omitempty"`
	UpdatedAt          string   `json:"updated_at,omitempty"`
}

type hardwareAccelDiskRecord struct {
	Version   int    `json:"version"`
	Enabled   bool   `json:"enabled"`
	Seq       int64  `json:"seq,omitempty"`
	UpdatedAt string `json:"updated_at,omitempty"`
}

var hardwareAccelMu sync.Mutex

// HardwareAccelFilePath returns <stateDir>/multimodal/hardware_accel.json,
// matching the companion Python package RuntimePaths.hardware_accel_file path.
func HardwareAccelFilePath(stateDir string) string {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" {
		return ""
	}
	return filepath.Join(filepath.Clean(trimmed), hardwareAccelDirName, hardwareAccelFileName)
}

// GetHardwareAccel reads persisted hardware acceleration preference from
// stateDir (defaulting to enabled=true when absent) and combines it with live
// host accelerator probing without spawning Python.
func GetHardwareAccel(stateDir string) HardwareAccelStatus {
	return getHardwareAccelForHost(stateDir, runtime.GOOS, runtime.GOARCH, detectNvidiaGPU)
}

// SetHardwareAccel atomically persists the owner's hardware acceleration
// preference under <stateDir>/multimodal/hardware_accel.json (0700 dir, 0600 file)
// and returns the refreshed HardwareAccelStatus.
func SetHardwareAccel(stateDir string, enabled bool) (HardwareAccelStatus, error) {
	return SetHardwareAccelWithSeq(stateDir, enabled, 0)
}

// SetHardwareAccelWithSeq persists the owner's hardware acceleration preference
// with an optional monotonic sequence guard. When seq > 0 and a newer sequence
// (current.Seq > seq) is already persisted on disk, the stale write is ignored
// and the current persisted status is returned unchanged.
func SetHardwareAccelWithSeq(stateDir string, enabled bool, seq int64) (HardwareAccelStatus, error) {
	return setHardwareAccelForHost(stateDir, enabled, seq, runtime.GOOS, runtime.GOARCH, detectNvidiaGPU, time.Now)
}

func getHardwareAccelForHost(
	stateDir string,
	goos, goarch string,
	hasNvidia func() bool,
) HardwareAccelStatus {
	hardwareAccelMu.Lock()
	rec := readHardwareAccelRecordLocked(stateDir, HardwareAccelFilePath(stateDir))
	hardwareAccelMu.Unlock()
	return buildHardwareAccelStatus(rec, goos, goarch, hasNvidia)
}

func setHardwareAccelForHost(
	stateDir string,
	enabled bool,
	seq int64,
	goos, goarch string,
	hasNvidia func() bool,
	nowFn func() time.Time,
) (HardwareAccelStatus, error) {
	if nowFn == nil {
		nowFn = time.Now
	}
	if seq < 0 {
		seq = 0
	}
	path := HardwareAccelFilePath(stateDir)
	hardwareAccelMu.Lock()
	defer hardwareAccelMu.Unlock()

	if path != "" {
		current := readHardwareAccelRecordLocked(stateDir, path)
		if seq > 0 && current.Seq > 0 && seq < current.Seq {
			// Reject stale out-of-order write and return the newer persisted state.
			return buildHardwareAccelStatus(current, goos, goarch, hasNvidia), nil
		}
		persistedSeq := current.Seq
		if seq > persistedSeq {
			persistedSeq = seq
		}
		rec := hardwareAccelDiskRecord{
			Version:   hardwareAccelSchemaVer,
			Enabled:   enabled,
			Seq:       persistedSeq,
			UpdatedAt: nowFn().UTC().Format(time.RFC3339),
		}
		if err := writeHardwareAccelRecordLocked(stateDir, path, rec); err != nil {
			return HardwareAccelStatus{}, err
		}
		return buildHardwareAccelStatus(rec, goos, goarch, hasNvidia), nil
	}

	rec := hardwareAccelDiskRecord{
		Version:   hardwareAccelSchemaVer,
		Enabled:   enabled,
		Seq:       seq,
		UpdatedAt: nowFn().UTC().Format(time.RFC3339),
	}
	return buildHardwareAccelStatus(rec, goos, goarch, hasNvidia), nil
}

// ensureNoSymlinkPath verifies that trustedRoot and every existing path
// component from trustedRoot down to targetPath is not a symlink, and that the
// deepest existing ancestor resolves strictly inside trustedRoot.
func ensureNoSymlinkPath(trustedRoot, targetPath string) error {
	cleanRoot := filepath.Clean(strings.TrimSpace(trustedRoot))
	cleanTarget := filepath.Clean(strings.TrimSpace(targetPath))
	if cleanRoot == "" || cleanRoot == "." {
		return errors.New("trusted root directory is empty")
	}
	rel, err := filepath.Rel(cleanRoot, cleanTarget)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return fmt.Errorf("path %q escapes trusted root %q", cleanTarget, cleanRoot)
	}
	deepestExisting := ""
	if info, err := os.Lstat(cleanRoot); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("refusing symlinked trusted root %q", cleanRoot)
		}
		deepestExisting = cleanRoot
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("lstat trusted root: %w", err)
	}
	if rel != "." {
		cur := cleanRoot
		for _, part := range strings.Split(rel, string(filepath.Separator)) {
			if part == "" || part == "." {
				continue
			}
			cur = filepath.Join(cur, part)
			info, err := os.Lstat(cur)
			if err != nil {
				if os.IsNotExist(err) {
					break
				}
				return fmt.Errorf("lstat %q: %w", cur, err)
			}
			if info.Mode()&os.ModeSymlink != 0 {
				return fmt.Errorf("refusing symlink path component %q", cur)
			}
			deepestExisting = cur
		}
	}
	if deepestExisting != "" {
		realRoot, err := filepath.EvalSymlinks(cleanRoot)
		if err != nil {
			return fmt.Errorf("resolve trusted root: %w", err)
		}
		realDeepest, err := filepath.EvalSymlinks(deepestExisting)
		if err != nil {
			return fmt.Errorf("resolve target ancestor: %w", err)
		}
		relReal, err := filepath.Rel(realRoot, realDeepest)
		if err != nil || relReal == ".." || strings.HasPrefix(relReal, ".."+string(filepath.Separator)) {
			return fmt.Errorf("resolved path %q escapes trusted root %q", realDeepest, realRoot)
		}
	}
	return nil
}

func readHardwareAccelRecordLocked(stateDir, path string) hardwareAccelDiskRecord {
	def := hardwareAccelDiskRecord{
		Version: hardwareAccelSchemaVer,
		Enabled: true,
	}
	if path == "" {
		return def
	}
	if err := ensureNoSymlinkPath(stateDir, path); err != nil {
		return def
	}
	info, err := os.Lstat(path)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxHardwareAccelFileBytes {
		return def
	}
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) == 0 || len(raw) > maxHardwareAccelFileBytes {
		return def
	}
	var parsed struct {
		Version   int    `json:"version"`
		Enabled   *bool  `json:"enabled"`
		Seq       int64  `json:"seq"`
		UpdatedAt string `json:"updated_at"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil || parsed.Enabled == nil {
		return def
	}
	ver := parsed.Version
	if ver <= 0 {
		ver = hardwareAccelSchemaVer
	}
	seq := parsed.Seq
	if seq < 0 {
		seq = 0
	}
	return hardwareAccelDiskRecord{
		Version:   ver,
		Enabled:   *parsed.Enabled,
		Seq:       seq,
		UpdatedAt: strings.TrimSpace(parsed.UpdatedAt),
	}
}

func writeHardwareAccelRecordLocked(stateDir, path string, rec hardwareAccelDiskRecord) error {
	if err := ensureNoSymlinkPath(stateDir, path); err != nil {
		return fmt.Errorf("refusing to write hardware_accel.json: %w", err)
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create hardware accel dir: %w", err)
	}
	if err := ensureNoSymlinkPath(stateDir, path); err != nil {
		return fmt.Errorf("refusing to write hardware_accel.json: %w", err)
	}
	if info, err := os.Lstat(path); err == nil && info.Mode()&os.ModeSymlink != 0 {
		return errors.New("refusing to write hardware_accel.json through symlink")
	}
	data, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal hardware accel config: %w", err)
	}
	data = append(data, '\n')
	tmp, err := os.CreateTemp(dir, ".hardware-accel-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp hardware accel file: %w", err)
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if runtime.GOOS != "windows" {
		if err := tmp.Chmod(0o600); err != nil {
			_ = tmp.Close()
			return fmt.Errorf("chmod temp hardware accel file: %w", err)
		}
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp hardware accel file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("sync temp hardware accel file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp hardware accel file: %w", err)
	}
	if err := ensureNoSymlinkPath(stateDir, path); err != nil {
		return fmt.Errorf("refusing to activate hardware_accel.json: %w", err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		return fmt.Errorf("activate hardware accel file: %w", err)
	}
	cleanup = false
	return nil
}

func detectNvidiaGPU() bool {
	if _, err := exec.LookPath("nvidia-smi"); err == nil {
		return true
	}
	if runtime.GOOS == "linux" {
		if _, err := os.Stat("/dev/nvidia0"); err == nil {
			return true
		}
	}
	return false
}

func buildHardwareAccelStatus(
	rec hardwareAccelDiskRecord,
	goos, goarch string,
	hasNvidia func() bool,
) HardwareAccelStatus {
	var detected string
	var providers []string
	var label string

	switch strings.ToLower(strings.TrimSpace(goos)) {
	case "darwin":
		if strings.EqualFold(strings.TrimSpace(goarch), "arm64") {
			detected = "metal"
			providers = []string{"metal", "coreml", "cpu"}
			label = "Apple Silicon · Metal / CoreML"
		} else {
			detected = "coreml"
			providers = []string{"coreml", "cpu"}
			label = "macOS Intel · CoreML"
		}
	case "windows":
		if hasNvidia != nil && hasNvidia() {
			detected = "cuda"
			providers = []string{"cuda", "directml", "cpu"}
			label = "NVIDIA CUDA / DirectML"
		} else {
			detected = "directml"
			providers = []string{"directml", "cpu"}
			label = "Windows DirectML"
		}
	case "linux":
		if hasNvidia != nil && hasNvidia() {
			detected = "cuda"
			providers = []string{"cuda", "cpu"}
			label = "NVIDIA CUDA"
		} else {
			detected = "cpu"
			providers = []string{"cpu"}
			label = "CPU"
		}
	default:
		detected = "cpu"
		providers = []string{"cpu"}
		label = "CPU"
	}

	effective := "cpu"
	if rec.Enabled {
		effective = detected
	}
	var excluded []string
	if strings.EqualFold(strings.TrimSpace(goos), "darwin") && strings.EqualFold(strings.TrimSpace(goarch), "arm64") {
		excluded = []string{"mflux", "mlx-video"}
	}
	return HardwareAccelStatus{
		Enabled:            rec.Enabled,
		DetectedBackend:    detected,
		EffectiveBackend:   effective,
		AvailableProviders: providers,
		DeviceLabel:        label,
		AppliesTo:          []string{"voice_asr", "voice_tts", "onnx_extensions"},
		ExcludedEngines:    excluded,
		Seq:                rec.Seq,
		UpdatedAt:          rec.UpdatedAt,
	}
}

// GetHardwareAccel returns the current hardware acceleration preference for
// this Manager's state directory.
func (m *Manager) GetHardwareAccel() HardwareAccelStatus {
	if m == nil {
		return GetHardwareAccel("")
	}
	return GetHardwareAccel(m.stateDir)
}

// SetHardwareAccel persists the hardware acceleration preference under this
// Manager's state directory.
func (m *Manager) SetHardwareAccel(enabled bool) (HardwareAccelStatus, error) {
	return m.SetHardwareAccelWithSeq(enabled, 0)
}

// SetHardwareAccelWithSeq persists the hardware acceleration preference under
// this Manager's state directory with monotonic sequence protection.
func (m *Manager) SetHardwareAccelWithSeq(enabled bool, seq int64) (HardwareAccelStatus, error) {
	if m == nil {
		return SetHardwareAccelWithSeq("", enabled, seq)
	}
	return SetHardwareAccelWithSeq(m.stateDir, enabled, seq)
}
