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
	ErrModelStorageBusy         = errors.New("a local model is running or downloading; stop it before continuing")
	ErrModelStorageNotFound     = errors.New("local model not found")
	ErrModelTrashUnavailable    = errors.New("OS Trash is unavailable for this model's files on this drive")
	ErrModelTrashPathRejected   = errors.New("model files are outside the managed models folder and were not touched")
	ErrModelStorageUnknown      = errors.New("this computer's localmodels version does not describe where the model files are")
	ErrDeleteOutcomeUnconfirmed = errors.New("permanent delete outcome is unconfirmed; verify the model state before retrying")
)

// trashDeleteActTimeout bounds the authoritative permanent-delete call.
var trashDeleteActTimeout = 3 * time.Minute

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
	opts         ModelStorageOptions
	referencesMu sync.Mutex
	mu           sync.Mutex
	relocator    *DirRelocator
}

// NewModelStorageHTTPHandler mounts the owner-only control-socket endpoints
// for safe local-model Trash deletion and one-click models-folder relocation:
//
//	GET  /v1/local-models/storage
//	POST /v1/local-models/storage/preflight (alias of the relocate spelling)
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
	case "/v1/local-models/storage/reuse":
		h.serveReuse(w, r)
	case "/v1/local-models/storage":
		if r.Method != http.MethodGet {
			writeModelStorageError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only GET is allowed for model storage.")
			return
		}
		h.handleGetStorage(timeoutCtx, w)
	case "/v1/local-models/storage/preflight", "/v1/local-models/storage/relocate/preflight":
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
	return l.modelsDirForSnapshot(l.Snapshot())
}

