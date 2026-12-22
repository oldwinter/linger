package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

// Model storage control-socket errors. Codes are stable for Desktop mapping.
var (
	ErrModelStorageBusy       = errors.New("a local model is running or downloading; stop it before continuing")
	ErrModelStorageNotFound   = errors.New("local model not found")
	ErrModelTrashUnavailable  = errors.New("OS Trash is unavailable for this model's files on this drive")
	ErrModelTrashPathRejected = errors.New("model files are outside the managed models folder and were not touched")
	ErrModelStorageUnknown    = errors.New("this computer's localmodels version does not describe where the model files are")
)

// TrashDeleteResult reports the outcome of POST /v1/local-models/trash-delete.
type TrashDeleteResult struct {
	ModelID    string `json:"model_id"`
	Permanent  bool   `json:"permanent"`
	Trashed    bool   `json:"trashed"`
	FreedBytes uint64 `json:"freed_bytes"`
	Warning    string `json:"warning,omitempty"`
}

// ModelStorageOptions configures NewModelStorageHTTPHandler.
type ModelStorageOptions struct {
	Library    *Library
	ConfigPath string
	// PersistBaseDir overrides the atomic computer.json base_directory
	// switch (tests).
	PersistBaseDir func(ctx context.Context, newBaseDir string) error
	// SwapBaseDir overrides the in-process tool BaseDirectory swap (tests).
	SwapBaseDir func(ctx context.Context, newBaseDir string)
	// Now overrides the clock (tests).
	Now func() time.Time
}

type modelStorageHandler struct {
	opts ModelStorageOptions

	mu        sync.Mutex
	relocator *DirRelocator
}

// NewModelStorageHTTPHandler mounts the owner-only control-socket endpoints
// for safe local-model Trash deletion and one-click models-folder relocation:
//
//	GET  /v1/local-models/storage
//	POST /v1/local-models/storage/relocate/preflight
//	POST /v1/local-models/storage/relocate
//	POST /v1/local-models/storage/relocate/cancel
//	POST /v1/local-models/trash-delete
func NewModelStorageHTTPHandler(opts ModelStorageOptions) http.Handler {
	h := &modelStorageHandler{opts: opts}
	return http.HandlerFunc(h.serveHTTP)
}

func (h *modelStorageHandler) serveHTTP(w http.ResponseWriter, r *http.Request) {
	timeoutCtx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	switch r.URL.Path {
	case "/v1/local-models/storage":
		if r.Method != http.MethodGet {
			writeModelStorageError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only GET is allowed for model storage.")
			return
		}
		h.handleGetStorage(w, timeoutCtx)
	case "/v1/local-models/storage/relocate/preflight":
		if r.Method != http.MethodPost {
			writeModelStorageError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only POST is allowed for relocate preflight.")
			return
		}
		h.handlePreflight(w, r)
	case "/v1/local-models/storage/relocate":
		if r.Method != http.MethodPost {
			writeModelStorageError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only POST is allowed for model folder relocation.")
			return
		}
		h.handleRelocate(w, r)
	case "/v1/local-models/storage/relocate/cancel":
		if r.Method != http.MethodPost {
			writeModelStorageError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only POST is allowed for relocate cancel.")
			return
		}
		h.handleCancelRelocate(w)
	case "/v1/local-models/trash-delete":
		if r.Method != http.MethodPost {
			writeModelStorageError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only POST is allowed for trash-delete.")
			return
		}
		h.handleTrashDelete(w, r)
	default:
		writeModelStorageError(w, http.StatusNotFound, "not_found", "Unknown local-models storage endpoint.")
	}
}

// ModelsDir returns the directory the python tool stores model files in:
// the snapshot's host.models_dir when reported, else <base_dir>/models.
func (l *Library) ModelsDir() string {
	if l == nil {
		return ""
	}
	if snap := l.Snapshot(); snap != nil && snap.Host != nil {
		if dir := strings.TrimSpace(snap.Host.ModelsDir); dir != "" {
			return filepath.Clean(dir)
		}
	}
	tool := l.currentTool()
	if tool == nil || strings.TrimSpace(tool.BaseDirectory) == "" {
		return ""
	}
	return filepath.Join(filepath.Clean(tool.BaseDirectory), "models")
}

