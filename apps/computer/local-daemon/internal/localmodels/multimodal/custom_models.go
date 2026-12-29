package multimodal

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	defaultCustomProbeTimeout  = 20 * time.Second
	defaultCustomImportTimeout = 20 * time.Second
	maxCustomProbeLineBytes    = 1 << 20
)

var (
	customModelIDPattern = regexp.MustCompile(`^custom-[a-z0-9][a-z0-9._-]{1,62}$`)
	customRepoIDPattern  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,95}/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
)

// CustomModelView describes one user-registered custom model (either remotely
// installed from HuggingFace/ModelScope or read-only imported from a local dir).
type CustomModelView struct {
	ID                   string            `json:"id"`
	Name                 string            `json:"name"`
	Origin               string            `json:"origin"`
	Category             string            `json:"category"`
	Format               string            `json:"format"`
	Engine               string            `json:"engine"`
	Source               string            `json:"source,omitempty"`
	RepoID               string            `json:"repo_id,omitempty"`
	LocalPath            string            `json:"local_path,omitempty"`
	DiskBytes            int64             `json:"disk_bytes"`
	EstimatedDiskBytes   int64             `json:"estimated_disk_bytes"`
	EstimatedPeakBytes   int64             `json:"estimated_peak_bytes,omitempty"`
	FileCount            int               `json:"file_count,omitempty"`
	State                string            `json:"state"`
	Installed            bool              `json:"installed"`
	CanRemove            bool              `json:"can_remove"`
	DeletesFilesOnRemove bool              `json:"deletes_files_on_remove"`
	CreatedAt            string            `json:"created_at,omitempty"`
	Job                  *ManagerJobInfo   `json:"job,omitempty"`
	Error                *ManagerErrorInfo `json:"error,omitempty"`
}

// CustomModelProbeRequest requests format/size/engine detection of a remote repo.
type CustomModelProbeRequest struct {
	RepoID string `json:"repo_id"`
	Source string `json:"source,omitempty"`
}

// CustomModelProbeResult describes detected weights, format, category, engine,
// disk size, and memory fit for a remote HF/ModelScope repository.
type CustomModelProbeResult struct {
	RepoID             string   `json:"repo_id"`
	Source             string   `json:"source"`
	SourceHost         string   `json:"source_host,omitempty"`
	SuggestedID        string   `json:"suggested_id"`
	SuggestedName      string   `json:"suggested_name"`
	DetectedFormat     string   `json:"detected_format"`
	SuggestedCategory  string   `json:"suggested_category"`
	SuggestedEngine    string   `json:"suggested_engine"`
	EstimatedDiskBytes int64    `json:"estimated_disk_bytes"`
	EstimatedPeakBytes int64    `json:"estimated_peak_bytes"`
	FileCount          int      `json:"file_count"`
	WeightFileCount    int      `json:"weight_file_count"`
	HasWeights         bool     `json:"has_weights"`
	SampleFiles        []string `json:"sample_files,omitempty"`
	Fit                string   `json:"fit,omitempty"`
}

// CustomModelInstallRequest installs a remote HF/ModelScope repo or imports an
// existing local weights directory in read-only reference mode.
type CustomModelInstallRequest struct {
	Mode        string `json:"mode"`
	RepoID      string `json:"repo_id,omitempty"`
	Source      string `json:"source,omitempty"`
	LocalPath   string `json:"local_path,omitempty"`
	Category    string `json:"category,omitempty"`
	Name        string `json:"name,omitempty"`
	ModelID     string `json:"model_id,omitempty"`
	OperationID string `json:"operation_id,omitempty"`
}

// CustomModelRemoveRequest unregisters (or cancels) a custom model entry.
// Callers should send explicit mode ("cancel" | "remove") and/or cancel_only.
// Unknown or conflicting mode fields fail closed and never default to deletion.
type CustomModelRemoveRequest struct {
	ModelID     string `json:"model_id"`
	Mode        string `json:"mode,omitempty"`
	CancelOnly  bool   `json:"cancel_only,omitempty"`
	Cancel      bool   `json:"cancel,omitempty"`
	OperationID string `json:"operation_id,omitempty"`
}

// CustomModelRemoveResult reports the outcome of removing or cancelling a custom model.
type CustomModelRemoveResult struct {
	ID               string `json:"id"`
	Origin           string `json:"origin"`
	Removed          bool   `json:"removed"`
	DeletedFiles     bool   `json:"deleted_files"`
	Cancelled        bool   `json:"cancelled,omitempty"`
	AlreadyInstalled bool   `json:"already_installed,omitempty"`
}

