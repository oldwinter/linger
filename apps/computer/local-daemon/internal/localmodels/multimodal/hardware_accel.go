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
	UpdatedAt          string   `json:"updated_at,omitempty"`
}

type hardwareAccelDiskRecord struct {
	Version   int    `json:"version"`
	Enabled   bool   `json:"enabled"`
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
	return setHardwareAccelForHost(stateDir, enabled, runtime.GOOS, runtime.GOARCH, detectNvidiaGPU, time.Now)
}

func getHardwareAccelForHost(
	stateDir string,
	goos, goarch string,
	hasNvidia func() bool,
) HardwareAccelStatus {
	hardwareAccelMu.Lock()
	rec := readHardwareAccelRecordLocked(HardwareAccelFilePath(stateDir))
	hardwareAccelMu.Unlock()
	return buildHardwareAccelStatus(rec, goos, goarch, hasNvidia)
}

func setHardwareAccelForHost(
	stateDir string,
	enabled bool,
	goos, goarch string,
	hasNvidia func() bool,
	nowFn func() time.Time,
) (HardwareAccelStatus, error) {
	if nowFn == nil {
		nowFn = time.Now
	}
	rec := hardwareAccelDiskRecord{
		Version:   hardwareAccelSchemaVer,
		Enabled:   enabled,
		UpdatedAt: nowFn().UTC().Format(time.RFC3339),
	}
	path := HardwareAccelFilePath(stateDir)
	if path != "" {
		hardwareAccelMu.Lock()
		err := writeHardwareAccelRecordLocked(path, rec)
		hardwareAccelMu.Unlock()
		if err != nil {
			return HardwareAccelStatus{}, err
		}
	}
	return buildHardwareAccelStatus(rec, goos, goarch, hasNvidia), nil
}

func readHardwareAccelRecordLocked(path string) hardwareAccelDiskRecord {
	def := hardwareAccelDiskRecord{
		Version: hardwareAccelSchemaVer,
		Enabled: true,
	}
	if path == "" {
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
		UpdatedAt string `json:"updated_at"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil || parsed.Enabled == nil {
		return def
	}
	ver := parsed.Version
	if ver <= 0 {
		ver = hardwareAccelSchemaVer
	}
	return hardwareAccelDiskRecord{
		Version:   ver,
		Enabled:   *parsed.Enabled,
		UpdatedAt: strings.TrimSpace(parsed.UpdatedAt),
	}
}

func writeHardwareAccelRecordLocked(path string, rec hardwareAccelDiskRecord) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create hardware accel dir: %w", err)
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(dir, 0o700)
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
	return HardwareAccelStatus{
		Enabled:            rec.Enabled,
		DetectedBackend:    detected,
		EffectiveBackend:   effective,
		AvailableProviders: providers,
		DeviceLabel:        label,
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
	if m == nil {
		return SetHardwareAccel("", enabled)
	}
	return SetHardwareAccel(m.stateDir, enabled)
}
