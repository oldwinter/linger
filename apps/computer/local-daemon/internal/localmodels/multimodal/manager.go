package multimodal

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	localmodelsmultimodal "github.com/simplexai-labs/linger/localmodels-multimodal"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	defaultManagerStatusTimeout      = 10 * time.Second
	defaultManagerSyncActionTimeout  = 30 * time.Second
	defaultManagerAsyncAckTimeout    = 15 * time.Second
	maxManagerStdoutBytes            = 1 << 20
	maxManagerEventLineBytes         = 256 << 10
	defaultManagerGracefulStopPeriod = 3 * time.Second
)

// ManagerActionError represents a structured refusal or failure from the
// companion multimodal engine/model manager.
type ManagerActionError struct {
	Code    string
	Message string
}

func (e *ManagerActionError) Error() string {
	if e == nil {
		return ""
	}
	if strings.TrimSpace(e.Message) != "" {
		return e.Message
	}
	return e.Code
}

// ManagerPlatform describes host platform capability for local multimodal workloads.
type ManagerPlatform struct {
	OS           string `json:"os"`
	Arch         string `json:"arch"`
	PlatformKey  string `json:"platform_key,omitempty"`
	AppleSilicon bool   `json:"apple_silicon"`
	Supported    bool   `json:"supported"`
}

// ManagerJobInfo describes an active install or download background job.
type ManagerJobInfo struct {
	ID             string `json:"id"`
	Action         string `json:"action"`
	Status         string `json:"status"`
	Phase          string `json:"phase"`
	Message        string `json:"message,omitempty"`
	DoneBytes      int64  `json:"done_bytes,omitempty"`
	TotalBytes     int64  `json:"total_bytes,omitempty"`
	BytesPerSecond int64  `json:"bytes_per_second,omitempty"`
	Source         string `json:"source,omitempty"`
	StartedAt      string `json:"started_at,omitempty"`
}

// ManagerErrorInfo describes a structured terminal failure on an engine or model.
type ManagerErrorInfo struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// ManagedEngineStatus reports the installation and runtime status of one non-LLM engine.
type ManagedEngineStatus struct {
	ID                     string            `json:"id"`
	Name                   string            `json:"name"`
	Modality               string            `json:"modality"`
	State                  string            `json:"state"`
	Origin                 string            `json:"origin"`
	Installed              bool              `json:"installed"`
	Running                bool              `json:"running"`
	Supported              *bool             `json:"supported,omitempty"`
	UnsupportedReason      string            `json:"unsupported_reason,omitempty"`
	SupportedPlatforms     []string          `json:"supported_platforms,omitempty"`
	CanInstall             bool              `json:"can_install"`
	CanUninstall           bool              `json:"can_uninstall"`
	SupportsServiceControl bool              `json:"supports_service_control"`
	BinaryPath             string            `json:"binary_path,omitempty"`
	ManagedBinDir          string            `json:"managed_bin_dir,omitempty"`
	Version                string            `json:"version,omitempty"`
	PackageSpec            string            `json:"package_spec,omitempty"`
	InstallHint            string            `json:"install_hint,omitempty"`
	Description            string            `json:"description,omitempty"`
	Job                    *ManagerJobInfo   `json:"job,omitempty"`
	Error                  *ManagerErrorInfo `json:"error,omitempty"`
}

// ManagedModelStatus reports the download and storage status of one non-LLM model.
type ManagedModelStatus struct {
	ID                     string            `json:"id"`
	Name                   string            `json:"name"`
	Engine                 string            `json:"engine"`
	Modality               string            `json:"modality"`
	Role                   string            `json:"role"`
	License                string            `json:"license"`
	Quantization           string            `json:"quantization"`
	RepoID                 string            `json:"repo_id"`
	UpstreamRepoID         string            `json:"upstream_repo_id,omitempty"`
	ArtifactRepoID         string            `json:"artifact_repo_id,omitempty"`
	ArtifactsCount         int               `json:"artifacts_count,omitempty"`
	Supported              *bool             `json:"supported,omitempty"`
	UnsupportedReason      string            `json:"unsupported_reason,omitempty"`
	SupportedPlatforms     []string          `json:"supported_platforms,omitempty"`
	EstimatedDiskBytes     int64             `json:"estimated_disk_bytes"`
	EstimatedPeakBytes     int64             `json:"estimated_peak_bytes"`
	DiskBytes              int64             `json:"disk_bytes"`
	LocalPath              string            `json:"local_path,omitempty"`
	State                  string            `json:"state"`
	Origin                 string            `json:"origin"`
	Installed              bool              `json:"installed"`
	CanDownload            bool              `json:"can_download"`
	CanRemove              bool              `json:"can_remove"`
	Resident               bool              `json:"resident"`
	SupportsEdit           bool              `json:"supports_edit"`
	RequiresExclusiveLease bool              `json:"requires_exclusive_lease"`
	Description            string            `json:"description,omitempty"`
	Job                    *ManagerJobInfo   `json:"job,omitempty"`
	Error                  *ManagerErrorInfo `json:"error,omitempty"`
}

// ManagerStatus is the JSON document returned by `localmodels_multimodal status --json`.
type ManagerStatus struct {
	Schema        string                `json:"schema"`
	Version       string                `json:"version"`
	ObservedAt    string                `json:"observed_at"`
	Platform      ManagerPlatform       `json:"platform"`
	HardwareAccel *HardwareAccelStatus  `json:"hardware_accel,omitempty"`
	Engines       []ManagedEngineStatus `json:"engines"`
	Models        []ManagedModelStatus  `json:"models"`
	CustomModels  []CustomModelView     `json:"custom_models,omitempty"`
}

