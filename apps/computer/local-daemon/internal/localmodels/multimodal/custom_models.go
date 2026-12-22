package multimodal

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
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
	if raw := strings.TrimSpace(m.cfg.HFEndpoint); raw != "" {
		if parsed, err := url.Parse(raw); err == nil && parsed.Hostname() != "" {
			return strings.ToLower(parsed.Hostname())
		}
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
	if ctx == nil {
		ctx = context.Background()
	}
	callCtx, cancel := context.WithTimeout(ctx, defaultManagerStatusTimeout)
	defer cancel()

	args := append([]string{"custom", "list"}, m.commonArgs()...)
	args = append(args, "--json")
	cmd, err := m.buildCommand(callCtx, args)
	if err != nil {
		return nil, err
	}
	var stdout bytes.Buffer
	var stderr boundedOutputBuffer
	stderr.limit = maxCapturedCLIOutputBytes
	cmd.Stdout = &limitedWriter{buf: &stdout, limit: maxManagerStdoutBytes}
	cmd.Stderr = &stderr

	if err := process.Start(cmd); err != nil {
		return nil, &ManagerActionError{Code: "SPAWN_FAILED", Message: err.Error()}
	}
	waitErr := process.Wait(cmd)
	process.Release(cmd)

	var doc struct {
		OK      bool              `json:"ok"`
		Code    string            `json:"code"`
		Message string            `json:"message"`
		Models  []CustomModelView `json:"models"`
	}
	if jsonErr := json.Unmarshal(bytes.TrimSpace(stdout.Bytes()), &doc); jsonErr == nil {
		if !doc.OK && doc.Code != "" {
			return nil, &ManagerActionError{Code: doc.Code, Message: doc.Message}
		}
		if waitErr == nil {
			if doc.Models == nil {
				return []CustomModelView{}, nil
			}
			return doc.Models, nil
		}
	}
	if waitErr != nil {
		return nil, &ManagerActionError{
			Code:    "ACTION_FAILED",
			Message: formatCLIExitError(waitErr, stderr.String()),
		}
	}
	return []CustomModelView{}, nil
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
	if endpoint := strings.TrimSpace(m.cfg.HFEndpoint); endpoint != "" {
		args = append(args, "--hf-endpoint", endpoint)
	}
	args = append(args, "--jsonl")

	callCtx, cancel := context.WithTimeout(ctx, defaultCustomProbeTimeout)
	defer cancel()

	cmd, err := m.buildCommand(callCtx, args)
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
		close(job.done)
		return CustomModelProbeResult{}, &ManagerActionError{Code: "MANAGER_CLOSED", Message: "Multimodal manager is shutting down."}
	}
	if airgap.Enabled() {
		m.mu.Unlock()
		close(job.done)
		airgap.RecordBlocked(m.activityLedger(), networkactivity.Scope{}, networkactivity.SourceModel, "custom_model_probe", fallbackHost)
		return CustomModelProbeResult{}, &ManagerActionError{
			Code:    airgap.ErrorCodeBlocked,
			Message: "Air-Gapped Mode is active: inspecting remote model repositories is blocked.",
		}
	}
	startGen := m.airgapGen
	m.activeJobs[job] = struct{}{}
	m.mu.Unlock()

	cleanupJob := func() {
		m.mu.Lock()
		delete(m.activeJobs, job)
		m.mu.Unlock()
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
	if abortedAirgap || abortedClosed {
		shouldRecord := abortedAirgap && job.airgapKilled.CompareAndSwap(false, true)
		m.mu.Unlock()
		if shouldRecord {
			airgap.RecordBlocked(m.activityLedger(), networkactivity.Scope{}, networkactivity.SourceModel, "custom_model_probe", fallbackHost)
		}
		job.markReapedAndKillGroup(true)
		_ = process.Wait(cmd)
		_ = process.WaitEmpty(cmd, 2*time.Second)
		process.Release(cmd)
		cleanupJob()
		if abortedAirgap {
			return CustomModelProbeResult{}, &ManagerActionError{
				Code:    airgap.ErrorCodeBlocked,
				Message: "Air-Gapped Mode is active: inspecting remote model repositories is blocked.",
			}
		}
		return CustomModelProbeResult{}, &ManagerActionError{Code: "MANAGER_CLOSED", Message: "Multimodal manager is shutting down."}
	}
	m.mu.Unlock()

	stopCtxWatch := make(chan struct{})
	go func() {
		select {
		case <-callCtx.Done():
			job.signalGroup(syscall.SIGTERM)
			select {
			case <-job.done:
			case <-time.After(200 * time.Millisecond):
				job.signalGroup(syscall.SIGKILL)
			}
		case <-stopCtxWatch:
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
			if (job.airgapKilled.Load() || errors.Is(ctx.Err(), context.Canceled)) && (state == "failed" || state == "partial") {
				state = "cancelled"
			}
			m.activityLedger().RecordTransfer(
				networkactivity.Scope{},
				networkactivity.SourceModel,
				"custom_model_probe",
				host,
				0,
				tr.BytesReceived,
				tr.Estimated,
				state,
			)
		}
	}

	// Consume stdout to EOF with a per-line size cap (never a whole-stream cap),
	// so arbitrarily many chunked progress lines never drop terminal transfer_summary
	// or result events.
	reader := bufio.NewReaderSize(stdoutPipe, 8192)
	for {
		line, oversized, readErr := readBoundedJSONLLine(reader, maxCustomProbeLineBytes)
		if !oversized && len(line) > 0 {
			var ev struct {
				Event     string                 `json:"event"`
				OK        bool                   `json:"ok"`
				Code      string                 `json:"code"`
				Message   string                 `json:"message"`
				Probe     CustomModelProbeResult `json:"probe"`
				Transfers []probeTransfer        `json:"transfers"`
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
					if job.airgapKilled.Load() {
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
						hasResult = true
						resultDoc = ev.Probe
						recordTransferBatch(ev.Transfers, "complete")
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

	waitErr := process.Wait(cmd)
	close(stopCtxWatch)
	job.markReapedAndKillGroup(job.airgapKilled.Load() || callCtx.Err() != nil)
	_ = process.WaitEmpty(cmd, 2*time.Second)
	process.Release(cmd)
	cleanupJob()

	// Always record exact real bytes received before airgap cutoff, timeout, or cancel.
	if !recordedTransfers && len(latestHostOrder) > 0 {
		state := "failed"
		if job.airgapKilled.Load() || errors.Is(ctx.Err(), context.Canceled) {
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
		recordedTransfers = true
	}

	if job.airgapKilled.Load() {
		return CustomModelProbeResult{}, &ManagerActionError{
			Code:    airgap.ErrorCodeBlocked,
			Message: "Air-Gapped Mode was enabled during repository probe; request aborted.",
		}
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
		resultDoc.Fit = gradeCustomProbeMemoryFit(resultDoc.EstimatedPeakBytes)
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

func readBoundedJSONLLine(r *bufio.Reader, maxLineBytes int) ([]byte, bool, error) {
	if maxLineBytes <= 0 {
		maxLineBytes = 1 << 20
	}
	var buf bytes.Buffer
	oversized := false
	for {
		chunk, err := r.ReadSlice('\n')
		if errors.Is(err, bufio.ErrBufferFull) {
			if !oversized {
				if buf.Len()+len(chunk) > maxLineBytes {
					oversized = true
					buf.Reset()
				} else {
					buf.Write(chunk)
				}
			}
			continue
		}
		if len(chunk) > 0 && !oversized {
			if buf.Len()+len(chunk) > maxLineBytes {
				oversized = true
				buf.Reset()
			} else {
				buf.Write(chunk)
			}
		}
		if oversized {
			return nil, true, err
		}
		return bytes.TrimSpace(buf.Bytes()), false, err
	}
}

func gradeCustomProbeMemoryFit(estimatedPeakBytes int64) string {
	if estimatedPeakBytes <= 0 {
		return localmodels.HubFitUnknown
	}
	totalBytes, metalBytes := localmodels.DetectHostUnifiedMemory()
	if totalBytes == 0 {
		return localmodels.HubFitUnknown
	}
	safeBudget := ComputeSafeMultimodalBudget(totalBytes, metalBytes)
	if safeBudget == 0 {
		return localmodels.HubFitUnknown
	}
	peak := uint64(estimatedPeakBytes)
	comfortable := (safeBudget * 80) / 100
	if peak <= comfortable {
		return localmodels.HubFitFitsComfortably
	}
	if peak <= safeBudget {
		return localmodels.HubFitTightFit
	}
	return localmodels.HubFitExceedsBudget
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
	name := strings.TrimSpace(req.Name)
	if len(name) > 128 {
		return nil, nil, &ManagerActionError{Code: "INVALID_REQUEST", Message: "Custom model name must be at most 128 characters."}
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
		return m.importLocalCustomModel(ctx, strings.TrimSpace(req.LocalPath), category, name, modelID)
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
	localPath, category, name, modelID string,
) (*CustomModelView, []CustomModelView, error) {
	if localPath == "" || strings.ContainsRune(localPath, 0) {
		return nil, nil, &ManagerActionError{Code: "INVALID_LOCAL_PATH", Message: "Local directory path is required."}
	}
	callCtx, cancel := context.WithTimeout(ctx, defaultCustomImportTimeout)
	defer cancel()

	args := []string{"custom", "import", localPath}
	if category != "" {
		args = append(args, "--category", category)
	}
	if name != "" {
		args = append(args, "--name", name)
	}
	if modelID != "" {
		args = append(args, "--model-id", modelID)
	}
	args = append(args, m.commonArgs()...)
	args = append(args, "--json")

	cmd, err := m.buildCommand(callCtx, args)
	if err != nil {
		return nil, nil, err
	}
	var stdout bytes.Buffer
	var stderr boundedOutputBuffer
	stderr.limit = maxCapturedCLIOutputBytes
	cmd.Stdout = &limitedWriter{buf: &stdout, limit: maxManagerStdoutBytes}
	cmd.Stderr = &stderr

	if err := process.Start(cmd); err != nil {
		return nil, nil, &ManagerActionError{Code: "SPAWN_FAILED", Message: err.Error()}
	}
	waitErr := process.Wait(cmd)
	process.Release(cmd)

	var doc struct {
		OK      bool              `json:"ok"`
		Code    string            `json:"code"`
		Message string            `json:"message"`
		Model   *CustomModelView  `json:"model"`
		Models  []CustomModelView `json:"models"`
	}
	if jsonErr := json.Unmarshal(bytes.TrimSpace(stdout.Bytes()), &doc); jsonErr == nil {
		if !doc.OK && doc.Code != "" {
			return nil, nil, &ManagerActionError{Code: doc.Code, Message: doc.Message}
		}
		if waitErr == nil {
			if doc.Models == nil {
				doc.Models = []CustomModelView{}
			}
			return doc.Model, doc.Models, nil
		}
	}
	if waitErr != nil {
		return nil, nil, &ManagerActionError{
			Code:    "ACTION_FAILED",
			Message: formatCLIExitError(waitErr, stderr.String()),
		}
	}
	return nil, nil, &ManagerActionError{Code: "ACTION_FAILED", Message: "Unexpected custom import response."}
}

func (m *Manager) cleanupStagingForCustomJob(modelID, jobID string) {
	if m == nil || !isSafeMultimodalJobID(jobID) || !customModelIDPattern.MatchString(modelID) {
		return
	}
	parentDir := filepath.Join(m.baseDir, "multimodal", "custom")
	if ensureNoSymlinkPath(m.baseDir, parentDir) != nil {
		return
	}
	candidate := filepath.Join(parentDir, "."+modelID+".tmp-"+jobID)
	if ensureNoSymlinkPath(m.baseDir, candidate) != nil {
		return
	}
	_ = os.RemoveAll(candidate)
}

func (m *Manager) startCustomRemoteDownload(
	ctx context.Context,
	repoID, source, category, name, modelID string,
) (*CustomModelView, []CustomModelView, error) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, nil, &ManagerActionError{Code: "MANAGER_CLOSED", Message: "Multimodal manager is shutting down."}
	}
	m.mu.Unlock()

	activityKind := "model_download"
	fallbackHost := m.outboundHostForCustomSource(source)
	if airgap.Enabled() {
		airgap.RecordBlocked(m.activityLedger(), networkactivity.Scope{}, networkactivity.SourceModel, activityKind, fallbackHost)
		return nil, nil, &ManagerActionError{
			Code:    airgap.ErrorCodeBlocked,
			Message: "Air-Gapped Mode is active: downloading custom models is blocked.",
		}
	}

	jobID := randomMultimodalJobID("model")
	args := []string{"custom", "install", repoID, "--source", source}
	if category != "" {
		args = append(args, "--category", category)
	}
	if name != "" {
		args = append(args, "--name", name)
	}
	if modelID != "" {
		args = append(args, "--model-id", modelID)
	}
	args = append(args, m.commonArgs()...)
	args = append(args, "--job-id", jobID)
	if region := strings.TrimSpace(m.cfg.Region); region != "" {
		args = append(args, "--region", region)
	}
	if endpoint := strings.TrimSpace(m.cfg.HFEndpoint); endpoint != "" {
		args = append(args, "--hf-endpoint", endpoint)
	}
	args = append(args, "--jsonl")

	cmd, err := m.buildAsyncCommand(args)
	if err != nil {
		return nil, nil, err
	}
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		return nil, nil, &ManagerActionError{Code: "SPAWN_FAILED", Message: err.Error()}
	}
	var stderr boundedOutputBuffer
	stderr.limit = maxCapturedCLIOutputBytes
	cmd.Stderr = &stderr

	reqTag := ManagerActionRequest{TargetType: "custom_model", TargetID: repoID, Action: "download"}
	job := &activeChildJob{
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
		return nil, nil, &ManagerActionError{Code: "MANAGER_CLOSED", Message: "Multimodal manager is shutting down."}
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
	startGen := m.airgapGen
	m.activeJobs[job] = struct{}{}
	m.mu.Unlock()

	if err := process.Start(cmd); err != nil {
		m.mu.Lock()
		delete(m.activeJobs, job)
		m.mu.Unlock()
		close(job.done)
		return nil, nil, &ManagerActionError{Code: "SPAWN_FAILED", Message: err.Error()}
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
		if modelID != "" {
			m.cleanupStagingForCustomJob(modelID, job.jobID)
		}
		m.mu.Lock()
		delete(m.activeJobs, job)
		m.mu.Unlock()
		close(job.done)
		if abortedAirgap {
			return nil, nil, &ManagerActionError{
				Code:    airgap.ErrorCodeBlocked,
				Message: "Air-Gapped Mode is active: downloading custom models is blocked.",
			}
		}
		return nil, nil, &ManagerActionError{Code: "MANAGER_CLOSED", Message: "Multimodal manager is shutting down."}
	}
	m.mu.Unlock()

	type firstEvent struct {
		event    string
		targetID string
		code     string
		message  string
		eof      bool
	}
	ackCh := make(chan firstEvent, 1)

	go func() {
		var settledErr error
		resolvedTargetID := modelID
		defer func() {
			m.mu.Lock()
			delete(m.activeJobs, job)
			onSettled := m.onAsyncActionSettled
			closed := m.closed
			m.mu.Unlock()
			if onSettled != nil && !closed {
				onSettled(reqTag, settledErr)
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
				TargetID         string   `json:"target_id"`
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
				if strings.TrimSpace(ev.TargetID) != "" {
					resolvedTargetID = strings.TrimSpace(ev.TargetID)
				}
				if ev.Event == "error" && strings.TrimSpace(ev.Code) != "" {
					errorCode = strings.TrimSpace(ev.Code)
				}
				if ev.Event == "progress" && ev.DoneBytes > lastDoneBytes {
					lastDoneBytes = ev.DoneBytes
				}
				if !sentAck && ev.Event != "transfer_summary" {
					sentAck = true
					ackCh <- firstEvent{
						event:    ev.Event,
						targetID: resolvedTargetID,
						code:     ev.Code,
						message:  ev.Message,
					}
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
			ackCh <- firstEvent{eof: true, targetID: resolvedTargetID}
		}
		_, _ = io.Copy(io.Discard, stdoutPipe)
		m.mu.Lock()
		managerClosed := m.closed
		m.mu.Unlock()
		job.markReapedAndKillGroup(job.airgapKilled.Load() || managerClosed)
		waitErr := process.Wait(cmd)
		_ = process.Signal(cmd, syscall.SIGKILL)
		_ = process.WaitEmpty(cmd, 2*time.Second)
		process.Release(cmd)

		if errorCode != "JOB_RUNNING" && (job.airgapKilled.Load() || waitErr != nil) && resolvedTargetID != "" {
			m.cleanupStagingForCustomJob(resolvedTargetID, job.jobID)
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
			slog.Debug("local_media.custom_model_job_exited", "repo_id", repoID, "error", waitErr)
		} else if errorCode != "" {
			settledErr = &ManagerActionError{Code: errorCode}
		}
	}()

	ackTimer := time.NewTimer(defaultManagerAsyncAckTimeout)
	defer ackTimer.Stop()

	var resolvedID string
	select {
	case ev := <-ackCh:
		resolvedID = ev.targetID
		if ev.eof {
			if job.airgapKilled.Load() {
				return nil, nil, &ManagerActionError{
					Code:    airgap.ErrorCodeBlocked,
					Message: "Air-Gapped Mode was enabled while downloading; transfer aborted.",
				}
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
		return nil, nil, ctx.Err()
	case <-ackTimer.C:
	}

	models, listErr := m.ListCustomModels(ctx)
	if listErr != nil {
		return nil, nil, listErr
	}
	var matched *CustomModelView
	for i := range models {
		if (resolvedID != "" && models[i].ID == resolvedID) || (resolvedID == "" && models[i].RepoID == repoID) {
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
	callCtx, cancel := context.WithTimeout(ctx, defaultManagerSyncActionTimeout)
	defer cancel()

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

	sub := "remove"
	if isCancel {
		sub = "cancel"
	}
	args := []string{"custom", sub, cleanID}
	args = append(args, m.commonArgs()...)
	args = append(args, "--json")

	cmd, err := m.buildCommand(callCtx, args)
	if err != nil {
		return CustomModelRemoveResult{}, nil, err
	}
	var stdout bytes.Buffer
	var stderr boundedOutputBuffer
	stderr.limit = maxCapturedCLIOutputBytes
	cmd.Stdout = &limitedWriter{buf: &stdout, limit: maxManagerStdoutBytes}
	cmd.Stderr = &stderr

	if err := process.Start(cmd); err != nil {
		return CustomModelRemoveResult{}, nil, &ManagerActionError{Code: "SPAWN_FAILED", Message: err.Error()}
	}
	waitErr := process.Wait(cmd)
	process.Release(cmd)

	var doc struct {
		OK      bool                    `json:"ok"`
		Code    string                  `json:"code"`
		Message string                  `json:"message"`
		Result  CustomModelRemoveResult `json:"result"`
		Models  []CustomModelView       `json:"models"`
	}
	if jsonErr := json.Unmarshal(bytes.TrimSpace(stdout.Bytes()), &doc); jsonErr == nil {
		if !doc.OK && doc.Code != "" {
			return CustomModelRemoveResult{}, nil, &ManagerActionError{Code: doc.Code, Message: doc.Message}
		}
		if waitErr == nil {
			if doc.Models == nil {
				doc.Models = []CustomModelView{}
			}
			res := doc.Result
			if res.ID == "" {
				res.ID = cleanID
				res.Removed = !isCancel
			}
			return res, doc.Models, nil
		}
	}
	if waitErr != nil {
		return CustomModelRemoveResult{}, nil, &ManagerActionError{
			Code:    "ACTION_FAILED",
			Message: formatCLIExitError(waitErr, stderr.String()),
		}
	}
	return CustomModelRemoveResult{}, nil, &ManagerActionError{Code: "ACTION_FAILED", Message: "Unexpected custom remove response."}
}