// BaseDir returns the tool --base-dir the daemon currently runs with.
func (l *Library) BaseDir() string {
	if l == nil {
		return ""
	}
	tool := l.currentTool()
	if tool == nil {
		return ""
	}
	return filepath.Clean(strings.TrimSpace(tool.BaseDirectory))
}

// BusyForStorageChange reports whether any model is loaded/loading/
// downloading, a job is active, or inference leases are held.
func (l *Library) BusyForStorageChange() (bool, string) {
	if l == nil {
		return true, "local model library is unavailable"
	}
	if l.ActiveInferenceLeaseCount() > 0 {
		return true, "a local model is currently answering requests"
	}
	if l.ActiveJobCount() > 0 {
		return true, "a local model download or start is in progress"
	}
	snap := l.Snapshot()
	if snap != nil {
		for _, row := range snap.Models {
			switch row.State {
			case "loaded", "loading", "downloading":
				return true, "a local model is running, starting, or downloading"
			}
		}
	}
	return false, ""
}

func (h *modelStorageHandler) getRelocator() *DirRelocator {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.relocator != nil {
		return h.relocator
	}
	source := ""
	if h.opts.Library != nil {
		source = h.opts.Library.ModelsDir()
	}
	r := NewDirRelocator(source, func() (bool, string) {
		if h.opts.Library == nil {
			return true, "local model library is unavailable"
		}
		return h.opts.Library.BusyForStorageChange()
	}, func(ctx context.Context, newDir string) error {
		return h.persistRelocation(ctx, newDir)
	})
	r.OnSwitched = func(ctx context.Context, newDir string) {
		h.applyBaseDir(ctx, filepath.Dir(newDir))
		r.SetSourceDir(newDir)
	}
	h.relocator = r
	return r
}

// resolveRelocationTarget maps a user-picked folder to the final models
// directory: a folder already named "models" becomes the models directory
// itself; any other folder becomes a container whose "models" subfolder is
// the new models directory (preserving the tool's <base_dir>/models layout).
func resolveRelocationTarget(modelsDir, picked string) (finalDir, newBaseDir string, err error) {
	trimmed := strings.TrimSpace(picked)
	if trimmed == "" || !filepath.IsAbs(trimmed) {
		return "", "", fmt.Errorf("%w: choose an absolute folder path", ErrRelocationInvalidPath)
	}
	cleaned := filepath.Clean(trimmed)
	final := cleaned
	if filepath.Base(cleaned) != "models" {
		final = filepath.Join(cleaned, "models")
	}
	source := modelsDir
	if resolved, rerr := filepath.EvalSymlinks(filepath.Clean(source)); rerr == nil {
		source = resolved
	}
	canonical, cerr := CanonicalizeRelocationTarget(source, final)
	if cerr != nil {
		return "", "", cerr
	}
	return canonical, filepath.Dir(canonical), nil
}

func (h *modelStorageHandler) persistRelocation(ctx context.Context, newModelsDir string) error {
	newBaseDir := filepath.Dir(newModelsDir)
	if h.opts.PersistBaseDir != nil {
		return h.opts.PersistBaseDir(ctx, newBaseDir)
	}
	// localmodels cannot import computerconfig (import cycle); the daemon
	// binary injects the atomic config switch via PersistBaseDir.
	return errors.New("models folder relocation config switch is not configured")
}