// modelsDirForSnapshot derives the authoritative weights root for snap using
// snap.Host.ModelsDir when reported, falling back to <base_dir>/models. Does
// not acquire l.mu; safe to call both off-lock and inside l.mu-fenced sections.
func (l *Library) modelsDirForSnapshot(snap *wire.LocalModelsSnapshot) string {
	if l == nil {
		return ""
	}
	if snap != nil && snap.Host != nil {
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

// existingRelocator returns the lazily created relocator, or nil when it has
// not been created yet. It never creates one and is safe for concurrent use.
func (h *modelStorageHandler) existingRelocator() *DirRelocator {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.relocator
}

func (h *modelStorageHandler) planRelocation(picked string) (*DirRelocator, string, error) {
	// Only the tool's <base>/models tree follows a base_directory switch.
	// An independent backend may also publish a host directory.
	lib := h.opts.Library
	base, reported := lib.BaseDir(), lib.ModelsDir()
	source := filepath.Join(base, "models")
	if !filepath.IsAbs(base) || !filepath.IsAbs(reported) || !pathsEqual(canonicalizePath(source), canonicalizePath(reported)) {
		return nil, "", fmt.Errorf("%w: no matching managed models folder", ErrRelocationInvalidPath)
	}
	target, _, err := resolveRelocationTarget(source, picked)
	if err != nil {
		return nil, "", err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.relocator != nil {
		if !pathsEqual(h.relocator.currentSourceDir(), source) {
			return nil, "", fmt.Errorf("%w: managed models folder changed", ErrRelocationInvalidPath)
		}
		return h.relocator, target, nil
	}
	r := NewDirRelocator(source, lib.BusyForStorageChange, h.persistRelocation)
	r.OnSwitched = func(ctx context.Context, newDir string) {
		h.applyBaseDir(ctx, filepath.Dir(newDir))
		r.SetSourceDir(newDir)
	}
	h.relocator = r
	return r, target, nil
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
			total = physicalStorageTotal(snap.Models)
		}
	}
	freeBytes := uint64(0)
	if modelsDir != "" {
		if free, err := DiskFreeBytes(modelsDir); err == nil {
			freeBytes = free
		}
	}
	relocatorStatus := RelocationStatus{Phase: RelocationPhasePreflight, SourceDir: modelsDir}
	if existing := h.existingRelocator(); existing != nil {
		relocatorStatus = existing.Status()
	}
	_ = ctx
	return modelStorageSnapshot{
		ModelsDir: modelsDir, BaseDir: baseDir, TotalBytes: total, FreeBytes: freeBytes,
		Busy: busy, BusyDetail: busyDetail, Relocation: relocatorStatus,
	}
}

// physicalStorageTotal sums only files that are present on disk right now,
// deduplicated by physical file identity (dev+ino, falling back to the
// cleaned path where identity is unavailable). Absent models and download
// estimates contribute 0.
func physicalStorageTotal(models []wire.LocalModel) uint64 {
	seen := map[string]bool{}
	var total uint64
	for _, row := range models {
		total += physicalFileBytes(row.Storage, seen)
	}
	return total
}

func physicalFileBytes(storage *wire.LocalModelStorage, seen map[string]bool) uint64 {
	if storage == nil {
		return 0
	}
	var total uint64
	for _, file := range storage.Files {
		if !file.Present {
			continue
		}
		cleaned := filepath.Clean(strings.TrimSpace(file.Path))
		if cleaned == "" {
			continue
		}
		info, err := os.Lstat(cleaned)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		key := physicalFileKey(cleaned, info)
		if seen[key] {
			continue
		}
		seen[key] = true
		total += uint64(info.Size())
	}
	return total
}

// physicalFileKey identifies a physical file for deduplication: OS file
// identity (dev+ino) where available, else the cleaned path.
func physicalFileKey(cleaned string, info os.FileInfo) string {
	dev, ino := fileIdentityOf(info)
	if ino != 0 {
		return fmt.Sprintf("%d:%d", dev, ino)
	}
	return cleaned
}

type freedCandidate struct {
	path       string
	size       uint64
	nlink      uint32
	nlinkKnown bool
}

// permanentFreedCandidates lists the model's exclusive present files on
// disk, deduplicated by physical identity. Shared files are excluded: their
// bytes are retained for other models and never credited as reclaimed.
func permanentFreedCandidates(storage *wire.LocalModelStorage) []freedCandidate {
	if storage == nil {
		return nil
	}
	seen := map[string]bool{}
	var candidates []freedCandidate
	for _, file := range storage.Files {
		if !file.Present || file.Shared {
			continue
		}
		cleaned := filepath.Clean(strings.TrimSpace(file.Path))
		if cleaned == "" {
			continue
		}
		info, err := os.Lstat(cleaned)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		key := physicalFileKey(cleaned, info)
		if seen[key] {
			continue
		}
		seen[key] = true
		nlink, known := fileLinkCount(info)
		candidates = append(candidates, freedCandidate{path: cleaned, size: uint64(info.Size()), nlink: nlink, nlinkKnown: known})
	}
	return candidates
}

// verifiedFreedBytes credits only candidates proven to be the last hard
// link (nlink == 1 where the OS exposes it) and confirmed gone after the
// permanent-delete action. Retained shared links and unverifiable counts
// earn no reclaimed-space claim.
func verifiedFreedBytes(candidates []freedCandidate) uint64 {
	var total uint64
	for _, candidate := range candidates {
		if !candidate.nlinkKnown || candidate.nlink != 1 {
			continue
		}
		if _, err := os.Lstat(candidate.path); os.IsNotExist(err) {
			total += candidate.size
		}
	}
	return total
}

func (h *modelStorageHandler) handleGetStorage(ctx context.Context, w http.ResponseWriter) {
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
	relocator, finalDir, err := h.planRelocation(req.TargetDir)
	if err != nil {
		writeRelocationError(w, err)
		return
	}
	preflight, err := relocator.Preflight(r.Context(), finalDir)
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
	relocator, finalDir, err := h.planRelocation(req.TargetDir)
	if err != nil {
		writeRelocationError(w, err)
		return
	}
	status, err := relocator.Start(r.Context(), finalDir)
	if err != nil {
		writeRelocationError(w, err)
		return
	}
	writeModelStorageOK(w, map[string]any{"accepted": true, "relocation": status})
}

func (h *modelStorageHandler) handleCancelRelocate(w http.ResponseWriter) {
	cancelled := false
	if existing := h.existingRelocator(); existing != nil {
		cancelled = existing.Cancel()
	}
	relocatorStatus := RelocationStatus{Phase: RelocationPhasePreflight}
	if existing := h.existingRelocator(); existing != nil {
		relocatorStatus = existing.Status()
	}
	writeModelStorageOK(w, map[string]any{"cancelled": cancelled, "relocation": relocatorStatus})
}

func writeRelocationError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrRelocationInProgress):
		writeModelStorageError(w, http.StatusConflict, "RELOCATION_IN_PROGRESS", err.Error())
	case errors.Is(err, ErrStorageMutationBusy):
		writeModelStorageError(w, http.StatusConflict, "STORAGE_BUSY", err.Error())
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
		case errors.Is(err, ErrDeleteOutcomeUnconfirmed):
			writeModelStorageError(w, http.StatusGatewayTimeout, "DELETE_OUTCOME_UNCONFIRMED", err.Error())
		case errors.Is(err, ErrStorageMutationBusy):
			writeModelStorageError(w, http.StatusConflict, "STORAGE_BUSY", err.Error())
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
	if l.modelBusyForDelete(modelID) {
		return result, ErrModelStorageBusy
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
	reservation := tryAcquireStorageReservation()
	if reservation == nil {
		return result, ErrStorageMutationBusy
	}
	defer reservation.release()
	if l.modelBusyForDelete(modelID) {
		return result, ErrModelStorageBusy
	}
	if permanent {
		candidates := permanentFreedCandidates(row.Storage)
		refusal, answered := l.Act(ctx, Action{Name: ActionRemove, Model: modelID}, time.Now().Add(trashDeleteActTimeout))
		if !answered {
			// Answer 504 immediately; schedule a lifecycle-tracked async
			// refresh so the model list converges without delaying the
			// unconfirmed response or outliving Library.Close.
			l.RefreshAsync()
			return result, ErrDeleteOutcomeUnconfirmed
		}
		if refusal != nil {
			if refusal.Code == CodeModelBusy {
				return result, ErrModelStorageBusy
			}
			return result, fmt.Errorf("permanent delete refused (%s)", refusal.Code)
		}
		result.FreedBytes = verifiedFreedBytes(candidates)
		result.Trashed = false
		return result, nil
	}
	// Trash frees no disk until the user empties Trash; report 0 reclaimed.
	result.FreedBytes = 0

	targets, err := l.resolveModelTrashTargets(ctx, modelID, *row)
	if err != nil {
		return result, err
	}
	if l.modelBusyForDelete(modelID) {
		return result, ErrModelStorageBusy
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
				return result, fmt.Errorf("%w: %w", ErrModelTrashUnavailable, merr)
			}
			return result, merr
		}
		done = append(done, moved{dest: dest, src: target})
	}
	result.Trashed = true
	// Metadata-only reconciliation: prune the catalog records without ever
	// invoking the permanent-delete command (the weights are recoverable in
	// Trash). Any failure is surfaced as a pending-cleanup warning, never
	// hidden behind a clean success.
	if err := l.pruneModelDiskRecords(modelID); err != nil {
		_ = err
		result.Warning = "files_moved_record_cleanup_pending"
	}
	l.Refresh(ctx)
	if l.modelStillPresentWithFiles(modelID) {
		result.Warning = "files_moved_record_cleanup_pending"
	}
	return result, nil
}