// ManagerActionRequest describes one owner-initiated non-LLM engine or model mutation.
type ManagerActionRequest struct {
	TargetType string `json:"target_type"`
	TargetID   string `json:"target_id"`
	Action     string `json:"action"`
}

// ManagerConfig configures the Go wrapper around the embedded companion Python package.
type ManagerConfig struct {
	StateDirectory           string
	BaseDirectory            string
	ToolsDirectory           string
	OMLXModelDir             string
	PythonPath               string
	PythonResolver           func() string
	ModuleDirectory          string
	HomeDirectory            string
	ExtraPathDirs            []string
	Region                   string
	HFEndpoint               string
	AllowUnsupportedPlatform bool
	ActivityLedger           *networkactivity.Ledger
	OnOMLXServiceControl     func(ctx context.Context, action string) error
	OMLXRunningProbe         func() bool
	OnAsyncActionSettled     func(req ManagerActionRequest, err error)
}

type activeChildJob struct {
	reapMu       sync.Mutex
	reaped       bool
	cmd          *exec.Cmd
	req          ManagerActionRequest
	jobID        string
	kind         string
	host         string
	isNetwork    bool
	airgapKilled atomic.Bool
	done         chan struct{}
}

func (j *activeChildJob) signalGroup(sig syscall.Signal) {
	if j == nil {
		return
	}
	j.reapMu.Lock()
	defer j.reapMu.Unlock()
	if j.reaped || j.cmd == nil {
		return
	}
	_ = signalMultimodalGroup(j.cmd, sig)
	_ = process.Signal(j.cmd, sig)
}

func (j *activeChildJob) markReapedAndKillGroup(forceKill bool) {
	if j == nil {
		return
	}
	j.reapMu.Lock()
	if !j.reaped && forceKill && j.cmd != nil {
		_ = signalMultimodalGroup(j.cmd, syscall.SIGKILL)
		_ = process.Signal(j.cmd, syscall.SIGKILL)
	}
	j.reaped = true
	j.reapMu.Unlock()
}

// Manager executes non-LLM multimodal engine and model management commands via
// the companion `localmodels_multimodal` package.
type Manager struct {
	cfg                  ManagerConfig
	stateDir             string
	baseDir              string
	toolsDir             string
	omlxModelDir         string
	extraPathDirs        []string
	pythonPath           string
	configuredModDir     string
	extractOnce          sync.Once
	extractedModuleDir   string
	extractErr           error
	mu                   sync.Mutex
	closed               bool
	airgapGen            uint64
	activeJobs           map[*activeChildJob]struct{}
	unsubAirgap          func()
	onAsyncActionSettled func(req ManagerActionRequest, err error)
}

// SetOnAsyncActionSettled registers a callback fired after any background
// install or download action settles and its disk commit/cleanup finishes.
func (m *Manager) SetOnAsyncActionSettled(fn func(req ManagerActionRequest, err error)) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.onAsyncActionSettled = fn
	m.mu.Unlock()
}

// NewManager constructs a multimodal package manager rooted under cfg.StateDirectory.
func NewManager(cfg ManagerConfig) (*Manager, error) {
	stateDir := strings.TrimSpace(cfg.StateDirectory)
	if stateDir == "" {
		return nil, errors.New("multimodal manager requires state directory")
	}
	cleanState := filepath.Clean(stateDir)
	baseDir := strings.TrimSpace(cfg.BaseDirectory)
	if baseDir == "" {
		baseDir = filepath.Join(cleanState, "local-models", "models")
	} else {
		baseDir = filepath.Clean(baseDir)
	}
	toolsDir := strings.TrimSpace(cfg.ToolsDirectory)
	if toolsDir == "" {
		toolsDir = filepath.Join(cleanState, "local-models", "tools")
	} else {
		toolsDir = filepath.Clean(toolsDir)
	}
	omlxModelDir := strings.TrimSpace(cfg.OMLXModelDir)
	if omlxModelDir == "" {
		omlxModelDir = filepath.Join(cleanState, "local-models", "omlx", "models")
	} else {
		omlxModelDir = filepath.Clean(omlxModelDir)
	}
	mgr := &Manager{
		cfg:                  cfg,
		stateDir:             cleanState,
		baseDir:              baseDir,
		toolsDir:             toolsDir,
		omlxModelDir:         omlxModelDir,
		extraPathDirs:        dedupeCleanDirs(append(append([]string(nil), cfg.ExtraPathDirs...), DefaultUserBinDirs()...)),
		pythonPath:           strings.TrimSpace(cfg.PythonPath),
		configuredModDir:     strings.TrimSpace(cfg.ModuleDirectory),
		activeJobs:           make(map[*activeChildJob]struct{}),
		onAsyncActionSettled: cfg.OnAsyncActionSettled,
	}
	mgr.unsubAirgap = airgap.OnChange(mgr.handleAirgapChange)
	return mgr, nil
}