func (h *modelStorageHandler) applyBaseDir(ctx context.Context, newBaseDir string) {
	if h.opts.SwapBaseDir != nil {
		h.opts.SwapBaseDir(ctx, newBaseDir)
		return
	}
	lib := h.opts.Library
	if lib == nil || lib.toolHandle == nil {
		return
	}
	current := lib.currentTool()
	if current == nil {
		return
	}
	next := *current
	next.BaseDirectory = newBaseDir
	lib.toolHandle.Swap(&next)
	_ = ctx
	lib.Refresh(ctx)
	if lib.runtimeChanged != nil {
		lib.runtimeChanged()
	}
}

type modelStorageSnapshot struct {
	ModelsDir  string           `json:"models_dir"`
	BaseDir    string           `json:"base_dir,omitempty"`
	TotalBytes uint64           `json:"total_bytes"`
	FreeBytes  uint64           `json:"free_bytes"`
	Busy       bool             `json:"busy"`
	BusyDetail string           `json:"busy_detail,omitempty"`
	Relocation RelocationStatus `json:"relocation"`
}

func (h *modelStorageHandler) storageSnapshot(ctx context.Context) modelStorageSnapshot {
	lib := h.opts.Library
	modelsDir := ""
	baseDir := ""
	var total uint64
	busy := true
	busyDetail := "local model library is unavailable"
	if lib != nil {
		modelsDir = lib.ModelsDir()
		baseDir = lib.BaseDir()
		busy, busyDetail = lib.BusyForStorageChange()
		if snap := lib.Snapshot(); snap != nil {
			for _, row := range snap.Models {
				if row.Storage != nil && row.Storage.DiskBytes > 0 {
					total += row.Storage.DiskBytes
				} else {
					total += row.DownloadBytes
				}
			}
		}
	}
	freeBytes := uint64(0)
	if modelsDir != "" {
		if free, err := DiskFreeBytes(modelsDir); err == nil {
			freeBytes = free
		}
	}
	relocatorStatus := RelocationStatus{Phase: RelocationPhasePreflight, SourceDir: modelsDir}
	if h.relocator != nil {
		relocatorStatus = h.relocator.Status()
	}
	_ = ctx
	return modelStorageSnapshot{
		ModelsDir: modelsDir, BaseDir: baseDir, TotalBytes: total, FreeBytes: freeBytes,
		Busy: busy, BusyDetail: busyDetail, Relocation: relocatorStatus,
	}
}

func (h *modelStorageHandler) handleGetStorage(w http.ResponseWriter, ctx context.Context) {
	writeModelStorageOK(w, h.storageSnapshot(ctx))
}

type relocateRequest struct {
	TargetDir string `json:"target_dir"`
}

func decodeModelStorageJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	if r.Body == nil {
		writeModelStorageError(w, http.StatusBadRequest, "invalid_json", "Request body is required.")
		return false
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 16*1024+1))
	if err != nil {
		writeModelStorageError(w, http.StatusBadRequest, "invalid_json", "Failed to read request body.")
		return false
	}
	if len(raw) > 16*1024 {
		writeModelStorageError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "Request body is too large.")
		return false
	}
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		writeModelStorageError(w, http.StatusBadRequest, "invalid_json", "Invalid JSON payload.")
		return false
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		writeModelStorageError(w, http.StatusBadRequest, "invalid_json", "Unexpected trailing JSON payload.")
		return false
	}
	return true
}

func (h *modelStorageHandler) handlePreflight(w http.ResponseWriter, r *http.Request) {
	var req relocateRequest
	if !decodeModelStorageJSON(w, r, &req) {
		return
	}
	lib := h.opts.Library
	if lib == nil {
		writeModelStorageError(w, http.StatusServiceUnavailable, "library_unavailable", "Local model library is unavailable.")
		return
	}
	finalDir, _, err := resolveRelocationTarget(lib.ModelsDir(), req.TargetDir)
	if err != nil {
		writeRelocationError(w, err)
		return
	}
	preflight, err := h.getRelocator().Preflight(r.Context(), finalDir)
	if err != nil {
		writeRelocationError(w, err)
		return
	}
	writeModelStorageOK(w, preflight)
}