// ValidateCustomModelID checks custom-* ID syntax and protects built-in models.
func ValidateCustomModelID(raw string) (string, error) {
	cleaned := strings.TrimSpace(raw)
	if isBuiltinMultimodalID(cleaned) {
		return "", &ManagerActionError{
			Code:    "BUILTIN_MODEL_PROTECTED",
			Message: fmt.Sprintf("Built-in model or engine %q cannot be modified via custom registry.", cleaned),
		}
	}
	if cleaned == "" || strings.Contains(cleaned, "..") || !customModelIDPattern.MatchString(cleaned) {
		return "", &ManagerActionError{
			Code:    "INVALID_CUSTOM_MODEL_ID",
			Message: "Custom model ID must match ^custom-[a-z0-9][a-z0-9._-]{1,62}$.",
		}
	}
	return cleaned, nil
}

// ValidateCustomRepoID checks strict owner/name repo format without URLs or credentials.
func ValidateCustomRepoID(raw string) (string, error) {
	cleaned := strings.TrimSpace(raw)
	if cleaned == "" {
		return "", &ManagerActionError{Code: "INVALID_REPO_ID", Message: "Repository ID is required (owner/name)."}
	}
	for i := 0; i < len(cleaned); i++ {
		if cleaned[i] <= 0x20 || cleaned[i] == 0x7f {
			return "", &ManagerActionError{Code: "INVALID_REPO_ID", Message: "Repository ID contains invalid characters."}
		}
	}
	if strings.Contains(cleaned, "://") ||
		strings.ContainsAny(cleaned, `@\?#`) ||
		strings.Contains(cleaned, "..") ||
		!customRepoIDPattern.MatchString(cleaned) {
		return "", &ManagerActionError{Code: "INVALID_REPO_ID", Message: "Repository ID must be in safe owner/name format."}
	}
	owner, name, ok := strings.Cut(cleaned, "/")
	if !ok || owner == "." || owner == ".." || name == "." || name == ".." {
		return "", &ManagerActionError{Code: "INVALID_REPO_ID", Message: "Repository ID contains invalid path segment."}
	}
	return cleaned, nil
}

// ValidateCustomCategory checks optional modality category values.
func ValidateCustomCategory(raw string) (string, error) {
	cleaned := strings.ToLower(strings.TrimSpace(raw))
	if cleaned == "" {
		return "", nil
	}
	switch cleaned {
	case "llm", "vlm", "embedding", "reranker", "asr", "tts", "ocr", "image", "video", "other":
		return cleaned, nil
	default:
		return "", &ManagerActionError{
			Code:    "INVALID_CATEGORY",
			Message: fmt.Sprintf("Unsupported custom model category: %q", cleaned),
		}
	}
}

// ValidateCustomSource checks huggingface | modelscope | auto source selector.
func ValidateCustomSource(raw string) (string, error) {
	cleaned := strings.ToLower(strings.TrimSpace(raw))
	if cleaned == "" {
		return "auto", nil
	}
	switch cleaned {
	case "huggingface", "modelscope", "auto":
		return cleaned, nil
	default:
		return "", &ManagerActionError{
			Code:    "INVALID_SOURCE",
			Message: fmt.Sprintf("Unsupported repository source: %q", cleaned),
		}
	}
}

func isBuiltinMultimodalID(id string) bool {
	switch id {
	case "omlx", "mflux", "mlx-video", ONNXEngineID,
		"qwen3-embedding-0.6b", "qwen3-reranker-0.6b",
		"flux2-klein-4b", "z-image-turbo", "wan2.1-t2v-1.3b",
		ONNXModelEmbeddingID, ONNXModelRerankerID, ONNXModelOCRID:
		return true
	default:
		return IsAudioEngineID(id) || IsAudioModelID(id)
	}
}

func (m *Manager) outboundHostForCustomSource(source string) string {
	if _, epHost, err := validateManagerHFEndpoint(m.cfg.HFEndpoint); err == nil && epHost != "" {
		return epHost
	}
	switch strings.ToLower(strings.TrimSpace(source)) {
	case "modelscope":
		return "modelscope.cn"
	case "huggingface":
		if strings.EqualFold(strings.TrimSpace(m.cfg.Region), "cn") {
			return "hf-mirror.com"
		}
		return "huggingface.co"
	default:
		switch strings.ToLower(strings.TrimSpace(m.cfg.Region)) {
		case "cn":
			return "hf-mirror.com"
		case "modelscope":
			return "modelscope.cn"
		default:
			return "huggingface.co"
		}
	}
}