func (m *Manager) handleAirgapChange(enabled bool) {
	if m == nil || !enabled {
		return
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.airgapGen++
	targets := make([]*activeChildJob, 0, len(m.activeJobs))
	for job := range m.activeJobs {
		if job != nil && job.isNetwork && job.airgapKilled.CompareAndSwap(false, true) {
			targets = append(targets, job)
		}
	}
	m.mu.Unlock()

	for _, job := range targets {
		airgap.RecordBlocked(m.activityLedger(), networkactivity.Scope{}, networkactivity.SourceModel, job.kind, job.host)
		m.mu.Lock()
		hasCmd := job.cmd != nil
		m.mu.Unlock()
		if !hasCmd {
			// Job is still between pre-registration and process.Start;
			// startAsyncAction will immediately kill it on return from Start.
			continue
		}
		job.signalGroup(syscall.SIGTERM)
		go func(j *activeChildJob) {
			select {
			case <-j.done:
				return
			case <-time.After(200 * time.Millisecond):
			}
			j.signalGroup(syscall.SIGKILL)
		}(job)
	}
}

// BaseDirectory returns the root directory where managed multimodal weights live.
func (m *Manager) BaseDirectory() string {
	if m == nil {
		return ""
	}
	return m.baseDir
}

// PrewarmExtracted materializes the embedded localmodels_multimodal Python
// package once during daemon startup so subsequent read-only status and custom
// model list calls perform zero disk writes even on a cold state directory.
func (m *Manager) PrewarmExtracted() error {
	if m == nil {
		return nil
	}
	_, err := m.resolveModuleDir()
	return err
}

// ToolsDirectory returns the root directory where isolated engine venvs live.
func (m *Manager) ToolsDirectory() string {
	if m == nil {
		return ""
	}
	return m.toolsDir
}

// OMLXModelDirectory returns the managed oMLX model directory.
func (m *Manager) OMLXModelDirectory() string {
	if m == nil {
		return ""
	}
	return m.omlxModelDir
}

// ManagedBinDirs returns the isolated bin directories for all supported engines
// so MFluxAdapter, WanVideoAdapter, and oMLX discovery find newly installed
// engines immediately without restarting the Daemon.
func (m *Manager) ManagedBinDirs() []string {
	if m == nil || m.toolsDir == "" {
		return nil
	}
	binSubdir := "bin"
	if runtime.GOOS == "windows" {
		binSubdir = "Scripts"
	}
	dirs := []string{
		filepath.Join(m.toolsDir, "multimodal", "omlx", "venv", binSubdir),
		filepath.Join(m.toolsDir, "multimodal", "mflux", "venv", binSubdir),
		filepath.Join(m.toolsDir, "multimodal", "mlx-video", "venv", binSubdir),
		filepath.Join(m.toolsDir, "multimodal", ONNXEngineID, "venv", binSubdir),
	}
	return append(dirs, audioManagedBinDirs(m.toolsDir, binSubdir)...)
}

func (m *Manager) activityLedger() *networkactivity.Ledger {
	if m != nil && m.cfg.ActivityLedger != nil {
		return m.cfg.ActivityLedger
	}
	return &networkactivity.Device
}

func (m *Manager) findManagedPython() string {
	if m == nil {
		return ""
	}
	if m.cfg.PythonResolver != nil {
		if candidate := strings.TrimSpace(m.cfg.PythonResolver()); candidate != "" && isExecutableFile(candidate) {
			return candidate
		}
	}
	roots := dedupeCleanDirs([]string{
		filepath.Join(m.toolsDir, "python"),
		filepath.Join(m.toolsDir, "localmodels-python"),
		filepath.Join(m.stateDir, "..", "localmodels", "tools", "python"),
		filepath.Join(m.stateDir, "..", "tools", "python"),
	})
	relCandidates := []string{
		filepath.Join("bin", "python3"),
		filepath.Join("bin", "python"),
		"python3",
		"python",
	}
	if runtime.GOOS == "windows" {
		relCandidates = []string{
			"python.exe",
			filepath.Join("Scripts", "python.exe"),
			filepath.Join("bin", "python.exe"),
		}
	}
	for _, root := range roots {
		for _, rel := range relCandidates {
			direct := filepath.Join(root, rel)
			if isExecutableFile(direct) {
				return direct
			}
		}
		entries, err := os.ReadDir(root)
		if err != nil || len(entries) == 0 {
			continue
		}
		names := make([]string, 0, len(entries))
		for _, entry := range entries {
			if entry.IsDir() {
				names = append(names, entry.Name())
			}
		}
		sort.Sort(sort.Reverse(sort.StringSlice(names)))
		for _, name := range names {
			sub := filepath.Join(root, name)
			for _, rel := range relCandidates {
				cand := filepath.Join(sub, rel)
				if isExecutableFile(cand) {
					return cand
				}
			}
		}
	}
	return ""
}

func (m *Manager) resolvePython() (string, error) {
	// Prefer Desktop-managed localmodels-python runtime before falling back to
	// system Python (Route C slimming with zero manual Python environment setup).
	if managed := m.findManagedPython(); managed != "" {
		return managed, nil
	}
	if m.pythonPath != "" {
		if isExecutableFile(m.pythonPath) {
			return m.pythonPath, nil
		}
		if resolved, err := LookPathWithFallback(m.pythonPath, m.extraPathDirs); err == nil {
			return resolved, nil
		}
	}
	for _, candidate := range []string{"python3", "python"} {
		if resolved, err := LookPathWithFallback(candidate, m.extraPathDirs); err == nil {
			return resolved, nil
		}
	}
	return "", &ManagerActionError{
		Code:    "PYTHON_NOT_FOUND",
		Message: "Python 3 is required to manage local multimodal engines and models.",
	}
}

func (m *Manager) resolveModuleDir() (string, error) {
	if m.configuredModDir != "" {
		return m.configuredModDir, nil
	}
	m.extractOnce.Do(func() {
		extracted, err := localmodelsmultimodal.EnsureExtracted(m.stateDir)
		if err != nil {
			m.extractErr = err
			return
		}
		m.extractedModuleDir = extracted
	})
	if m.extractErr != nil {
		return "", m.extractErr
	}
	return m.extractedModuleDir, nil
}

func (m *Manager) commonArgs() []string {
	args := []string{
		"--base-dir", m.baseDir,
		"--state-dir", m.stateDir,
		"--tools-dir", m.toolsDir,
		"--omlx-model-dir", m.omlxModelDir,
	}
	if home := strings.TrimSpace(m.cfg.HomeDirectory); home != "" {
		args = append(args, "--home-dir", home)
	}
	for _, dir := range m.extraPathDirs {
		if strings.TrimSpace(dir) != "" {
			args = append(args, "--extra-path-dir", dir)
		}
	}
	if m.cfg.AllowUnsupportedPlatform {
		args = append(args, "--allow-unsupported-platform")
	}
	return args
}

func randomMultimodalOpID() string {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err == nil {
		return "mm-" + hex.EncodeToString(raw[:])
	}
	return fmt.Sprintf("mm-%d", time.Now().UTC().UnixNano())
}

func randomMultimodalJobID(targetType string) string {
	prefix := "mdl-"
	if targetType == "engine" {
		prefix = "eng-"
	}
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err == nil {
		return prefix + hex.EncodeToString(raw[:])
	}
	return fmt.Sprintf("%s%d", prefix, time.Now().UTC().UnixNano())
}

func isSafeMultimodalJobID(jobID string) bool {
	if len(jobID) < 4 || len(jobID) > 64 {
		return false
	}
	for i := 0; i < len(jobID); i++ {
		ch := jobID[i]
		isAlphaNum := (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')
		if i == 0 && !isAlphaNum {
			return false
		}
		if !isAlphaNum && ch != '-' && ch != '_' {
			return false
		}
	}
	return true
}

func (m *Manager) buildCommand(ctx context.Context, subArgs []string) (*exec.Cmd, error) {
	py, err := m.resolvePython()
	if err != nil {
		return nil, err
	}
	modDir, err := m.resolveModuleDir()
	if err != nil {
		return nil, err
	}
	argv := make([]string, 0, 5+len(subArgs))
	argv = append(argv, "-P", "-s", "-m", "localmodels_multimodal")
	argv = append(argv, subArgs...)
	cmd := exec.CommandContext(ctx, py, argv...)
	cmd.Cancel = func() error { return process.Signal(cmd, syscall.SIGKILL) }
	m.configureCommand(cmd, py, modDir)
	process.Prepare(cmd)
	return cmd, nil
}

func (m *Manager) buildAsyncCommand(subArgs []string) (*exec.Cmd, error) {
	py, err := m.resolvePython()
	if err != nil {
		return nil, err
	}
	modDir, err := m.resolveModuleDir()
	if err != nil {
		return nil, err
	}
	argv := make([]string, 0, 5+len(subArgs))
	argv = append(argv, "-P", "-s", "-m", "localmodels_multimodal")
	argv = append(argv, subArgs...)
	cmd := exec.Command(py, argv...)
	m.configureCommand(cmd, py, modDir)
	process.Prepare(cmd)
	return cmd, nil
}

func (m *Manager) configureCommand(cmd *exec.Cmd, py, modDir string) {
	cmd.Dir = modDir
	extraEnv := []string{
		"PYTHONNOUSERSITE=1",
		"PYTHONDONTWRITEBYTECODE=1",
		"PYTHONUTF8=1",
		"PYTHONIOENCODING=utf-8",
	}
	if region := strings.TrimSpace(m.cfg.Region); region != "" {
		extraEnv = append(extraEnv, "SIMPLEX_REGION="+region)
	}
	for _, key := range []string{
		"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy",
		"SIMPLEX_REGION", "SIMPLEX_REGION_FILE", "UV_DEFAULT_INDEX", "PIP_INDEX_URL",
	} {
		if val := strings.TrimSpace(os.Getenv(key)); val != "" {
			extraEnv = append(extraEnv, key+"="+val)
		}
	}
	env := buildIsolatedCLIEnv(os.Environ(), extraEnv, py, m.extraPathDirs)
	// Append PYTHONPATH explicitly after buildIsolatedCLIEnv (which strips
	// untrusted host PYTHONPATH) pointing strictly at our extracted package dir.
	env = append(
		env,
		"PYTHONPATH="+modDir,
		process.EnvManaged+"=1",
		process.EnvDaemonInstance+"="+process.CurrentDaemonInstanceID(),
		process.EnvDaemonPID+"="+strconv.Itoa(os.Getpid()),
		process.EnvOperationID+"="+randomMultimodalOpID(),
	)
	cmd.Env = env
}

// Status probes all non-LLM multimodal engines and models via the companion package.
func (m *Manager) Status(ctx context.Context) (ManagerStatus, error) {
	if m == nil {
		return ManagerStatus{}, errors.New("multimodal manager is nil")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	callCtx, cancel := context.WithTimeout(ctx, defaultManagerStatusTimeout)
	defer cancel()

	args := append([]string{"status"}, m.commonArgs()...)
	args = append(args, "--json")
	cmd, err := m.buildCommand(callCtx, args)
	if err != nil {
		return ManagerStatus{}, err
	}
	var stdout bytes.Buffer
	var stderr boundedOutputBuffer
	stderr.limit = maxCapturedCLIOutputBytes
	cmd.Stdout = &limitedWriter{buf: &stdout, limit: maxManagerStdoutBytes}
	cmd.Stderr = &stderr

	if err := process.Start(cmd); err != nil {
		return ManagerStatus{}, fmt.Errorf("start multimodal status: %w", err)
	}
	waitErr := process.Wait(cmd)
	process.Release(cmd)
	if waitErr != nil {
		return ManagerStatus{}, fmt.Errorf("multimodal status failed: %s", formatCLIExitError(waitErr, stderr.String()))
	}

	var doc ManagerStatus
	if err := json.Unmarshal(stdout.Bytes(), &doc); err != nil {
		return ManagerStatus{}, fmt.Errorf("decode multimodal status: %w", err)
	}
	if m.cfg.OMLXRunningProbe != nil {
		running := m.cfg.OMLXRunningProbe()
		for i := range doc.Engines {
			if doc.Engines[i].ID == "omlx" {
				doc.Engines[i].Running = running
			}
		}
	}
	return doc, nil
}

// ValidateActionRequest verifies target_type, target_id, and action against the allowlist.
func ValidateActionRequest(req ManagerActionRequest) (ManagerActionRequest, error) {
	norm := ManagerActionRequest{
		TargetType: strings.ToLower(strings.TrimSpace(req.TargetType)),
		TargetID:   strings.TrimSpace(req.TargetID),
		Action:     strings.ToLower(strings.TrimSpace(req.Action)),
	}
	switch norm.TargetType {
	case "engine":
		switch {
		case norm.TargetID == "omlx" ||
			norm.TargetID == "mflux" ||
			norm.TargetID == "mlx-video" ||
			norm.TargetID == ONNXEngineID ||
			IsAudioEngineID(norm.TargetID):
		default:
			return ManagerActionRequest{}, &ManagerActionError{
				Code:    "ENGINE_UNKNOWN",
				Message: fmt.Sprintf("Unsupported multimodal engine: %q", norm.TargetID),
			}
		}
		switch norm.Action {
		case "install", "uninstall", "cancel":
		case "start", "stop":
			if norm.TargetID != "omlx" {
				return ManagerActionRequest{}, &ManagerActionError{
					Code:    "ACTION_UNSUPPORTED",
					Message: fmt.Sprintf("Engine %q runs on demand and does not support %s", norm.TargetID, norm.Action),
				}
			}
		default:
			return ManagerActionRequest{}, &ManagerActionError{
				Code:    "ACTION_UNSUPPORTED",
				Message: fmt.Sprintf("Unsupported engine action: %q", norm.Action),
			}
		}
	case "model":
		switch {
		case norm.TargetID == "qwen3-embedding-0.6b" ||
			norm.TargetID == "qwen3-reranker-0.6b" ||
			norm.TargetID == "flux2-klein-4b" ||
			norm.TargetID == "z-image-turbo" ||
			norm.TargetID == "wan2.1-t2v-1.3b" ||
			norm.TargetID == ONNXModelEmbeddingID ||
			norm.TargetID == ONNXModelRerankerID ||
			norm.TargetID == ONNXModelOCRID ||
			IsAudioModelID(norm.TargetID):
		default:
			return ManagerActionRequest{}, &ManagerActionError{
				Code:    "MODEL_UNKNOWN",
				Message: fmt.Sprintf("Unsupported multimodal model: %q", norm.TargetID),
			}
		}
		switch norm.Action {
		case "download", "remove", "cancel":
		default:
			return ManagerActionRequest{}, &ManagerActionError{
				Code:    "ACTION_UNSUPPORTED",
				Message: fmt.Sprintf("Unsupported model action: %q", norm.Action),
			}
		}
	default:
		return ManagerActionRequest{}, &ManagerActionError{
			Code:    "INVALID_TARGET",
			Message: "target_type must be \"engine\" or \"model\"",
		}
	}
	return norm, nil
}

// Act validates and executes one engine or model management action. Long-running
// actions (`engine install`, `model download`) start in the background and return
// as soon as the companion tool emits its first progress or result event.
func (m *Manager) Act(ctx context.Context, rawReq ManagerActionRequest) (ManagerStatus, error) {
	if m == nil {
		return ManagerStatus{}, &ManagerActionError{
			Code:    "MANAGER_UNAVAILABLE",
			Message: "Multimodal package manager is not configured on this computer.",
		}
	}
	req, err := ValidateActionRequest(rawReq)
	if err != nil {
		return ManagerStatus{}, err
	}
	if ctx == nil {
		ctx = context.Background()
	}

	if req.TargetType == "engine" && (req.Action == "start" || req.Action == "stop") {
		if m.cfg.OnOMLXServiceControl == nil {
			return ManagerStatus{}, &ManagerActionError{
				Code:    "SERVICE_CONTROL_UNAVAILABLE",
				Message: "oMLX lifecycle control is not wired on this computer.",
			}
		}
		if err := m.cfg.OnOMLXServiceControl(ctx, req.Action); err != nil {
			var actionErr *ManagerActionError
			if errors.As(err, &actionErr) {
				return ManagerStatus{}, actionErr
			}
			return ManagerStatus{}, &ManagerActionError{
				Code:    "ENGINE_CONTROL_FAILED",
				Message: err.Error(),
			}
		}
		return m.Status(ctx)
	}

	isAsync := (req.TargetType == "engine" && req.Action == "install") ||
		(req.TargetType == "model" && req.Action == "download")
	if isAsync {
		if airgap.Enabled() {
			kind, host := m.outboundTargetForAction(req)
			airgap.RecordBlocked(m.activityLedger(), networkactivity.Scope{}, networkactivity.SourceModel, kind, host)
			return ManagerStatus{}, &ManagerActionError{
				Code:    airgap.ErrorCodeBlocked,
				Message: "Air-Gapped Mode is active: downloading local engines or models is blocked.",
			}
		}
		if err := m.startAsyncAction(ctx, req); err != nil {
			return ManagerStatus{}, err
		}
		return m.Status(ctx)
	}
	if err := m.runSyncAction(ctx, req); err != nil {
		return ManagerStatus{}, err
	}
	return m.Status(ctx)
}

func (m *Manager) runSyncAction(ctx context.Context, req ManagerActionRequest) error {
	callCtx, cancel := context.WithTimeout(ctx, defaultManagerSyncActionTimeout)
	defer cancel()

	args := []string{req.TargetType, req.Action, req.TargetID}
	args = append(args, m.commonArgs()...)
	args = append(args, "--json")

	cmd, err := m.buildCommand(callCtx, args)
	if err != nil {
		return err
	}
	var stdout bytes.Buffer
	var stderr boundedOutputBuffer
	stderr.limit = maxCapturedCLIOutputBytes
	cmd.Stdout = &limitedWriter{buf: &stdout, limit: maxManagerStdoutBytes}
	cmd.Stderr = &stderr

	if err := process.Start(cmd); err != nil {
		return &ManagerActionError{Code: "SPAWN_FAILED", Message: err.Error()}
	}
	waitErr := process.Wait(cmd)
	process.Release(cmd)

	var resp struct {
		OK      bool   `json:"ok"`
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	if jsonErr := json.Unmarshal(bytes.TrimSpace(stdout.Bytes()), &resp); jsonErr == nil && !resp.OK && resp.Code != "" {
		return &ManagerActionError{Code: resp.Code, Message: resp.Message}
	}
	if waitErr != nil {
		return &ManagerActionError{
			Code:    "ACTION_FAILED",
			Message: formatCLIExitError(waitErr, stderr.String()),
		}
	}
	return nil
}

func (m *Manager) outboundTargetForAction(req ManagerActionRequest) (kind, host string) {
	if req.TargetType == "engine" {
		if req.TargetID == "mlx-video" {
			return "engine_install", "github.com"
		}
		return "engine_install", "pypi.org"
	}
	if raw := strings.TrimSpace(m.cfg.HFEndpoint); raw != "" {
		if parsed, err := url.Parse(raw); err == nil && parsed.Hostname() != "" {
			return "model_download", strings.ToLower(parsed.Hostname())
		}
	}
	switch strings.ToLower(strings.TrimSpace(m.cfg.Region)) {
	case "cn":
		return "model_download", "hf-mirror.com"
	case "modelscope":
		return "model_download", "modelscope.cn"
	default:
		return "model_download", "huggingface.co"
	}
}

func (m *Manager) cleanupStagingForJob(req ManagerActionRequest, jobID string) {
	if m == nil || !isSafeMultimodalJobID(jobID) {
		return
	}
	var parentDir, trustedRoot, prefix string
	switch req.TargetType {
	case "engine":
		parentDir = filepath.Join(m.toolsDir, "multimodal")
		trustedRoot = m.toolsDir
		prefix = "." + req.TargetID + ".tmp-"
	case "model":
		switch req.TargetID {
		case "qwen3-embedding-0.6b":
			parentDir = m.omlxModelDir
			trustedRoot = m.omlxModelDir
			prefix = ".Qwen3-Embedding-0.6B-8bit.tmp-"
		case "qwen3-reranker-0.6b":
			parentDir = m.omlxModelDir
			trustedRoot = m.omlxModelDir
			prefix = ".Qwen3-Reranker-0.6B-4bit.tmp-"
		case "flux2-klein-4b":
			parentDir = filepath.Join(m.baseDir, "multimodal", "mflux")
			trustedRoot = m.baseDir
			prefix = ".flux2-klein-4b.tmp-"
		case "z-image-turbo":
			parentDir = filepath.Join(m.baseDir, "multimodal", "mflux")
			trustedRoot = m.baseDir
			prefix = ".z-image-turbo.tmp-"
		case "wan2.1-t2v-1.3b":
			parentDir = filepath.Join(m.baseDir, "multimodal", "mlx-video")
			trustedRoot = m.baseDir
			prefix = ".Wan2.1-T2V-1.3B.tmp-"
		case ONNXModelEmbeddingID:
			parentDir = filepath.Join(m.baseDir, "multimodal", ONNXEngineID)
			trustedRoot = m.baseDir
			prefix = "." + onnxModelEmbeddingDirName + ".tmp-"
		case ONNXModelRerankerID:
			parentDir = filepath.Join(m.baseDir, "multimodal", ONNXEngineID)
			trustedRoot = m.baseDir
			prefix = "." + onnxModelRerankerDirName + ".tmp-"
		case ONNXModelOCRID:
			parentDir = filepath.Join(m.baseDir, "multimodal", ONNXEngineID)
			trustedRoot = m.baseDir
			prefix = "." + onnxModelOCRDirName + ".tmp-"
		default:
			var ok bool
			parentDir, trustedRoot, prefix, ok = audioModelStagingSpec(m.baseDir, req.TargetID)
			if !ok {
				return
			}
		}
	default:
		return
	}
	if ensureNoSymlinkPath(trustedRoot, parentDir) != nil {
		return
	}
	candidate := filepath.Join(parentDir, prefix+jobID)
	if ensureNoSymlinkPath(trustedRoot, candidate) != nil {
		return
	}
	_ = os.RemoveAll(candidate)
}

func (m *Manager) startAsyncAction(ctx context.Context, req ManagerActionRequest) error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return &ManagerActionError{Code: "MANAGER_CLOSED", Message: "Multimodal manager is shutting down."}
	}
	m.mu.Unlock()

	activityKind, fallbackHost := m.outboundTargetForAction(req)
	if airgap.Enabled() {
		airgap.RecordBlocked(m.activityLedger(), networkactivity.Scope{}, networkactivity.SourceModel, activityKind, fallbackHost)
		return &ManagerActionError{
			Code:    airgap.ErrorCodeBlocked,
			Message: "Air-Gapped Mode is active: downloading local engines or models is blocked.",
		}
	}

	jobID := randomMultimodalJobID(req.TargetType)
	args := []string{req.TargetType, req.Action, req.TargetID}
	args = append(args, m.commonArgs()...)
	args = append(args, "--job-id", jobID)
	if req.TargetType == "model" && req.Action == "download" {
		if region := strings.TrimSpace(m.cfg.Region); region != "" {
			args = append(args, "--region", region)
		}
		if endpoint := strings.TrimSpace(m.cfg.HFEndpoint); endpoint != "" {
			args = append(args, "--hf-endpoint", endpoint)
		}
	}
	args = append(args, "--jsonl")

	// Build command without a context so Go os/exec never sends a root-only
	// SIGKILL ahead of our process-group SIGTERM/SIGKILL sequence.
	cmd, err := m.buildAsyncCommand(args)
	if err != nil {
		return err
	}
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		return &ManagerActionError{Code: "SPAWN_FAILED", Message: err.Error()}
	}
	var stderr boundedOutputBuffer
	stderr.limit = maxCapturedCLIOutputBytes
	cmd.Stderr = &stderr

	// Pre-register the job slot and re-check airgap AFTER PythonResolver/module
	// resolution and strictly BEFORE process.Start so an airgap toggle during
	// resolver startup or right before Start can never spawn an outbound worker.
	job := &activeChildJob{
		req:       req,
		jobID:     jobID,
		kind:      activityKind,
		host:      fallbackHost,
		isNetwork: true,
		done:      make(chan struct{}),
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		close(job.done)
		return &ManagerActionError{Code: "MANAGER_CLOSED", Message: "Multimodal manager is shutting down."}
	}
	if airgap.Enabled() {
		m.mu.Unlock()
		close(job.done)
		airgap.RecordBlocked(m.activityLedger(), networkactivity.Scope{}, networkactivity.SourceModel, activityKind, fallbackHost)
		return &ManagerActionError{
			Code:    airgap.ErrorCodeBlocked,
			Message: "Air-Gapped Mode is active: downloading local engines or models is blocked.",
		}
	}
	startGen := m.airgapGen
	m.activeJobs[job] = struct{}{}
	m.mu.Unlock()

	if err := process.Start(cmd); err != nil {
		m.mu.Lock()
		delete(m.activeJobs, job)
		m.mu.Unlock()
		close(job.done)
		return &ManagerActionError{Code: "SPAWN_FAILED", Message: err.Error()}
	}

	m.mu.Lock()
	job.reapMu.Lock()
	job.cmd = cmd
	job.reapMu.Unlock()
	abortedClosed := m.closed
	abortedAirgap := airgap.Enabled() || job.airgapKilled.Load() || m.airgapGen != startGen
	if abortedClosed || abortedAirgap {
		shouldRecordBlocked := abortedAirgap && job.airgapKilled.CompareAndSwap(false, true)
		m.mu.Unlock()
		if shouldRecordBlocked {
			airgap.RecordBlocked(m.activityLedger(), networkactivity.Scope{}, networkactivity.SourceModel, activityKind, fallbackHost)
		}
		job.markReapedAndKillGroup(true)
		_ = process.Wait(cmd)
		_ = process.WaitEmpty(cmd, 2*time.Second)
		process.Release(cmd)
		m.cleanupStagingForJob(req, job.jobID)
		m.mu.Lock()
		delete(m.activeJobs, job)
		m.mu.Unlock()
		close(job.done)
		if abortedAirgap {
			return &ManagerActionError{
				Code:    airgap.ErrorCodeBlocked,
				Message: "Air-Gapped Mode is active: downloading local engines or models is blocked.",
			}
		}
		return &ManagerActionError{Code: "MANAGER_CLOSED", Message: "Multimodal manager is shutting down."}
	}
	m.mu.Unlock()

	type firstEvent struct {
		event   string
		code    string
		message string
		eof     bool
	}
	ackCh := make(chan firstEvent, 1)

	go func() {
		var settledErr error
		defer func() {
			m.mu.Lock()
			delete(m.activeJobs, job)
			onSettled := m.onAsyncActionSettled
			closed := m.closed
			m.mu.Unlock()
			if onSettled != nil && !closed {
				onSettled(req, settledErr)
			}
			close(job.done)
		}()
		scanner := bufio.NewScanner(stdoutPipe)
		scanner.Buffer(make([]byte, 4096), maxManagerEventLineBytes)
		sentAck := false
		recordedTransfers := false
		var lastDoneBytes int64
		var errorCode string
		for scanner.Scan() {
			line := bytes.TrimSpace(scanner.Bytes())
			if len(line) == 0 {
				continue
			}
			var ev struct {
				Event            string   `json:"event"`
				Code             string   `json:"code"`
				Message          string   `json:"message"`
				SourceHost       string   `json:"source_host"`
				SourceHosts      []string `json:"source_hosts"`
				TransferredBytes int64    `json:"transferred_bytes"`
				DoneBytes        int64    `json:"done_bytes"`
				Estimated        bool     `json:"estimated"`
				Transfers        []struct {
					Host          string `json:"host"`
					BytesReceived int64  `json:"bytes_received"`
					Status        string `json:"status"`
					Estimated     bool   `json:"estimated"`
				} `json:"transfers"`
			}
			if jsonErr := json.Unmarshal(line, &ev); jsonErr == nil {
				if ev.Event == "error" && strings.TrimSpace(ev.Code) != "" {
					errorCode = strings.TrimSpace(ev.Code)
				}
				if ev.Event == "progress" && ev.DoneBytes > lastDoneBytes {
					lastDoneBytes = ev.DoneBytes
				}
				if !sentAck && ev.Event != "transfer_summary" {
					sentAck = true
					ackCh <- firstEvent{event: ev.Event, code: ev.Code, message: ev.Message}
				}
				if len(ev.Transfers) > 0 && !recordedTransfers {
					recordedTransfers = true
					for _, tr := range ev.Transfers {
						host := strings.TrimSpace(tr.Host)
						if host == "" {
							host = fallbackHost
						}
						state := strings.ToLower(strings.TrimSpace(tr.Status))
						switch state {
						case "complete", "failed", "cancelled", "partial":
						case "aborted":
							state = "cancelled"
						default:
							if ev.Event == "result" {
								state = "complete"
							} else {
								state = "failed"
							}
						}
						if job.airgapKilled.Load() && state == "failed" {
							state = "cancelled"
						}
						m.activityLedger().RecordTransfer(
							networkactivity.Scope{},
							networkactivity.SourceModel,
							activityKind,
							host,
							0,
							tr.BytesReceived,
							tr.Estimated,
							state,
						)
					}
				} else if ev.Event == "result" && !recordedTransfers && (ev.TransferredBytes > 0 || strings.TrimSpace(ev.SourceHost) != "") {
					recordedTransfers = true
					host := strings.TrimSpace(ev.SourceHost)
					if host == "" && len(ev.SourceHosts) > 0 {
						host = strings.TrimSpace(ev.SourceHosts[0])
					}
					if host == "" {
						host = fallbackHost
					}
					m.activityLedger().RecordTransfer(
						networkactivity.Scope{},
						networkactivity.SourceModel,
						activityKind,
						host,
						0,
						ev.TransferredBytes,
						ev.Estimated,
						"complete",
					)
				}
			}
		}
		if !sentAck {
			ackCh <- firstEvent{eof: true}
		}
		_, _ = io.Copy(io.Discard, stdoutPipe)
		// Before reaping cmd (while PID/PGID cannot be recycled by the OS),
		// forcibly kill any remaining descendants in the dedicated process group
		// when aborted by airgap or manager shutdown.
		m.mu.Lock()
		managerClosed := m.closed
		m.mu.Unlock()
		job.markReapedAndKillGroup(job.airgapKilled.Load() || managerClosed)
		waitErr := process.Wait(cmd)
		_ = process.Signal(cmd, syscall.SIGKILL)
		_ = process.WaitEmpty(cmd, 2*time.Second)
		process.Release(cmd)

		// Never clean disk when this invocation failed to acquire ownership
		// (JOB_RUNNING), and only ever clean this exact job_id's staging dir.
		if errorCode != "JOB_RUNNING" && (job.airgapKilled.Load() || waitErr != nil) {
			m.cleanupStagingForJob(req, job.jobID)
		}
		if !recordedTransfers && lastDoneBytes > 0 {
			state := "failed"
			if job.airgapKilled.Load() {
				state = "cancelled"
			}
			m.activityLedger().RecordTransfer(
				networkactivity.Scope{},
				networkactivity.SourceModel,
				activityKind,
				fallbackHost,
				0,
				lastDoneBytes,
				true,
				state,
			)
		}
		if waitErr != nil {
			settledErr = waitErr
			slog.Debug("local_media.multimodal_job_exited", "target_type", req.TargetType, "target_id", req.TargetID, "action", req.Action, "error", waitErr)
		} else if errorCode != "" {
			settledErr = &ManagerActionError{Code: errorCode}
		}
	}()

	ackTimer := time.NewTimer(defaultManagerAsyncAckTimeout)
	defer ackTimer.Stop()

	select {
	case ev := <-ackCh:
		if ev.eof {
			if job.airgapKilled.Load() {
				return &ManagerActionError{
					Code:    airgap.ErrorCodeBlocked,
					Message: "Air-Gapped Mode was enabled while downloading; transfer aborted.",
				}
			}
			msg := strings.TrimSpace(stderr.String())
			if msg == "" {
				msg = "Multimodal worker exited before reporting status."
			}
			return &ManagerActionError{Code: "ACTION_FAILED", Message: msg}
		}
		if ev.event == "error" {
			if job.airgapKilled.Load() {
				return &ManagerActionError{
					Code:    airgap.ErrorCodeBlocked,
					Message: "Air-Gapped Mode was enabled while downloading; transfer aborted.",
				}
			}
			code := strings.TrimSpace(ev.code)
			if code == "" {
				code = "ACTION_FAILED"
			}
			return &ManagerActionError{Code: code, Message: ev.message}
		}
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-ackTimer.C:
		// Worker is running in background (e.g. slow venv creation); let status polling observe it.
		return nil
	}
}

// Close terminates any active background install/download subprocesses launched by this Manager.
func (m *Manager) Close(ctx context.Context) error {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	m.closed = true
	unsub := m.unsubAirgap
	m.unsubAirgap = nil
	children := make([]*activeChildJob, 0, len(m.activeJobs))
	for job := range m.activeJobs {
		children = append(children, job)
	}
	m.mu.Unlock()

	if unsub != nil {
		unsub()
	}

	for _, job := range children {
		job.signalGroup(syscall.SIGTERM)
	}
	deadline := time.Now().Add(defaultManagerGracefulStopPeriod)
	if ctx != nil {
		if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
			deadline = d
		}
	}
	for time.Now().Before(deadline) {
		m.mu.Lock()
		remaining := len(m.activeJobs)
		m.mu.Unlock()
		if remaining == 0 {
			return nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	m.mu.Lock()
	remainingJobs := make([]*activeChildJob, 0, len(m.activeJobs))
	for job := range m.activeJobs {
		remainingJobs = append(remainingJobs, job)
	}
	m.mu.Unlock()
	for _, job := range remainingJobs {
		job.signalGroup(syscall.SIGKILL)
	}
	return nil
}

type limitedWriter struct {
	buf   *bytes.Buffer
	limit int
}

func (w *limitedWriter) Write(p []byte) (int, error) {
	rem := w.limit - w.buf.Len()
	if rem > 0 {
		if len(p) <= rem {
			_, _ = w.buf.Write(p)
		} else {
			_, _ = w.buf.Write(p[:rem])
		}
	}
	return len(p), nil
}