func (h *modelStorageHandler) handleRelocate(w http.ResponseWriter, r *http.Request) {
	var req relocateRequest
	if !decodeModelStorageJSON(w, r, &req) {
		return
	}
	lib := h.opts.Library
	if lib == nil {
		writeModelStorageError(w, http.StatusServiceUnavailable, "library_unavailable", "Local model library is unavailable.")
		return
	}
	finalDir, _, err := resolveRelocationTarget(lib.ModelsDir(), req.TargetDir)
	if err != nil {
		writeRelocationError(w, err)
		return
	}
	status, err := h.getRelocator().Start(r.Context(), finalDir)
	if err != nil {
		writeRelocationError(w, err)
		return
	}
	writeModelStorageOK(w, map[string]any{"accepted": true, "relocation": status})
}

func (h *modelStorageHandler) handleCancelRelocate(w http.ResponseWriter) {
	cancelled := false
	if h.relocator != nil {
		cancelled = h.relocator.Cancel()
	}
	relocatorStatus := RelocationStatus{Phase: RelocationPhasePreflight}
	if h.relocator != nil {
		relocatorStatus = h.relocator.Status()
	}
	writeModelStorageOK(w, map[string]any{"cancelled": cancelled, "relocation": relocatorStatus})
}

func writeRelocationError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrRelocationInProgress):
		writeModelStorageError(w, http.StatusConflict, "RELOCATION_IN_PROGRESS", err.Error())
	case errors.Is(err, ErrRelocationBusyModels):
		writeModelStorageError(w, http.StatusConflict, "MODELS_BUSY", err.Error())
	case errors.Is(err, ErrRelocationInsufficientSpace):
		writeModelStorageError(w, http.StatusConflict, "INSUFFICIENT_SPACE", err.Error())
	case errors.Is(err, ErrRelocationSymlinkEscape):
		writeModelStorageError(w, http.StatusConflict, "SYMLINK_ESCAPE", err.Error())
	case errors.Is(err, ErrRelocationInvalidPath):
		writeModelStorageError(w, http.StatusBadRequest, "INVALID_TARGET", err.Error())
	default:
		writeModelStorageError(w, http.StatusInternalServerError, "RELOCATE_FAILED", redact.Text(err.Error()))
	}
}

type trashDeleteRequest struct {
	ModelID   string `json:"model_id"`
	Permanent bool   `json:"permanent"`
}

func (h *modelStorageHandler) handleTrashDelete(w http.ResponseWriter, r *http.Request) {
	var req trashDeleteRequest
	if !decodeModelStorageJSON(w, r, &req) {
		return
	}
	lib := h.opts.Library
	if lib == nil {
		writeModelStorageError(w, http.StatusServiceUnavailable, "library_unavailable", "Local model library is unavailable.")
		return
	}
	result, err := lib.TrashDeleteModel(r.Context(), strings.TrimSpace(req.ModelID), req.Permanent)
	if err != nil {
		switch {
		case errors.Is(err, ErrModelStorageBusy):
			writeModelStorageError(w, http.StatusConflict, "MODEL_BUSY", err.Error())
		case errors.Is(err, ErrModelStorageNotFound):
			writeModelStorageError(w, http.StatusNotFound, "MODEL_NOT_FOUND", err.Error())
		case errors.Is(err, ErrModelTrashUnavailable), errors.Is(err, ErrTrashUnavailable), errors.Is(err, ErrModelStorageUnknown):
			writeModelStorageError(w, http.StatusConflict, "TRASH_UNAVAILABLE", err.Error())
		case errors.Is(err, ErrModelTrashPathRejected), errors.Is(err, ErrTrashInvalidPath):
			writeModelStorageError(w, http.StatusConflict, "PATH_REJECTED", err.Error())
		default:
			writeModelStorageError(w, http.StatusInternalServerError, "TRASH_DELETE_FAILED", redact.Text(err.Error()))
		}
		return
	}
	writeModelStorageOK(w, result)
}