// ListCustomModels reads custom-models.json without writing anything to disk.
func (m *Manager) ListCustomModels(ctx context.Context) ([]CustomModelView, error) {
	if m == nil {
		return nil, &ManagerActionError{
			Code:    "MANAGER_UNAVAILABLE",
			Message: "Multimodal package manager is not configured on this computer.",
		}
	}
	args := append([]string{"custom", "list"}, m.commonArgs()...)
	args = append(args, "--json")

	res, err := m.runManagedSyncCommand(ctx, defaultManagerStatusTimeout, args)
	if err != nil {
		return nil, err
	}
	if res.truncated {
		return nil, &ManagerActionError{
			Code:    "OUTPUT_TOO_LARGE",
			Message: "Custom model list response exceeded maximum size limit.",
		}
	}
	var doc struct {
		OK      bool              `json:"ok"`
		Code    string            `json:"code"`
		Message string            `json:"message"`
		Models  []CustomModelView `json:"models"`
	}
	parsedOK := len(res.stdout) >= 2 && res.stdout[0] == '{' && json.Unmarshal(res.stdout, &doc) == nil
	if parsedOK {
		if !doc.OK {
			code := strings.TrimSpace(doc.Code)
			if code == "" {
				code = "ACTION_FAILED"
			}
			msg := strings.TrimSpace(doc.Message)
			if msg == "" {
				msg = "Custom model list reported ok=false."
			}
			return nil, &ManagerActionError{Code: code, Message: msg}
		}
		if res.runErr == nil {
			if doc.Models == nil {
				return []CustomModelView{}, nil
			}
			return doc.Models, nil
		}
	}
	if res.runErr != nil {
		return nil, &ManagerActionError{
			Code:    "ACTION_FAILED",
			Message: formatCLIExitError(res.runErr, res.stderr),
		}
	}
	return nil, &ManagerActionError{
		Code:    "ACTION_FAILED",
		Message: "Unexpected custom model list response.",
	}
}