func (l *Library) modelBusyForDelete(modelID string) bool {
	if l == nil {
		return true
	}
	l.mu.Lock()
	_, inProcJob := l.jobs[modelID]
	preLaunching := l.activePreLaunch > 0 || l.activeUpgradeLaunches > 0
	hasUpgrade := l.hasPendingOrActiveEngineUpgradeLocked(modelID)
	unloading := l.isUnloadingLocked(modelID)
	act := l.activity[modelID]
	hasLease := act != nil && act.activeLeases > 0
	l.mu.Unlock()
	if inProcJob || preLaunching || hasUpgrade || unloading || hasLease {
		return true
	}
	if isModelBusyWithAdoptedDiskJob(l, modelID) {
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

// maxTrashInventoryFiles mirrors the sanitizeStorage cap: an inventory at
// the cap may be truncated and can never prove complete ownership.
const maxTrashInventoryFiles = 256

// resolveModelTrashTargets computes the exact on-disk paths to trash for a
// model, requiring a complete authoritative inventory of exclusive weight
// files inside the canonical models directory. Missing, truncated, shared,
// or unverifiable inventories fail closed; a deployment directory alone is
// never sufficient proof of weight ownership.
func (l *Library) resolveModelTrashTargets(ctx context.Context, modelID string, row wire.LocalModel) ([]string, error) {
	tool := l.currentTool()
	if tool == nil || strings.TrimSpace(tool.BaseDirectory) == "" {
		return nil, ErrModelStorageUnknown
	}
	modelsDir := l.ModelsDir()
	if modelsDir == "" {
		return nil, ErrModelStorageUnknown
	}
	canonModels := canonicalExistingPath(modelsDir)
	if info, err := os.Lstat(canonModels); err != nil || !info.IsDir() {
		return nil, ErrModelStorageUnknown
	}

	validateInModels := func(p string) (string, error) {
		cleaned := filepath.Clean(strings.TrimSpace(p))
		if cleaned == "" || !filepath.IsAbs(cleaned) {
			return "", ErrModelTrashPathRejected
		}
		info, err := os.Lstat(cleaned)
		if err != nil {
			return "", fmt.Errorf("%w: model file is missing on disk", ErrModelStorageUnknown)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return "", ErrModelTrashPathRejected
		}
		resolved, err := filepath.EvalSymlinks(cleaned)
		if err != nil {
			return "", ErrModelTrashPathRejected
		}
		resolved = filepath.Clean(resolved)
		if resolved == canonModels || !pathWithinRoot(resolved, canonModels) {
			return "", ErrModelTrashPathRejected
		}
		return cleaned, nil
	}

	storage := row.Storage
	if storage == nil {
		return nil, ErrModelStorageUnknown
	}
	if len(storage.Files) >= maxTrashInventoryFiles {
		return nil, fmt.Errorf("%w: model file inventory is incomplete; refusing Trash delete", ErrModelStorageUnknown)
	}
	if !storage.FilesPresent || len(storage.Files) == 0 {
		return nil, ErrModelStorageUnknown
	}
	// Any present shared file breaks exclusive ownership proof on both the
	// dedicated-dir and file-list branches.
	for _, file := range storage.Files {
		if file.Present && file.Shared {
			return nil, fmt.Errorf("%w: model files are shared with other models; refusing Trash delete", ErrModelStorageUnknown)
		}
	}
	// Require the canonical primary weights file itself: a live, regular,
	// exclusive inventory entry whose path matches PrimaryPath (compared
	// both lexically and canonically inside the models directory).
	if err := verifyPrimaryWeights(storage, canonModels); err != nil {
		return nil, err
	}

	var targets []string
	seen := map[string]bool{}
	add := func(p string) error {
		v, err := validateInModels(p)
		if err != nil {
			return err
		}
		if !seen[v] {
			seen[v] = true
			targets = append(targets, v)
		}
		return nil
	}

	if storage.DedicatedDir {
		if strings.TrimSpace(storage.Dir) == "" {
			return nil, ErrModelStorageUnknown
		}
		dir := filepath.Clean(strings.TrimSpace(storage.Dir))
		info, err := os.Lstat(dir)
		if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return nil, ErrModelStorageUnknown
		}
		if err := add(dir); err != nil {
			return nil, err
		}
		// Prove every contained file belongs exclusively to this model:
		// walk the folder and require each regular file to be a present,
		// exclusive inventory entry inside the dedicated directory.
		if err := verifyDedicatedDirOwnership(ctx, dir, storage); err != nil {
			return nil, err
		}
	} else {
		exclusive := 0
		for _, file := range storage.Files {
			if !file.Present {
				continue
			}
			cleaned := filepath.Clean(strings.TrimSpace(file.Path))
			info, err := os.Lstat(cleaned)
			if err != nil {
				return nil, fmt.Errorf("%w: listed model file is missing on disk", ErrModelStorageUnknown)
			}
			if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || !hasSingleHardLink(info) {
				return nil, ErrModelTrashPathRejected
			}
			if err := add(cleaned); err != nil {
				return nil, err
			}
			exclusive++
		}
		if exclusive == 0 {
			return nil, ErrModelStorageUnknown
		}
	}

	// Deployment directories are deliberately omitted: plan.service.deploy_dir
	// carries no proof of model-specific ownership (it may name a shared
	// parent such as the models folder itself), so Trash never moves it.
	// Orphaned deployment state is small and the catalog prune below still
	// removes the model record.
	if len(targets) == 0 {
		return nil, ErrModelStorageUnknown
	}
	return targets, nil
}

// verifyPrimaryWeights proves the canonical PrimaryPath is a live regular
// exclusive weights entry inside the canonical models directory.
func verifyPrimaryWeights(storage *wire.LocalModelStorage, canonModels string) error {
	primary := strings.TrimSpace(storage.PrimaryPath)
	if primary == "" || !filepath.IsAbs(primary) {
		return fmt.Errorf("%w: model has no canonical primary weights path; refusing Trash delete", ErrModelStorageUnknown)
	}
	cleanPrimary := filepath.Clean(primary)
	info, err := os.Lstat(cleanPrimary)
	if err != nil {
		return fmt.Errorf("%w: primary weights file is missing on disk; refusing Trash delete", ErrModelStorageUnknown)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || !hasSingleHardLink(info) {
		return ErrModelTrashPathRejected
	}
	resolved, err := filepath.EvalSymlinks(cleanPrimary)
	if err != nil {
		return ErrModelTrashPathRejected
	}
	if resolved == canonModels || !pathWithinRoot(filepath.Clean(resolved), canonModels) {
		return ErrModelTrashPathRejected
	}
	canonPrimary := filepath.Clean(resolved)
	for _, file := range storage.Files {
		if !file.Present || file.Role != "weights" {
			continue
		}
		cleaned := filepath.Clean(strings.TrimSpace(file.Path))
		if cleaned == cleanPrimary || canonicalExistingPath(cleaned) == canonPrimary {
			if file.Shared {
				return fmt.Errorf("%w: primary weights file is shared; refusing Trash delete", ErrModelStorageUnknown)
			}
			return nil
		}
	}
	return fmt.Errorf("%w: no exclusive primary weights entry matches the canonical path; refusing Trash delete", ErrModelStorageUnknown)
}

// verifyDedicatedDirOwnership walks a dedicated models directory and proves
// every contained regular file is a present, exclusive inventory entry for
// this model inside that directory. Foreign, shared, symlinked, or
// out-of-scope entries refuse the Trash delete.
func verifyDedicatedDirOwnership(ctx context.Context, dir string, storage *wire.LocalModelStorage) error {
	inventory := map[string]bool{}
	canonDir := canonicalExistingPath(dir)
	for _, file := range storage.Files {
		if !file.Present {
			continue
		}
		cleaned := filepath.Clean(strings.TrimSpace(file.Path))
		info, err := os.Lstat(cleaned)
		if err != nil {
			return fmt.Errorf("%w: listed model file is missing on disk", ErrModelStorageUnknown)
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || !hasSingleHardLink(info) {
			return ErrModelTrashPathRejected
		}
		canon := canonicalExistingPath(cleaned)
		if canon == canonDir || !pathWithinRoot(canon, canonDir) {
			return fmt.Errorf("%w: dedicated inventory entry is outside the model folder", ErrModelStorageUnknown)
		}
		inventory[canon] = true
	}
	walked := map[string]bool{}
	walkErr := filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return fmt.Errorf("%w: cannot inspect model files", ErrModelStorageUnknown)
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if d.Type()&os.ModeSymlink != 0 {
			return ErrModelTrashPathRejected
		}
		if d.IsDir() {
			return nil
		}
		if !d.Type().IsRegular() {
			return ErrModelTrashPathRejected
		}
		if fInfo, fErr := d.Info(); fErr != nil || !hasSingleHardLink(fInfo) {
			return ErrModelTrashPathRejected
		}
		canon := canonicalExistingPath(filepath.Clean(path))
		walked[canon] = true
		if !inventory[canon] {
			return fmt.Errorf("%w: model folder contains a file that is not proven exclusive to this model", ErrModelStorageUnknown)
		}
		return nil
	})
	if walkErr != nil {
		return walkErr
	}
	for canon := range inventory {
		if !walked[canon] {
			return fmt.Errorf("%w: listed model file is not present in the model folder", ErrModelStorageUnknown)
		}
	}
	return nil
}

// modelStillPresentWithFiles reports whether the refreshed snapshot still
// lists the model with its files present after Trash reconciliation.
func (l *Library) modelStillPresentWithFiles(modelID string) bool {
	snap := l.Snapshot()
	if snap == nil {
		return false
	}
	for _, row := range snap.Models {
		if row.ID == modelID && row.Storage != nil && row.Storage.FilesPresent {
			return true
		}
	}
	return false
}

// pruneModelDiskRecords removes the model's catalog records from the
// on-disk mirrors (runtime-index.json and library/models/*.json) without
// touching model files. It reports an error when no record could be pruned
// so the caller can surface a pending-cleanup warning.
func (l *Library) pruneModelDiskRecords(modelID string) error {
	tool := l.currentTool()
	if tool == nil || strings.TrimSpace(tool.StateDirectory) == "" {
		return errors.New("localmodels state directory is unavailable")
	}
	stateDir := filepath.Clean(tool.StateDirectory)
	pruned := false
	var failures []error

	modelsDir := filepath.Join(stateDir, "library", "models")
	entries, readErr := os.ReadDir(modelsDir)
	if readErr != nil && !os.IsNotExist(readErr) {
		failures = append(failures, fmt.Errorf("read per-model records: %w", readErr))
	}
	for _, entry := range entries {
		if entry.IsDir() || !isSafeJSONEntryName(entry.Name()) {
			continue
		}
		path := filepath.Join(modelsDir, entry.Name())
		info, err := os.Lstat(path)
		if err != nil {
			if !os.IsNotExist(err) {
				failures = append(failures, fmt.Errorf("stat per-model record %s: %w", entry.Name(), err))
			}
			continue
		}
		if !info.Mode().IsRegular() {
			failures = append(failures, fmt.Errorf("per-model record %s is not a regular file", entry.Name()))
			continue
		}
		raw, err := readBounded(path, maxDeployRecordBytes)
		if err != nil {
			failures = append(failures, fmt.Errorf("read per-model record %s: %w", entry.Name(), err))
			continue
		}
		var doc struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			failures = append(failures, fmt.Errorf("decode per-model record %s: %w", entry.Name(), err))
			continue
		}
		if strings.TrimSpace(doc.ID) != modelID {
			continue
		}
		if err := os.Remove(path); err != nil {
			failures = append(failures, fmt.Errorf("remove per-model record %s: %w", entry.Name(), err))
		} else {
			pruned = true
		}
	}

	indexPath := filepath.Join(stateDir, runtimeIndexFilename)
	if info, err := os.Lstat(indexPath); err == nil && info.Mode().IsRegular() {
		prunedIndex, indexErr := pruneRuntimeIndexRecord(indexPath, modelID)
		if indexErr != nil {
			failures = append(failures, indexErr)
		}
		pruned = pruned || prunedIndex
	}
	if len(failures) > 0 {
		return errors.Join(failures...)
	}
	if !pruned {
		return errors.New("no on-disk catalog record found to prune")
	}
	return nil
}