// TrashDeleteModel permanently removes a model (permanent=true, via the
// authoritative localmodels remove) or moves its files to the OS Trash
// (permanent=false, the default) and then reconciles the library record.
// It refuses busy models and fails closed when Trash cannot accept the
// files: it never permanently deletes files on the Trash path.
func (l *Library) TrashDeleteModel(ctx context.Context, modelID string, permanent bool) (TrashDeleteResult, error) {
	result := TrashDeleteResult{ModelID: modelID, Permanent: permanent}
	if !ValidModelID(modelID) {
		return result, ErrModelStorageNotFound
	}
	if busy, detail := l.BusyForStorageChange(); busy {
		_ = detail
		// A busy *other* model does not block deleting this idle one; only
		// this model's own state or active leases/jobs do. Re-check narrowly.
		if own := l.modelBusyForDelete(modelID); own {
			return result, ErrModelStorageBusy
		}
	}
	snap := l.Snapshot()
	if snap == nil || !snap.Available {
		l.Refresh(ctx)
		snap = l.Snapshot()
	}
	var row *wire.LocalModel
	if snap != nil {
		for i := range snap.Models {
			if snap.Models[i].ID == modelID {
				row = &snap.Models[i]
				break
			}
		}
	}
	if row == nil {
		return result, ErrModelStorageNotFound
	}
	switch row.State {
	case "loaded", "loading", "downloading":
		return result, ErrModelStorageBusy
	}
	if l.ActiveInferenceLeaseCount() > 0 && l.modelLeaseActive(modelID) {
		return result, ErrModelStorageBusy
	}
	result.FreedBytes = row.DownloadBytes
	if row.Storage != nil && row.Storage.DiskBytes > 0 {
		result.FreedBytes = row.Storage.DiskBytes
	}

	if permanent {
		refusal, _ := l.Act(ctx, Action{Name: ActionRemove, Model: modelID}, time.Now().Add(3*time.Minute))
		if refusal != nil {
			if refusal.Code == CodeModelBusy {
				return result, ErrModelStorageBusy
			}
			return result, fmt.Errorf("permanent delete refused (%s)", refusal.Code)
		}
		result.Trashed = false
		return result, nil
	}

	targets, err := l.resolveModelTrashTargets(ctx, modelID, *row)
	if err != nil {
		return result, err
	}
	type moved struct{ dest, src string }
	var done []moved
	for _, target := range targets {
		dest, merr := MoveToOSTrash(ctx, target)
		if merr != nil {
			for i := len(done) - 1; i >= 0; i-- {
				_ = RestoreFromTrashBestEffort(done[i].dest, done[i].src)
			}
			if errors.Is(merr, ErrTrashInvalidPath) {
				return result, ErrModelTrashPathRejected
			}
			if errors.Is(merr, ErrTrashUnavailable) {
				return result, fmt.Errorf("%w: %v", ErrModelTrashUnavailable, merr)
			}
			return result, merr
		}
		done = append(done, moved{dest: dest, src: target})
	}
	result.Trashed = true
	// Reconcile the library record through the authoritative remove. The
	// multi-GB files are already recoverable in Trash; the remove can only
	// prune records/caches now. A refusal here is a warning, not data loss.
	refusal, _ := l.Act(ctx, Action{Name: ActionRemove, Model: modelID}, time.Now().Add(3*time.Minute))
	l.Refresh(ctx)
	if refusal != nil {
		result.Warning = "files_moved_record_cleanup_pending"
		if after := l.Snapshot(); after != nil {
			for _, still := range after.Models {
				if still.ID == modelID && still.State == "idle" && still.Storage != nil && still.Storage.FilesPresent {
					result.Warning = "files_moved_record_cleanup_pending"
				}
			}
		}
	}
	return result, nil
}

func (l *Library) modelBusyForDelete(modelID string) bool {
	if l.ActiveJobCount() > 0 || l.ActiveInferenceLeaseCount() > 0 {
		return true
	}
	snap := l.Snapshot()
	if snap != nil {
		for _, row := range snap.Models {
			if row.ID == modelID {
				switch row.State {
				case "loaded", "loading", "downloading":
					return true
				}
			}
		}
	}
	return false
}