// ProbeCustomModel inspects a remote HuggingFace/ModelScope repository tree to
// detect weight format, suggested category/engine, size, and host memory fit.
// Enforces Air-Gapped Mode 0B hard cutoff and real-time process-group kill.
func (m *Manager) ProbeCustomModel(ctx context.Context, req CustomModelProbeRequest) (CustomModelProbeResult, error) {
	if m == nil {
		return CustomModelProbeResult{}, &ManagerActionError{
			Code:    "MANAGER_UNAVAILABLE",
			Message: "Multimodal package manager is not configured on this computer.",
		}
	}
	repoID, err := ValidateCustomRepoID(req.RepoID)
	if err != nil {
		return CustomModelProbeResult{}, err
	}
	source, err := ValidateCustomSource(req.Source)
	if err != nil {
		return CustomModelProbeResult{}, err
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return CustomModelProbeResult{}, err
	}
	if m.isClosed() {
		return CustomModelProbeResult{}, errManagerClosed()
	}
	cleanedEndpoint, _, epErr := validateManagerHFEndpoint(m.cfg.HFEndpoint)
	if epErr != nil {
		return CustomModelProbeResult{}, epErr
	}

	fallbackHost := m.outboundHostForCustomSource(source)
	if airgap.Enabled() {
		airgap.RecordBlocked(m.activityLedger(), networkactivity.Scope{}, networkactivity.SourceModel, "custom_model_probe", fallbackHost)
		return CustomModelProbeResult{}, &ManagerActionError{
			Code:    airgap.ErrorCodeBlocked,
			Message: "Air-Gapped Mode is active: inspecting remote model repositories is blocked.",
		}
	}

	args := []string{"custom", "probe", repoID, "--source", source}
	args = append(args, m.commonArgs()...)
	if region := strings.TrimSpace(m.cfg.Region); region != "" {
		args = append(args, "--region", region)
	}
	if cleanedEndpoint != "" {
		args = append(args, "--hf-endpoint", cleanedEndpoint)
	}
	args = append(args, "--jsonl")

	callCtx, cancel := context.WithTimeout(ctx, defaultCustomProbeTimeout)
	defer cancel()

	cmd, err := m.buildAsyncCommand(args)
	if err != nil {
		return CustomModelProbeResult{}, err
	}
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		return CustomModelProbeResult{}, &ManagerActionError{Code: "SPAWN_FAILED", Message: err.Error()}
	}
	var stderr boundedOutputBuffer
	stderr.limit = maxCapturedCLIOutputBytes
	cmd.Stderr = &stderr

	job := &activeChildJob{
		req:       ManagerActionRequest{TargetType: "custom_model", TargetID: repoID, Action: "probe"},
		kind:      "custom_model_probe",
		host:      fallbackHost,
		isNetwork: true,
		done:      make(chan struct{}),
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		_ = stdoutPipe.Close()
		close(job.done)
		return CustomModelProbeResult{}, errManagerClosed()
	}
	if airgap.Enabled() {
		m.mu.Unlock()
		_ = stdoutPipe.Close()
		close(job.done)
		airgap.RecordBlocked(m.activityLedger(), networkactivity.Scope{}, networkactivity.SourceModel, "custom_model_probe", fallbackHost)
		return CustomModelProbeResult{}, &ManagerActionError{
			Code:    airgap.ErrorCodeBlocked,
			Message: "Air-Gapped Mode is active: inspecting remote model repositories is blocked.",
		}
	}
	startGen := m.airgapGen
	closeCh := m.closeCh
	m.activeJobs[job] = struct{}{}
	m.mu.Unlock()

	cleanupJob := func() {
		m.unregisterJob(job)
		close(job.done)
	}

	if err := process.Start(cmd); err != nil {
		cleanupJob()
		return CustomModelProbeResult{}, &ManagerActionError{Code: "SPAWN_FAILED", Message: err.Error()}
	}

	m.mu.Lock()
	job.reapMu.Lock()
	job.cmd = cmd
	job.reapMu.Unlock()
	abortedAirgap := airgap.Enabled() || job.airgapKilled.Load() || m.airgapGen != startGen
	abortedClosed := m.closed
	abortedCtx := callCtx.Err() != nil
	if abortedAirgap || abortedClosed || abortedCtx {
		shouldRecord := abortedAirgap && job.airgapKilled.CompareAndSwap(false, true)
		m.mu.Unlock()
		if shouldRecord {
			airgap.RecordBlocked(m.activityLedger(), networkactivity.Scope{}, networkactivity.SourceModel, "custom_model_probe", fallbackHost)
		}
		_ = stdoutPipe.Close()
		job.enterWait(true)
		_ = process.Wait(cmd)
		job.finishWaitAndReap(true)
		cleanupJob()
		if abortedAirgap {
			return CustomModelProbeResult{}, &ManagerActionError{
				Code:    airgap.ErrorCodeBlocked,
				Message: "Air-Gapped Mode is active: inspecting remote model repositories is blocked.",
			}
		}
		if abortedClosed {
			return CustomModelProbeResult{}, errManagerClosed()
		}
		if errors.Is(callCtx.Err(), context.DeadlineExceeded) && ctx.Err() == nil {
			return CustomModelProbeResult{}, &ManagerActionError{
				Code:    "LOCAL_MEDIA_TIMEOUT",
				Message: "Inspecting remote model repository timed out.",
			}
		}
		return CustomModelProbeResult{}, callCtx.Err()
	}
	m.mu.Unlock()

	stopCtxWatch := make(chan struct{})
	go func() {
		select {
		case <-callCtx.Done():
			job.ctxCancelled.Store(true)
		case <-closeCh:
			cancel()
		case <-stopCtxWatch:
			return
		}
		job.signalGroup(syscall.SIGTERM)
		select {
		case <-job.done:
		case <-stopCtxWatch:
		case <-time.After(200 * time.Millisecond):
			job.signalGroup(syscall.SIGKILL)
		}
	}()

	type probeTransfer struct {
		Host          string `json:"host"`
		BytesReceived int64  `json:"bytes_received"`
		Status        string `json:"status"`
		Estimated     bool   `json:"estimated"`
	}
	var (
		hasResult         bool
		resultDoc         CustomModelProbeResult
		hasError          bool
		errCode           string
		errMessage        string
		recordedTransfers bool
		latestByHost      = make(map[string]int64)
		latestHostOrder   []string
	)
	recordTransferBatch := func(transfers []probeTransfer, defaultState string) {
		if recordedTransfers || len(transfers) == 0 {
			return
		}
		recordedTransfers = true
		for _, tr := range transfers {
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
				state = defaultState
			}
			if (job.airgapKilled.Load() || errors.Is(ctx.Err(), context.Canceled) || m.isClosed()) && (state == "failed" || state == "partial") {
				state = "cancelled"
			}
			m.activityLedger().RecordTransfer(
				networkactivity.Scope{},
				networkactivity.SourceModel,
				"custom_model_probe",
				host,
				0,
				max(tr.BytesReceived, 0),
				tr.Estimated,
				state,
			)
		}
	}

	reader := bufio.NewReaderSize(stdoutPipe, 8192)
	for {
		line, oversized, readErr := readBoundedJSONLLine(reader, maxCustomProbeLineBytes)
		if !oversized && len(line) > 0 {
			var ev struct {
				Event     string                `json:"event"`
				OK        bool                  `json:"ok"`
				Code      string                `json:"code"`
				Message   string                `json:"message"`
				Probe     rawCustomProbePayload `json:"probe"`
				Transfers []probeTransfer       `json:"transfers"`
			}
			if jsonErr := json.Unmarshal(line, &ev); jsonErr == nil {
				switch ev.Event {
				case "progress":
					for _, tr := range ev.Transfers {
						host := strings.TrimSpace(tr.Host)
						if host == "" {
							host = fallbackHost
						}
						if _, exists := latestByHost[host]; !exists {
							latestHostOrder = append(latestHostOrder, host)
						}
						if tr.BytesReceived > latestByHost[host] {
							latestByHost[host] = tr.BytesReceived
						}
					}
				case "transfer_summary":
					defaultState := "failed"
					if job.airgapKilled.Load() || m.isClosed() {
						defaultState = "cancelled"
					}
					recordTransferBatch(ev.Transfers, defaultState)
				case "error":
					hasError = true
					errCode = strings.TrimSpace(ev.Code)
					errMessage = strings.TrimSpace(ev.Message)
					recordTransferBatch(ev.Transfers, "failed")
				case "result", "":
					if ev.OK {
						decoded, decErr := decodeCustomProbePayload(ev.Probe)
						if decErr != nil {
							hasError = true
							errCode = "PROBE_FAILED"
							errMessage = "Repository metadata contained invalid size fields."
							recordTransferBatch(ev.Transfers, "failed")
						} else {
							hasResult = true
							resultDoc = decoded
							recordTransferBatch(ev.Transfers, "complete")
						}
					} else if strings.TrimSpace(ev.Code) != "" {
						hasError = true
						errCode = strings.TrimSpace(ev.Code)
						errMessage = strings.TrimSpace(ev.Message)
						recordTransferBatch(ev.Transfers, "failed")
					}
				}
			}
		}
		if readErr != nil {
			break
		}
	}
	_, _ = io.Copy(io.Discard, reader)

	close(stopCtxWatch)
	aborted := job.airgapKilled.Load() || callCtx.Err() != nil || m.isClosed()
	job.enterWait(aborted)
	waitErr := process.Wait(cmd)
	aborted = aborted || job.airgapKilled.Load() || callCtx.Err() != nil || m.isClosed()
	job.finishWaitAndReap(aborted || waitErr != nil)
	cleanupJob()

	if !recordedTransfers && len(latestHostOrder) > 0 {
		state := "failed"
		if job.airgapKilled.Load() || errors.Is(ctx.Err(), context.Canceled) || m.isClosed() {
			state = "cancelled"
		}
		for _, host := range latestHostOrder {
			if n := latestByHost[host]; n > 0 {
				m.activityLedger().RecordTransfer(
					networkactivity.Scope{},
					networkactivity.SourceModel,
					"custom_model_probe",
					host,
					0,
					n,
					false,
					state,
				)
			}
		}
	}

	if job.airgapKilled.Load() {
		return CustomModelProbeResult{}, &ManagerActionError{
			Code:    airgap.ErrorCodeBlocked,
			Message: "Air-Gapped Mode was enabled during repository probe; request aborted.",
		}
	}
	if m.isClosed() {
		return CustomModelProbeResult{}, errManagerClosed()
	}
	if errors.Is(ctx.Err(), context.Canceled) {
		return CustomModelProbeResult{}, ctx.Err()
	}
	if errors.Is(callCtx.Err(), context.DeadlineExceeded) {
		return CustomModelProbeResult{}, &ManagerActionError{
			Code:    "LOCAL_MEDIA_TIMEOUT",
			Message: "Inspecting remote model repository timed out.",
		}
	}
	if hasError && errCode != "" {
		return CustomModelProbeResult{}, &ManagerActionError{Code: errCode, Message: errMessage}
	}
	if hasResult && waitErr == nil {
		resultDoc.Fit = gradeCustomProbeMemoryFit(resultDoc.EstimatedPeakBytes, resultDoc.EstimatedDiskBytes)
		return resultDoc, nil
	}
	if waitErr != nil {
		return CustomModelProbeResult{}, &ManagerActionError{
			Code:    "PROBE_FAILED",
			Message: formatCLIExitError(waitErr, stderr.String()),
		}
	}
	return CustomModelProbeResult{}, &ManagerActionError{
		Code:    "PROBE_FAILED",
		Message: "Unexpected custom repository probe response.",
	}
}

