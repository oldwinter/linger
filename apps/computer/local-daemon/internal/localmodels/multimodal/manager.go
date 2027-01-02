package multimodal

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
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
	ID                        string            `json:"id"`
	Name                      string            `json:"name"`
	Engine                    string            `json:"engine"`
	Modality                  string            `json:"modality"`
	Role                      string            `json:"role"`
	License                   string            `json:"license"`
	Quantization              string            `json:"quantization"`
	RepoID                    string            `json:"repo_id"`
	UpstreamRepoID            string            `json:"upstream_repo_id,omitempty"`
	ArtifactRepoID            string            `json:"artifact_repo_id,omitempty"`
	ArtifactsCount            int               `json:"artifacts_count,omitempty"`
	Supported                 *bool             `json:"supported,omitempty"`
	UnsupportedReason         string            `json:"unsupported_reason,omitempty"`
	SupportedPlatforms        []string          `json:"supported_platforms,omitempty"`
	EstimatedDiskBytes        int64             `json:"estimated_disk_bytes"`
	EstimatedPeakBytes        int64             `json:"estimated_peak_bytes"`
	DiskBytes                 int64             `json:"disk_bytes"`
	LocalPath                 string            `json:"local_path,omitempty"`
	State                     string            `json:"state"`
	Origin                    string            `json:"origin"`
	Installed                 bool              `json:"installed"`
	CanDownload               bool              `json:"can_download"`
	CanRemove                 bool              `json:"can_remove"`
	Resident                  bool              `json:"resident"`
	SupportsEdit              bool              `json:"supports_edit"`
	RequiresExclusiveLease    bool              `json:"requires_exclusive_lease"`
	PrequantQuantBits         int               `json:"prequant_quant_bits,omitempty"`
	RecommendedQuantBits      int               `json:"recommended_quant_bits,omitempty"`
	PrequantRepo              string            `json:"prequant_repo,omitempty"`
	SupportsSmallTextEncoder  bool              `json:"supports_small_text_encoder,omitempty"`
	SmallTextEncoderActive    bool              `json:"small_text_encoder_active,omitempty"`
	SmallTextEncoderSavingsGB float64           `json:"small_text_encoder_savings_gb,omitempty"`
	DefaultSteps              int               `json:"default_steps,omitempty"`
	NoVAE                     bool              `json:"no_vae,omitempty"`
	OfflineCacheReady         *bool             `json:"offline_cache_ready,omitempty"`
	CachePreflightSource      string            `json:"cache_preflight_source,omitempty"`
	Description               string            `json:"description,omitempty"`
	Job                       *ManagerJobInfo   `json:"job,omitempty"`
	Error                     *ManagerErrorInfo `json:"error,omitempty"`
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
	reapMu        sync.Mutex
	cmd           *exec.Cmd
	waitEntered   bool
	released      bool
	targetKey     string
	req           ManagerActionRequest
	jobID         string
	kind          string
	host          string
	isNetwork     bool
	airgapKilled  atomic.Bool
	ctxCancelled  atomic.Bool
	lastDoneBytes atomic.Int64
	done          chan struct{}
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
	extractMu            sync.Mutex
	extractedModuleDir   string
	mu                   sync.Mutex
	closed               bool
	closeCh              chan struct{}
	syncInFlight         int
	syncZeroCh           chan struct{}
	airgapGen            uint64
	activeJobs           map[*activeChildJob]struct{}
	inFlightTargets      map[string]*activeChildJob
	customSem            chan struct{}
	unsubAirgap          func()
	onAsyncActionSettled func(req ManagerActionRequest, err error)
	safeMemoryBudgetFn   func() uint64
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
	for _, p := range []string{
		cfg.StateDirectory,
		cfg.BaseDirectory,
		cfg.ToolsDirectory,
		cfg.OMLXModelDir,
		cfg.PythonPath,
		cfg.ModuleDirectory,
		cfg.HomeDirectory,
	} {
		if strings.ContainsRune(p, 0) {
			return nil, errors.New("multimodal manager path configuration contains NUL byte")
		}
	}
	cleanState := filepath.Clean(stateDir)
	if cleanState == "." {
		return nil, errors.New("multimodal manager requires explicit state directory")
	}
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
		closeCh:              make(chan struct{}),
		activeJobs:           make(map[*activeChildJob]struct{}),
		inFlightTargets:      make(map[string]*activeChildJob),
		customSem:            make(chan struct{}, 1),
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
		job.reapMu.Lock()
		hasCmd := job.cmd != nil
		job.reapMu.Unlock()
		if !hasCmd {
			// Job is still between pre-registration and process.Start;
			// its launcher immediately kills it on return from Start.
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
	m.extractMu.Lock()
	defer m.extractMu.Unlock()
	if m.extractedModuleDir != "" {
		mainPy := filepath.Join(m.extractedModuleDir, "localmodels_multimodal", "__main__.py")
		if info, err := os.Stat(mainPy); err == nil && !info.IsDir() {
			return m.extractedModuleDir, nil
		}
		m.extractedModuleDir = ""
	}
	extracted, err := localmodelsmultimodal.EnsureExtracted(m.stateDir)
	if err != nil {
		return "", err
	}
	m.extractedModuleDir = extracted
	return extracted, nil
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

func (m *Manager) buildCommand(_ context.Context, subArgs []string) (*exec.Cmd, error) {
	return m.buildAsyncCommand(subArgs)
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
	cmd.WaitDelay = defaultManagerPipeDrainTimeout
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
	for _, key := range []string{
		"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy",
		"SIMPLEX_REGION", "SIMPLEX_REGION_FILE", "UV_DEFAULT_INDEX", "PIP_INDEX_URL",
	} {
		if val := strings.TrimSpace(os.Getenv(key)); val != "" {
			extraEnv = append(extraEnv, key+"="+val)
		}
	}
	// Explicit ManagerConfig.Region takes precedence over inherited host SIMPLEX_REGION.
	if region := strings.TrimSpace(m.cfg.Region); region != "" {
		extraEnv = append(extraEnv, "SIMPLEX_REGION="+region)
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
	args := append([]string{"status"}, m.commonArgs()...)
	args = append(args, "--json")

	res, err := m.runManagedSyncCommand(ctx, defaultManagerStatusTimeout, args)
	if err != nil {
		return ManagerStatus{}, err
	}
	if res.runErr != nil {
		return ManagerStatus{}, fmt.Errorf("multimodal status failed: %s", formatCLIExitError(res.runErr, res.stderr))
	}
	if res.truncated {
		return ManagerStatus{}, fmt.Errorf("multimodal status response exceeded %d byte limit", maxManagerStdoutBytes)
	}
	if len(res.stdout) < 2 || res.stdout[0] != '{' {
		return ManagerStatus{}, errors.New("decode multimodal status: invalid or empty JSON object")
	}
	var errEnv struct {
		OK      *bool  `json:"ok"`
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	if json.Unmarshal(res.stdout, &errEnv) == nil && errEnv.OK != nil && !*errEnv.OK {
		code := strings.TrimSpace(errEnv.Code)
		if code == "" {
			code = "ACTION_FAILED"
		}
		return ManagerStatus{}, &ManagerActionError{Code: code, Message: errEnv.Message}
	}

	var doc ManagerStatus
	if err := json.Unmarshal(res.stdout, &doc); err != nil {
		return ManagerStatus{}, fmt.Errorf("decode multimodal status: %w", err)
	}
	if strings.TrimSpace(doc.Schema) == "" && doc.Engines == nil && doc.Models == nil {
		return ManagerStatus{}, errors.New("decode multimodal status: missing status fields")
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
		ctrlCtx, release, beginErr := m.beginSyncCall(ctx, 0)
		if beginErr != nil {
			return ManagerStatus{}, beginErr
		}
		if m.cfg.OnOMLXServiceControl == nil {
			release()
			return ManagerStatus{}, &ManagerActionError{
				Code:    "SERVICE_CONTROL_UNAVAILABLE",
				Message: "oMLX lifecycle control is not wired on this computer.",
			}
		}
		ctrlErr := m.cfg.OnOMLXServiceControl(ctrlCtx, req.Action)
		release()
		if ctrlErr != nil {
			if m.isClosed() {
				return ManagerStatus{}, errManagerClosed()
			}
			var actionErr *ManagerActionError
			if errors.As(ctrlErr, &actionErr) {
				return ManagerStatus{}, actionErr
			}
			return ManagerStatus{}, &ManagerActionError{
				Code:    "ENGINE_CONTROL_FAILED",
				Message: ctrlErr.Error(),
			}
		}
		return m.Status(ctx)
	}

	isAsync := (req.TargetType == "engine" && req.Action == "install") ||
		(req.TargetType == "model" && req.Action == "download")
	if isAsync {
		if err := ctx.Err(); err != nil {
			return ManagerStatus{}, err
		}
		if m.isClosed() {
			return ManagerStatus{}, errManagerClosed()
		}
		if req.TargetType == "model" {
			if _, _, epErr := validateManagerHFEndpoint(m.cfg.HFEndpoint); epErr != nil {
				return ManagerStatus{}, epErr
			}
		}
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
	targetKey := req.TargetType + ":" + req.TargetID
	if req.Action != "cancel" && m.hasInFlightTarget(targetKey) {
		return &ManagerActionError{
			Code:    "JOB_RUNNING",
			Message: fmt.Sprintf("%s %q already has an active operation.", req.TargetType, req.TargetID),
		}
	}

	args := []string{req.TargetType, req.Action, req.TargetID}
	args = append(args, m.commonArgs()...)
	args = append(args, "--json")

	res, err := m.runManagedSyncCommand(ctx, defaultManagerSyncActionTimeout, args)
	if err != nil {
		return err
	}
	if res.truncated {
		return &ManagerActionError{
			Code:    "OUTPUT_TOO_LARGE",
			Message: "Multimodal action response exceeded maximum size limit.",
		}
	}
	var resp struct {
		OK      bool   `json:"ok"`
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	parsedOK := len(res.stdout) >= 2 && res.stdout[0] == '{' && json.Unmarshal(res.stdout, &resp) == nil
	if parsedOK && !resp.OK {
		code := strings.TrimSpace(resp.Code)
		if code == "" {
			code = "ACTION_FAILED"
		}
		msg := strings.TrimSpace(resp.Message)
		if msg == "" {
			msg = "Multimodal action reported ok=false."
		}
		return &ManagerActionError{Code: code, Message: msg}
	}
	if res.runErr != nil {
		return &ManagerActionError{
			Code:    "ACTION_FAILED",
			Message: formatCLIExitError(res.runErr, res.stderr),
		}
	}
	if !parsedOK {
		return &ManagerActionError{
			Code:    "ACTION_FAILED",
			Message: "Unexpected multimodal action response.",
		}
	}
	if req.Action == "cancel" {
		m.abortTargetJobAndWait(targetKey)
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
	if _, epHost, err := validateManagerHFEndpoint(m.cfg.HFEndpoint); err == nil && epHost != "" {
		return "model_download", epHost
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
	_ = removeAllWithPlatformRetry(candidate)
}

func (m *Manager) startAsyncAction(ctx context.Context, req ManagerActionRequest) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	var cleanedEndpoint string
	if req.TargetType == "model" {
		ep, _, epErr := validateManagerHFEndpoint(m.cfg.HFEndpoint)
		if epErr != nil {
			return epErr
		}
		cleanedEndpoint = ep
	}

	activityKind, fallbackHost := m.outboundTargetForAction(req)
	jobID := randomMultimodalJobID(req.TargetType)
	targetKey := req.TargetType + ":" + req.TargetID
	job := &activeChildJob{
		targetKey: targetKey,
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
		return errManagerClosed()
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
	if m.inFlightTargets[targetKey] != nil {
		m.mu.Unlock()
		close(job.done)
		return &ManagerActionError{
			Code:    "JOB_RUNNING",
			Message: fmt.Sprintf("%s %q already has an active operation.", req.TargetType, req.TargetID),
		}
	}
	startGen := m.airgapGen
	m.inFlightTargets[targetKey] = job
	m.activeJobs[job] = struct{}{}
	m.mu.Unlock()

	releasePreStart := func() {
		m.unregisterJob(job)
		close(job.done)
	}

	args := []string{req.TargetType, req.Action, req.TargetID}
	args = append(args, m.commonArgs()...)
	args = append(args, "--job-id", jobID)
	if req.TargetType == "model" && req.Action == "download" {
		if region := strings.TrimSpace(m.cfg.Region); region != "" {
			args = append(args, "--region", region)
		}
		if cleanedEndpoint != "" {
			args = append(args, "--hf-endpoint", cleanedEndpoint)
		}
	}
	args = append(args, "--jsonl")

	cmd, err := m.buildAsyncCommand(args)
	if err != nil {
		releasePreStart()
		return err
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		releasePreStart()
		return ctxErr
	}
	m.mu.Lock()
	preStartClosed := m.closed
	preStartAirgap := airgap.Enabled() || job.airgapKilled.Load() || m.airgapGen != startGen
	shouldRecordPreStart := preStartAirgap && job.airgapKilled.CompareAndSwap(false, true)
	m.mu.Unlock()
	if preStartClosed || preStartAirgap {
		if shouldRecordPreStart {
			airgap.RecordBlocked(m.activityLedger(), networkactivity.Scope{}, networkactivity.SourceModel, activityKind, fallbackHost)
		}
		releasePreStart()
		if preStartAirgap {
			return &ManagerActionError{
				Code:    airgap.ErrorCodeBlocked,
				Message: "Air-Gapped Mode is active: downloading local engines or models is blocked.",
			}
		}
		return errManagerClosed()
	}

	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		releasePreStart()
		return &ManagerActionError{Code: "SPAWN_FAILED", Message: err.Error()}
	}
	var stderr boundedOutputBuffer
	stderr.limit = maxCapturedCLIOutputBytes
	cmd.Stderr = &stderr

	if err := process.Start(cmd); err != nil {
		releasePreStart()
		return &ManagerActionError{Code: "SPAWN_FAILED", Message: err.Error()}
	}

	m.mu.Lock()
	job.reapMu.Lock()
	job.cmd = cmd
	job.reapMu.Unlock()
	abortedClosed := m.closed
	abortedAirgap := airgap.Enabled() || job.airgapKilled.Load() || m.airgapGen != startGen
	abortedCtx := ctx.Err() != nil
	if abortedClosed || abortedAirgap || abortedCtx {
		shouldRecordBlocked := abortedAirgap && job.airgapKilled.CompareAndSwap(false, true)
		m.mu.Unlock()
		if shouldRecordBlocked {
			airgap.RecordBlocked(m.activityLedger(), networkactivity.Scope{}, networkactivity.SourceModel, activityKind, fallbackHost)
		}
		_ = stdoutPipe.Close()
		job.enterWait(true)
		_ = process.Wait(cmd)
		job.finishWaitAndReap(true)
		m.cleanupStagingForJob(req, job.jobID)
		releasePreStart()
		if abortedAirgap {
			return &ManagerActionError{
				Code:    airgap.ErrorCodeBlocked,
				Message: "Air-Gapped Mode is active: downloading local engines or models is blocked.",
			}
		}
		if abortedClosed {
			return errManagerClosed()
		}
		return ctx.Err()
	}
	m.mu.Unlock()

	ackCh := make(chan asyncFirstAck, 1)
	go m.watchAsyncJobStream(
		job,
		cmd,
		stdoutPipe,
		req.TargetID,
		ackCh,
		func(_, jid string) { m.cleanupStagingForJob(req, jid) },
		"local_media.multimodal_job_exited",
	)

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
			if m.isClosed() {
				return errManagerClosed()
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
		m.abortAsyncJobAndWait(job)
		return ctx.Err()
	case <-m.closeCh:
		m.abortAsyncJobAndWait(job)
		return errManagerClosed()
	case <-ackTimer.C:
		// Worker is running in background (e.g. slow venv creation); let status polling observe it.
		return nil
	}
}

// Close terminates any active background or synchronous subprocesses launched by this Manager.
func (m *Manager) Close(ctx context.Context) error {
	if m == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	m.mu.Lock()
	if !m.closed {
		m.closed = true
		close(m.closeCh)
	}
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

	allAsyncDone := make(chan struct{})
	go func() {
		for _, job := range children {
			<-job.done
		}
		for {
			m.mu.Lock()
			var next *activeChildJob
			for job := range m.activeJobs {
				next = job
				break
			}
			m.mu.Unlock()
			if next == nil {
				close(allAsyncDone)
				return
			}
			<-next.done
		}
	}()

	grace := defaultManagerGracefulStopPeriod
	if d, ok := ctx.Deadline(); ok {
		if rem := time.Until(d); rem < grace {
			grace = max(rem, 0)
		}
	}
	graceTimer := time.NewTimer(grace)
	defer graceTimer.Stop()

	select {
	case <-allAsyncDone:
	case <-ctx.Done():
		m.killRemainingActiveJobs()
		m.waitChannelBounded(allAsyncDone, defaultManagerPostKillWaitBudget)
	case <-graceTimer.C:
		m.killRemainingActiveJobs()
		m.waitChannelBounded(allAsyncDone, defaultManagerPostKillWaitBudget)
	}

	m.waitSyncInFlightBounded(defaultManagerPostKillWaitBudget)
	return nil
}

type limitedWriter struct {
	buf       *bytes.Buffer
	limit     int
	truncated bool
}

func (w *limitedWriter) Write(p []byte) (int, error) {
	rem := w.limit - w.buf.Len()
	if rem > 0 {
		if len(p) <= rem {
			_, _ = w.buf.Write(p)
		} else {
			_, _ = w.buf.Write(p[:rem])
			w.truncated = true
		}
	} else if len(p) > 0 {
		w.truncated = true
	}
	return len(p), nil
}