func (l *Library) modelLeaseActive(modelID string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	act, ok := l.activity[modelID]
	return ok && act != nil && act.activeLeases > 0
}

// resolveModelTrashTargets computes the exact on-disk paths to trash for a
// model from its authoritative storage inventory, validating canonical
// containment under the managed base directory. Shared files are never
// included. Unknown inventories fail closed.
func (l *Library) resolveModelTrashTargets(ctx context.Context, modelID string, row wire.LocalModel) ([]string, error) {
	tool := l.currentTool()
	if tool == nil || strings.TrimSpace(tool.BaseDirectory) == "" {
		return nil, ErrModelStorageUnknown
	}
	baseDir := filepath.Clean(tool.BaseDirectory)
	modelsDir := filepath.Join(baseDir, "models")
	canonBase := canonicalExistingPath(baseDir)

	validate := func(p string) (string, error) {
		cleaned := filepath.Clean(strings.TrimSpace(p))
		if cleaned == "" || !filepath.IsAbs(cleaned) {
			return "", ErrModelTrashPathRejected
		}
		info, err := os.Lstat(cleaned)
		if err != nil {
			return "", ErrModelTrashPathRejected
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return "", ErrModelTrashPathRejected
		}
		resolved, err := filepath.EvalSymlinks(cleaned)
		if err != nil {
			return "", ErrModelTrashPathRejected
		}
		resolved = filepath.Clean(resolved)
		if resolved == canonBase || resolved == filepath.Clean(modelsDir) || resolved == canonicalExistingPath(modelsDir) {
			return "", ErrModelTrashPathRejected
		}
		if !pathWithinRoot(resolved, canonBase) {
			return "", ErrModelTrashPathRejected
		}
		// Return the cleaned (non-resolved) path for the move itself: the
		// lexical path is what the user sees in Trash restore flows, and we
		// have proven its canonical form stays inside the managed root.
		return cleaned, nil
	}

	var targets []string
	seen := map[string]bool{}
	add := func(p string) error {
		v, err := validate(p)
		if err != nil {
			return err
		}
		if !seen[v] {
			seen[v] = true
			targets = append(targets, v)
		}
		return nil
	}

	storage := row.Storage
	if storage != nil && storage.DedicatedDir && strings.TrimSpace(storage.Dir) != "" {
		if err := add(storage.Dir); err != nil {
			return nil, err
		}
	} else if storage != nil {
		for _, f := range storage.Files {
			if f.Shared || !f.Present {
				continue
			}
			if err := add(f.Path); err != nil {
				return nil, err
			}
		}
	}
	// Per-model deployment directory (when the disk record describes one and
	// it stays inside the managed base) is always safe to trash with the
	// model files: it holds this model's deployment state only.
	if _, rec, found := findDiskModelByID(tool.StateDirectory, modelID); found {
		deploy := strings.TrimSpace(rec.DeployDir)
		if deploy != "" {
			if err := add(deploy); err != nil && len(targets) == 0 {
				return nil, err
			}
		}
	}
	if len(targets) == 0 {
		if storage == nil {
			return nil, ErrModelStorageUnknown
		}
		return nil, ErrModelTrashUnavailable
	}
	_ = ctx
	return targets, nil
}

func canonicalExistingPath(p string) string {
	cleaned := filepath.Clean(p)
	if resolved, err := filepath.EvalSymlinks(cleaned); err == nil {
		return filepath.Clean(resolved)
	}
	return cleaned
}

func pathWithinRoot(child, root string) bool {
	rel, err := filepath.Rel(filepath.Clean(root), filepath.Clean(child))
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func writeModelStorageOK(w http.ResponseWriter, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "data": data})
}

func writeModelStorageError(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":    false,
		"error": map[string]any{"code": code, "message": message},
	})
}