func gradeCustomProbeMemoryFit(estimatedPeakBytes, estimatedDiskBytes int64) string {
	totalBytes, metalBytes := localmodels.DetectHostUnifiedMemory()
	if totalBytes == 0 {
		return localmodels.HubFitUnknown
	}
	safeBudget := ComputeSafeMultimodalBudget(totalBytes, metalBytes)
	return gradeCustomProbeMemoryFitForBudget(estimatedPeakBytes, estimatedDiskBytes, safeBudget)
}

// InstallCustomModel either registers an existing local directory in read-only
// reference mode (`mode="local_import"`) or starts an async background download
// from HuggingFace/ModelScope (`mode="remote"`).
func (m *Manager) InstallCustomModel(
	ctx context.Context,
	req CustomModelInstallRequest,
) (*CustomModelView, []CustomModelView, error) {
	if m == nil {
		return nil, nil, &ManagerActionError{
			Code:    "MANAGER_UNAVAILABLE",
			Message: "Multimodal package manager is not configured on this computer.",
		}
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	if m.isClosed() {
		return nil, nil, errManagerClosed()
	}
	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	if mode == "" {
		if strings.TrimSpace(req.LocalPath) != "" {
			mode = "local_import"
		} else {
			mode = "remote"
		}
	}
	category, err := ValidateCustomCategory(req.Category)
	if err != nil {
		return nil, nil, err
	}
	name, err := validateCustomDisplayName(req.Name)
	if err != nil {
		return nil, nil, err
	}
	var modelID string
	if strings.TrimSpace(req.ModelID) != "" {
		validatedID, idErr := ValidateCustomModelID(req.ModelID)
		if idErr != nil {
			return nil, nil, idErr
		}
		modelID = validatedID
	}

	switch mode {
	case "local_import":
		return m.importLocalCustomModel(ctx, req.LocalPath, category, name, modelID)
	case "remote":
		repoID, repoErr := ValidateCustomRepoID(req.RepoID)
		if repoErr != nil {
			return nil, nil, repoErr
		}
		source, srcErr := ValidateCustomSource(req.Source)
		if srcErr != nil {
			return nil, nil, srcErr
		}
		return m.startCustomRemoteDownload(ctx, repoID, source, category, name, modelID)
	default:
		return nil, nil, &ManagerActionError{
			Code:    "INVALID_REQUEST",
			Message: "mode must be \"remote\" or \"local_import\"",
		}
	}
}

func (m *Manager) importLocalCustomModel(
	ctx context.Context,
	rawLocalPath, category, name, modelID string,
) (*CustomModelView, []CustomModelView, error) {
	localPath, pathErr := validateCustomLocalImportPath(rawLocalPath)
	if pathErr != nil {
		return nil, nil, pathErr
	}
	releaseSlot, slotErr := m.acquireCustomRegistrySlot(ctx)
	if slotErr != nil {
		return nil, nil, slotErr
	}
	defer releaseSlot()

	args := []string{"custom", "import", localPath}
	if category != "" {
		args = append(args, "--category", category)
	}
	if name != "" {
		args = append(args, "--name="+name)
	}
	if modelID != "" {
		args = append(args, "--model-id", modelID)
	}
	args = append(args, m.commonArgs()...)
	args = append(args, "--json")

	res, err := m.runManagedSyncCommand(ctx, defaultCustomImportTimeout, args)
	if err != nil {
		return nil, nil, err
	}
	if res.truncated {
		return nil, nil, &ManagerActionError{
			Code:    "OUTPUT_TOO_LARGE",
			Message: "Custom model import response exceeded maximum size limit.",
		}
	}

	var doc struct {
		OK      bool              `json:"ok"`
		Code    string            `json:"code"`
		Message string            `json:"message"`
		Model   *CustomModelView  `json:"model"`
		Models  []CustomModelView `json:"models"`
	}
	parsedOK := len(res.stdout) >= 2 && res.stdout[0] == '{' && json.Unmarshal(res.stdout, &doc) == nil
	if parsedOK {
		if !doc.OK {
			code := strings.TrimSpace(doc.Code)
			if code == "" {
				code = "ACTION_FAILED"
			}
			msg := strings.TrimSpace(doc.Message)
			if msg == "" {
				msg = "Custom model import reported ok=false."
			}
			return nil, nil, &ManagerActionError{Code: code, Message: msg}
		}
		if res.runErr == nil {
			if doc.Model == nil {
				return nil, nil, &ManagerActionError{
					Code:    "ACTION_FAILED",
					Message: "Custom model import returned empty model entry.",
				}
			}
			if doc.Models == nil {
				doc.Models = []CustomModelView{}
			}
			return doc.Model, doc.Models, nil
		}
	}
	if res.runErr != nil {
		return nil, nil, &ManagerActionError{
			Code:    "ACTION_FAILED",
			Message: formatCLIExitError(res.runErr, res.stderr),
		}
	}
	return nil, nil, &ManagerActionError{Code: "ACTION_FAILED", Message: "Unexpected custom import response."}
}

func (m *Manager) startCustomRemoteDownload(
	ctx context.Context,
	repoID, source, category, name, modelID string,
) (*CustomModelView, []CustomModelView, error) {
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	if m.isClosed() {
		return nil, nil, errManagerClosed()
	}
	cleanedEndpoint, _, epErr := validateManagerHFEndpoint(m.cfg.HFEndpoint)
	if epErr != nil {
		return nil, nil, epErr
	}

	activityKind := "model_download"
	fallbackHost := m.outboundHostForCustomSource(source)
	if airgap.Enabled() {
		airgap.RecordBlocked(m.activityLedger(), networkactivity.Scope{}, networkactivity.SourceModel, activityKind, fallbackHost)
		return nil, nil, &ManagerActionError{
			Code:    airgap.ErrorCodeBlocked,
			Message: "Air-Gapped Mode is active: downloading custom models is blocked.",
		}
	}

	resolvedModelID := modelID
	if resolvedModelID == "" {
		resolvedModelID = deriveCustomModelID(repoID)
	}
	targetKey := "model:" + resolvedModelID
	jobID := randomMultimodalJobID("model")
	reqTag := ManagerActionRequest{TargetType: "custom_model", TargetID: repoID, Action: "download"}
	job := &activeChildJob{
		targetKey: targetKey,
		req:       reqTag,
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
		return nil, nil, errManagerClosed()
	}
	if airgap.Enabled() {
		m.mu.Unlock()
		close(job.done)
		airgap.RecordBlocked(m.activityLedger(), networkactivity.Scope{}, networkactivity.SourceModel, activityKind, fallbackHost)
		return nil, nil, &ManagerActionError{
			Code:    airgap.ErrorCodeBlocked,
			Message: "Air-Gapped Mode is active: downloading custom models is blocked.",
		}
	}
	if m.inFlightTargets[targetKey] != nil {
		m.mu.Unlock()
		close(job.done)
		return nil, nil, &ManagerActionError{
			Code:    "JOB_RUNNING",
			Message: fmt.Sprintf("Custom model %q already has an active operation.", resolvedModelID),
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

	releaseSlot, slotErr := m.acquireCustomRegistrySlot(ctx)
	if slotErr != nil {
		releasePreStart()
		return nil, nil, slotErr
	}
	defer releaseSlot()

	args := []string{"custom", "install", repoID, "--source", source}
	if category != "" {
		args = append(args, "--category", category)
	}
	if name != "" {
		args = append(args, "--name="+name)
	}
	if modelID != "" {
		args = append(args, "--model-id", modelID)
	}
	args = append(args, m.commonArgs()...)
	args = append(args, "--job-id", jobID)
	if region := strings.TrimSpace(m.cfg.Region); region != "" {
		args = append(args, "--region", region)
	}
	if cleanedEndpoint != "" {
		args = append(args, "--hf-endpoint", cleanedEndpoint)
	}
	args = append(args, "--jsonl")

	cmd, err := m.buildAsyncCommand(args)
	if err != nil {
		releasePreStart()
		return nil, nil, err
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		releasePreStart()
		return nil, nil, ctxErr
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
			return nil, nil, &ManagerActionError{
				Code:    airgap.ErrorCodeBlocked,
				Message: "Air-Gapped Mode is active: downloading custom models is blocked.",
			}
		}
		return nil, nil, errManagerClosed()
	}

	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		releasePreStart()
		return nil, nil, &ManagerActionError{Code: "SPAWN_FAILED", Message: err.Error()}
	}
	var stderr boundedOutputBuffer
	stderr.limit = maxCapturedCLIOutputBytes
	cmd.Stderr = &stderr

	if err := process.Start(cmd); err != nil {
		releasePreStart()
		return nil, nil, &ManagerActionError{Code: "SPAWN_FAILED", Message: err.Error()}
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
		m.cleanupStagingForCustomJob(resolvedModelID, job.jobID)
		releasePreStart()
		if abortedAirgap {
			return nil, nil, &ManagerActionError{
				Code:    airgap.ErrorCodeBlocked,
				Message: "Air-Gapped Mode is active: downloading custom models is blocked.",
			}
		}
		if abortedClosed {
			return nil, nil, errManagerClosed()
		}
		return nil, nil, ctx.Err()
	}
	m.mu.Unlock()

	ackCh := make(chan asyncFirstAck, 1)
	go m.watchAsyncJobStream(
		job,
		cmd,
		stdoutPipe,
		resolvedModelID,
		ackCh,
		m.cleanupStagingForCustomJob,
		"local_media.custom_model_job_exited",
	)

	ackTimer := time.NewTimer(defaultManagerAsyncAckTimeout)
	defer ackTimer.Stop()

	resolvedID := resolvedModelID
	select {
	case ev := <-ackCh:
		releaseSlot()
		if ev.targetID != "" {
			resolvedID = ev.targetID
		}
		if ev.eof {
			if job.airgapKilled.Load() {
				return nil, nil, &ManagerActionError{
					Code:    airgap.ErrorCodeBlocked,
					Message: "Air-Gapped Mode was enabled while downloading; transfer aborted.",
				}
			}
			if m.isClosed() {
				return nil, nil, errManagerClosed()
			}
			msg := strings.TrimSpace(stderr.String())
			if msg == "" {
				msg = "Custom model download exited before reporting status."
			}
			return nil, nil, &ManagerActionError{Code: "ACTION_FAILED", Message: msg}
		}
		if ev.event == "error" {
			if job.airgapKilled.Load() {
				return nil, nil, &ManagerActionError{
					Code:    airgap.ErrorCodeBlocked,
					Message: "Air-Gapped Mode was enabled while downloading; transfer aborted.",
				}
			}
			code := strings.TrimSpace(ev.code)
			if code == "" {
				code = "ACTION_FAILED"
			}
			return nil, nil, &ManagerActionError{Code: code, Message: ev.message}
		}
	case <-ctx.Done():
		releaseSlot()
		m.abortAsyncJobAndWait(job)
		return nil, nil, ctx.Err()
	case <-m.closeCh:
		releaseSlot()
		m.abortAsyncJobAndWait(job)
		return nil, nil, errManagerClosed()
	case <-ackTimer.C:
		releaseSlot()
	}

	models, listErr := m.ListCustomModels(ctx)
	if listErr != nil {
		return nil, nil, listErr
	}
	var matched *CustomModelView
	for i := range models {
		if (resolvedID != "" && models[i].ID == resolvedID) || models[i].RepoID == repoID {
			copyVal := models[i]
			matched = &copyVal
			break
		}
	}
	return matched, models, nil
}

// RemoveCustomModel removes (or cancels) a custom model registration.
// For local_import entries, Python strictly removes only the registry entry
// and never modifies or deletes the user's external folder.
func (m *Manager) RemoveCustomModel(
	ctx context.Context,
	req CustomModelRemoveRequest,
) (CustomModelRemoveResult, []CustomModelView, error) {
	if m == nil {
		return CustomModelRemoveResult{}, nil, &ManagerActionError{
			Code:    "MANAGER_UNAVAILABLE",
			Message: "Multimodal package manager is not configured on this computer.",
		}
	}
	cleanID, err := ValidateCustomModelID(req.ModelID)
	if err != nil {
		return CustomModelRemoveResult{}, nil, err
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return CustomModelRemoveResult{}, nil, err
	}
	if m.isClosed() {
		return CustomModelRemoveResult{}, nil, errManagerClosed()
	}

	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	wantCancel := req.CancelOnly || req.Cancel
	if mode != "" && mode != "cancel" && mode != "remove" {
		return CustomModelRemoveResult{}, nil, &ManagerActionError{
			Code:    "INVALID_REQUEST",
			Message: fmt.Sprintf("Unsupported custom model remove mode: %q (expected cancel or remove).", mode),
		}
	}
	if mode == "remove" && wantCancel {
		return CustomModelRemoveResult{}, nil, &ManagerActionError{
			Code:    "INVALID_REQUEST",
			Message: "Conflicting custom model remove request: cannot combine mode=remove with cancel_only=true.",
		}
	}
	isCancel := mode == "cancel" || wantCancel
	targetKey := "model:" + cleanID
	if !isCancel && m.hasInFlightTarget(targetKey) {
		return CustomModelRemoveResult{}, nil, &ManagerActionError{
			Code:    "JOB_RUNNING",
			Message: fmt.Sprintf("Custom model %q already has an active operation.", cleanID),
		}
	}

	releaseSlot, slotErr := m.acquireCustomRegistrySlot(ctx)
	if slotErr != nil {
		return CustomModelRemoveResult{}, nil, slotErr
	}
	defer releaseSlot()

	sub := "remove"
	if isCancel {
		sub = "cancel"
	}
	args := []string{"custom", sub, cleanID}
	args = append(args, m.commonArgs()...)
	args = append(args, "--json")

	res, err := m.runManagedSyncCommand(ctx, defaultManagerSyncActionTimeout, args)
	if err != nil {
		return CustomModelRemoveResult{}, nil, err
	}
	if res.truncated {
		return CustomModelRemoveResult{}, nil, &ManagerActionError{
			Code:    "OUTPUT_TOO_LARGE",
			Message: "Custom model remove response exceeded maximum size limit.",
		}
	}

	var doc struct {
		OK      bool                    `json:"ok"`
		Code    string                  `json:"code"`
		Message string                  `json:"message"`
		Result  CustomModelRemoveResult `json:"result"`
		Models  []CustomModelView       `json:"models"`
	}
	parsedOK := len(res.stdout) >= 2 && res.stdout[0] == '{' && json.Unmarshal(res.stdout, &doc) == nil
	if parsedOK {
		if !doc.OK {
			code := strings.TrimSpace(doc.Code)
			if code == "" {
				code = "ACTION_FAILED"
			}
			msg := strings.TrimSpace(doc.Message)
			if msg == "" {
				msg = "Custom model remove reported ok=false."
			}
			return CustomModelRemoveResult{}, nil, &ManagerActionError{Code: code, Message: msg}
		}
		if res.runErr == nil {
			if doc.Models == nil {
				doc.Models = []CustomModelView{}
			}
			outRes := doc.Result
			if outRes.ID == "" {
				outRes.ID = cleanID
				outRes.Removed = !isCancel
			}
			if isCancel {
				abortedInFlight := m.abortTargetJobAndWait(targetKey)
				if abortedInFlight && !outRes.AlreadyInstalled {
					outRes.Cancelled = true
				}
			}
			return outRes, doc.Models, nil
		}
	}
	if res.runErr != nil {
		return CustomModelRemoveResult{}, nil, &ManagerActionError{
			Code:    "ACTION_FAILED",
			Message: formatCLIExitError(res.runErr, res.stderr),
		}
	}
	return CustomModelRemoveResult{}, nil, &ManagerActionError{Code: "ACTION_FAILED", Message: "Unexpected custom remove response."}
}