func pruneRuntimeIndexRecord(indexPath, modelID string) (bool, error) {
	raw, err := readBounded(indexPath, maxRuntimeIndexBytes+1)
	if err != nil {
		return false, fmt.Errorf("read runtime index: %w", err)
	}
	if len(raw) > maxRuntimeIndexBytes {
		return false, errors.New("runtime index is too large to prune safely")
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return false, fmt.Errorf("decode runtime index: %w", err)
	}
	var schema string
	if err := json.Unmarshal(fields["schema"], &schema); err != nil || schema != runtimeIndexSchemaV1 {
		return false, errors.New("runtime index schema is unsupported; cannot confirm prune")
	}
	var models []map[string]json.RawMessage
	if err := json.Unmarshal(fields["models"], &models); err != nil {
		return false, fmt.Errorf("decode runtime index models: %w", err)
	}
	kept := make([]map[string]json.RawMessage, 0, len(models))
	for _, entry := range models {
		var id string
		_ = json.Unmarshal(entry["id"], &id)
		if strings.TrimSpace(id) == modelID {
			continue
		}
		kept = append(kept, entry)
	}
	if len(kept) == len(models) {
		return false, nil
	}
	encodedModels, err := json.Marshal(kept)
	if err != nil {
		return false, fmt.Errorf("encode pruned runtime index: %w", err)
	}
	fields["models"] = encodedModels
	encoded, err := json.MarshalIndent(fields, "", "  ")
	if err != nil {
		return false, fmt.Errorf("encode pruned runtime index: %w", err)
	}
	encoded = append(encoded, '\n')
	if err := writeFileAtomically(indexPath, encoded); err != nil {
		return false, fmt.Errorf("write pruned runtime index: %w", err)
	}
	return true, nil
}

func writeFileAtomically(path string, data []byte) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".linger-record-prune-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Chmod(tmpName, 0o600); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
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
