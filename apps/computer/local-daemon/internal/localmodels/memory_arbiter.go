package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	// CodeMemoryArbiterExclusiveLeaseActive is the structured refusal code
	// returned when an active or pending ExclusiveLease blocks competing LLM
	// loads or active inference execution.
	CodeMemoryArbiterExclusiveLeaseActive = "MEMORY_ARBITER_EXCLUSIVE_LEASE_ACTIVE"
	// CodeMemoryArbiterInsufficientHeadroom is the structured refusal code
	// returned when remaining unified memory headroom cannot fit an incoming
	// LLM or auxiliary model load.
	CodeMemoryArbiterInsufficientHeadroom = "MEMORY_ARBITER_INSUFFICIENT_HEADROOM"

	// DefaultAuxiliaryModelFallbackBytes is the conservative non-zero unified
	// memory floor assigned to an active loaded auxiliary/embedding model whose
	// engine omitted both VRAM and disk size metadata, so auxiliary models are
	// never silently accounted as 0 bytes.
	DefaultAuxiliaryModelFallbackBytes uint64 = 750_000_000
)

type memoryArbiterUnloadTokenKey struct{}

// WithMemoryArbiterUnloadToken attaches an arbiter-owned unload barrier token
// to ctx so downstream Library unload handlers executing on behalf of
// MemoryArbiter join the same atomic unload barrier without self-rejecting.
func WithMemoryArbiterUnloadToken(ctx context.Context, token uint64) context.Context {
	if ctx == nil || token == 0 {
		return ctx
	}
	return context.WithValue(ctx, memoryArbiterUnloadTokenKey{}, token)
}

// MemoryArbiterUnloadToken extracts an arbiter-owned unload barrier token from
// ctx, returning 0 when absent.
func MemoryArbiterUnloadToken(ctx context.Context) uint64 {
	if ctx == nil {
		return 0
	}
	tok, _ := ctx.Value(memoryArbiterUnloadTokenKey{}).(uint64)
	return tok
}

// MemoryAdmissionRequest describes an incoming local model load admission
// request evaluated by the centralized unified-memory arbiter.
type MemoryAdmissionRequest struct {
	ModelID               string
	EstimatedBytes        uint64
	Pinned                bool
	DisallowResidentEvict bool
	UnloadModelIDs        []string
}

// MemoryAdmissionGrant represents an active task-bound unified-memory
// reservation held by a Library load task until terminal publication or
// rollback. Release must be idempotent and safe to call on nil receivers.
type MemoryAdmissionGrant interface {
	Release()
}

// MemoryArbiterGuard gates local model loads, already-loaded inference
// execution leases, and speculative prefix warm-ups against unified-memory
// budgets and exclusive multimodal leases.
type MemoryArbiterGuard interface {
	AdmitModelLoad(ctx context.Context, req MemoryAdmissionRequest) (MemoryAdmissionGrant, error)
	AllowModelExecution(modelID string, pinned bool) error
	AllowSpeculativeWarmup() bool
}

// AuxiliaryModelFootprint describes a loaded non-chat auxiliary model (such as
// an oMLX embedding model) tracked outside the primary chat model rows.
type AuxiliaryModelFootprint struct {
	ID          string
	Engine      string
	MemoryBytes uint64
	Pinned      bool
	State       string
}

type memoryArbiterErrorCarrier interface {
	MemoryArbiterCode() string
	MemoryArbiterRetryable() bool
}

type memoryArbiterHolder struct {
	guard MemoryArbiterGuard
}

// IsMemoryArbiterRefusalCode reports whether code is a structured MemoryArbiter
// refusal code (matching both canonical UPPER_SNAKE and HTTP lower_snake forms).
func IsMemoryArbiterRefusalCode(code string) bool {
	switch strings.ToUpper(strings.TrimSpace(code)) {
	case CodeMemoryArbiterExclusiveLeaseActive, CodeMemoryArbiterInsufficientHeadroom:
		return true
	default:
		return false
	}
}

// IsMemoryArbiterError inspects err via structured types (never prose matching)
// and reports whether it represents a MemoryArbiter denial, returning its
// canonical structured refusal code and retryability flag.
func IsMemoryArbiterError(err error) (code string, retryable bool, ok bool) {
	if err == nil {
		return "", false, false
	}
	var carrier memoryArbiterErrorCarrier
	if errors.As(err, &carrier) {
		c := strings.ToUpper(strings.TrimSpace(carrier.MemoryArbiterCode()))
		if IsMemoryArbiterRefusalCode(c) {
			return c, true, true
		}
	}
	var loadErr *LocalModelLoadError
	if errors.As(err, &loadErr) {
		c := strings.ToUpper(strings.TrimSpace(loadErr.Code))
		if IsMemoryArbiterRefusalCode(c) {
			return c, true, true
		}
	}
	var sourceErr *ModelSourceError
	if errors.As(err, &sourceErr) {
		c := strings.ToUpper(strings.TrimSpace(sourceErr.Code))
		if IsMemoryArbiterRefusalCode(c) {
			return c, true, true
		}
	}
	var speechErr *SpeechTranscribeError
	if errors.As(err, &speechErr) {
		c := strings.ToUpper(strings.TrimSpace(speechErr.Code))
		if IsMemoryArbiterRefusalCode(c) {
			return c, true, true
		}
	}
	var ttsErr *TtsSynthesizeError
	if errors.As(err, &ttsErr) {
		c := strings.ToUpper(strings.TrimSpace(ttsErr.Code))
		if IsMemoryArbiterRefusalCode(c) {
			return c, true, true
		}
	}
	return "", false, false
}

// MemoryArbiterSafeMessage returns a sanitized, static user-facing message for
// a MemoryArbiter refusal code without leaking internal model names, byte
// counts, or host diagnostics.
func MemoryArbiterSafeMessage(code string) string {
	switch strings.ToUpper(strings.TrimSpace(code)) {
	case CodeMemoryArbiterExclusiveLeaseActive:
		return "Local model is temporarily unavailable while another exclusive local workload is active; retry shortly."
	case CodeMemoryArbiterInsufficientHeadroom:
		return "Local model is temporarily unavailable due to insufficient unified memory headroom; retry shortly."
	default:
		return "Local model is temporarily unavailable due to unified memory arbitration; retry shortly."
	}
}

// EstimateModelMemoryBytes computes the unified conservative memory footprint
// for a catalog or loaded model row: the maximum of live MemoryBytes,
// MinimumMemoryBytes (honored for loaded rows as well), and DownloadBytes.
// Returns 0 only when all size metadata fields are absent or zero.
func EstimateModelMemoryBytes(row wire.LocalModel) uint64 {
	est := row.MemoryBytes
	if row.MinimumMemoryBytes != nil && *row.MinimumMemoryBytes > est {
		est = *row.MinimumMemoryBytes
	}
	if row.DownloadBytes > est {
		est = row.DownloadBytes
	}
	return est
}

// EstimateEmbeddingMemoryBytes computes the conservative memory footprint for
// an oMLX auxiliary/embedding model entry. Returns 0 when both VRAMBytes and
// SizeBytes are unset.
func EstimateEmbeddingMemoryBytes(em OMLXEmbeddingModel) uint64 {
	if em.VRAMBytes >= em.SizeBytes {
		return em.VRAMBytes
	}
	return em.SizeBytes
}

const (
	maxDiskFootprintManifestBytes = 256 << 10
	maxDiskFootprintWalkEntries   = 512
	maxDiskFootprintWalkDepth     = 3
)

func isSafeRelativeModelSubpath(rel string) bool {
	trimmed := strings.TrimSpace(rel)
	if trimmed == "" || strings.ContainsRune(trimmed, 0) {
		return false
	}
	if filepath.IsAbs(trimmed) || strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, `\`) {
		return false
	}
	parts := strings.Split(strings.ReplaceAll(trimmed, `\`, "/"), "/")
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." {
			return false
		}
	}
	return true
}

func readModelManifestBytes(modelDir string) uint64 {
	manifestPath := filepath.Join(modelDir, ".complete.json")
	info, err := os.Lstat(manifestPath)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxDiskFootprintManifestBytes {
		return 0
	}
	raw, err := os.ReadFile(manifestPath)
	if err != nil || len(raw) == 0 || len(raw) > maxDiskFootprintManifestBytes {
		return 0
	}
	var doc struct {
		BytesTotal uint64 `json:"bytes_total"`
		TotalBytes uint64 `json:"total_bytes"`
		Files      []struct {
			Size uint64 `json:"size"`
		} `json:"files"`
		Artifacts []struct {
			BytesTotal uint64 `json:"bytes_total"`
			TotalBytes uint64 `json:"total_bytes"`
			Files      []struct {
				Size uint64 `json:"size"`
			} `json:"files"`
		} `json:"artifacts"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return 0
	}
	best := max(doc.BytesTotal, doc.TotalBytes)
	var fileSum uint64
	for _, f := range doc.Files {
		fileSum += f.Size
	}
	for _, art := range doc.Artifacts {
		artBest := max(art.BytesTotal, art.TotalBytes)
		var artFileSum uint64
		for _, f := range art.Files {
			artFileSum += f.Size
		}
		fileSum += max(artBest, artFileSum)
	}
	return max(best, fileSum)
}

func isWeightFileExt(name string) bool {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".safetensors", ".gguf", ".onnx", ".ort", ".bin", ".npz", ".pt", ".pth", ".mlx", ".weights":
		return true
	default:
		return false
	}
}

// DiskFootprintCandidateNames expands model IDs into candidate relative
// directory names (preserving exact IDs, normalized oMLX IDs, and slash forms
// corresponding to "--" normalized segments) for disk footprint lookup.
func DiskFootprintCandidateNames(rawIDs ...string) []string {
	if len(rawIDs) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(rawIDs)*2)
	out := make([]string, 0, len(rawIDs)*2)
	add := func(s string) {
		trimmed := strings.TrimSpace(s)
		if trimmed == "" {
			return
		}
		if _, dup := seen[trimmed]; dup {
			return
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	for _, raw := range rawIDs {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		add(trimmed)
		if strings.Contains(trimmed, "--") {
			add(strings.ReplaceAll(trimmed, "--", "/"))
		}
		if norm := NormalizeOMLXModelID(trimmed); norm != "" {
			add(norm)
		}
	}
	return out
}

func sumRegularModelDirBytes(rootDir string) (uint64, bool) {
	var weightSum uint64
	var anySum uint64
	visited := 0
	failed := false
	var walk func(dir string, depth int)
	walk = func(dir string, depth int) {
		if failed {
			return
		}
		if depth > maxDiskFootprintWalkDepth {
			failed = true
			return
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			failed = true
			return
		}
		for _, entry := range entries {
			if failed {
				return
			}
			if visited >= maxDiskFootprintWalkEntries {
				failed = true
				return
			}
			visited++
			name := entry.Name()
			if entry.Type()&os.ModeSymlink != 0 {
				failed = true
				return
			}
			full := filepath.Join(dir, name)
			info, err := os.Lstat(full)
			if err != nil {
				failed = true
				return
			}
			if info.Mode()&os.ModeSymlink != 0 {
				failed = true
				return
			}
			// Always descend into subdirectories, including hidden directories,
			// so nested symlinks, unreadable dirs, or weights cannot be skipped.
			if info.IsDir() {
				walk(full, depth+1)
				continue
			}
			lowerName := strings.ToLower(name)
			if strings.HasSuffix(lowerName, ".part") || strings.HasSuffix(lowerName, ".part.meta.json") {
				continue
			}
			if strings.HasPrefix(name, ".") && !isWeightFileExt(name) {
				continue
			}
			if !info.Mode().IsRegular() || info.Size() <= 0 {
				continue
			}
			sz := uint64(info.Size())
			anySum += sz
			if isWeightFileExt(name) {
				weightSum += sz
			}
		}
	}
	walk(rootDir, 0)
	if failed {
		return 0, false
	}
	if weightSum > 0 {
		return weightSum, true
	}
	return anySum, true
}

// EstimateLocalModelDiskBytes resolves a model's on-disk byte footprint by
// inspecting verified non-symlink model directories under dirs for a
// .complete.json manifest or regular weight files. Returns 0 fail-closed when
// no matching directory or weight files exist, when any symlink is encountered
// at any depth (including hidden subdirectories), or when any directory walk
// hits an error, depth limit, or entry cap.
func EstimateLocalModelDiskBytes(dirs []string, candidateNames ...string) uint64 {
	if len(dirs) == 0 || len(candidateNames) == 0 {
		return 0
	}
	seenRoots := make(map[string]struct{}, len(dirs)*2)
	cleanRoots := make([]string, 0, len(dirs)*2)
	addRoot := func(raw string) (string, bool) {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			return "", false
		}
		cleaned := filepath.Clean(trimmed)
		info, err := os.Lstat(cleaned)
		if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return "", false
		}
		if _, dup := seenRoots[cleaned]; !dup {
			seenRoots[cleaned] = struct{}{}
			cleanRoots = append(cleanRoots, cleaned)
		}
		return cleaned, true
	}
	for _, d := range dirs {
		// Validate d itself is a real non-symlink directory BEFORE inspecting
		// its implicit "models" subdirectory so symlinked roots fail closed.
		if cleanDir, ok := addRoot(d); ok {
			_, _ = addRoot(filepath.Join(cleanDir, "models"))
		}
	}
	if len(cleanRoots) == 0 {
		return 0
	}

	seenNames := make(map[string]struct{}, len(candidateNames))
	names := make([]string, 0, len(candidateNames))
	for _, raw := range candidateNames {
		trimmed := strings.TrimSpace(raw)
		if !isSafeRelativeModelSubpath(trimmed) {
			continue
		}
		if _, dup := seenNames[trimmed]; dup {
			continue
		}
		seenNames[trimmed] = struct{}{}
		names = append(names, trimmed)
	}

	var best uint64
	for _, root := range cleanRoots {
		for _, rel := range names {
			candidate := filepath.Join(root, filepath.FromSlash(strings.ReplaceAll(rel, `\`, "/")))
			// Confirm every path component from root to candidate is a real non-symlink dir.
			cur := root
			valid := true
			for _, seg := range strings.Split(strings.ReplaceAll(rel, `\`, "/"), "/") {
				cur = filepath.Join(cur, seg)
				info, err := os.Lstat(cur)
				if err != nil {
					if !os.IsNotExist(err) {
						return 0
					}
					valid = false
					break
				}
				if info.Mode()&os.ModeSymlink != 0 {
					return 0
				}
				if !info.IsDir() {
					valid = false
					break
				}
			}
			if !valid {
				continue
			}
			dBytes, walkOK := sumRegularModelDirBytes(candidate)
			if !walkOK {
				return 0
			}
			if mBytes := readModelManifestBytes(candidate); mBytes > best {
				best = mBytes
			}
			if dBytes > best {
				best = dBytes
			}
		}
	}
	return best
}

// SetMemoryArbiter attaches or replaces the centralized MemoryArbiterGuard on
// this Library. Passing nil detaches arbitration.
func (l *Library) SetMemoryArbiter(guard MemoryArbiterGuard) {
	if l == nil {
		return
	}
	if guard == nil {
		l.memoryArbiterGuard.Store(nil)
		return
	}
	l.memoryArbiterGuard.Store(&memoryArbiterHolder{guard: guard})
}

// HasMemoryArbiter reports whether this Library has a MemoryArbiterGuard wired.
func (l *Library) HasMemoryArbiter() bool {
	return l.memoryArbiter() != nil
}

func (l *Library) memoryArbiter() MemoryArbiterGuard {
	if l == nil {
		return nil
	}
	holder := l.memoryArbiterGuard.Load()
	if holder == nil {
		return nil
	}
	return holder.guard
}

// IsModelPinned reports whether any configured backend marks modelID as pinned.
func (l *Library) IsModelPinned(modelID string) bool {
	if l == nil {
		return false
	}
	return l.isModelPinnedByBackend(strings.TrimSpace(modelID))
}

type embeddingModelsProvider interface {
	EmbeddingModels() []OMLXEmbeddingModel
}

func isAuxiliaryModelPinnedOnBackend(backend LocalModelBackend, canonID, servedID string) bool {
	if backend == nil {
		return false
	}
	canon := strings.TrimSpace(canonID)
	served := strings.TrimSpace(servedID)
	if auxPinned, ok := backend.(AuxiliaryPinnedModelBackend); ok {
		if canon != "" && auxPinned.IsAuxiliaryModelPinned(canon) {
			return true
		}
		if served != "" && served != canon && auxPinned.IsAuxiliaryModelPinned(served) {
			return true
		}
		return false
	}
	if pinned, ok := backend.(PinnedModelBackend); ok {
		if canon != "" && pinned.IsModelPinned(canon) {
			return true
		}
		if served != "" && served != canon && pinned.IsModelPinned(served) {
			return true
		}
	}
	return false
}

// LoadedAuxiliaryModels returns currently loaded auxiliary/embedding models
// exposed by registered backends (such as oMLX) that are not already present
// in the primary chat snapshot, ensuring auxiliary footprints are accounted by
// real memory bytes (never silently 0 bytes).
func (l *Library) LoadedAuxiliaryModels() []AuxiliaryModelFootprint {
	if l == nil || len(l.backends) == 0 {
		return nil
	}
	primaryLoaded := make(map[string]struct{})
	l.mu.Lock()
	if l.current != nil && l.current.Available {
		for _, row := range l.current.Models {
			if row.State == "loaded" {
				if id := strings.TrimSpace(row.ID); id != "" {
					primaryLoaded[id] = struct{}{}
				}
			}
		}
	}
	l.mu.Unlock()

	searchDirs := l.modelDiskSearchDirs()
	seen := make(map[string]struct{})
	var out []AuxiliaryModelFootprint
	for _, backend := range l.backends {
		embProv, ok := backend.(embeddingModelsProvider)
		if !ok {
			continue
		}
		for _, em := range embProv.EmbeddingModels() {
			state := strings.TrimSpace(em.State)
			if state != "" && state != "loaded" {
				continue
			}
			id := strings.TrimSpace(em.ID)
			if id == "" {
				id = strings.TrimSpace(em.ServedModel)
			}
			if id == "" {
				continue
			}
			if _, exists := primaryLoaded[id]; exists {
				continue
			}
			if _, dup := seen[id]; dup {
				continue
			}
			seen[id] = struct{}{}
			memBytes := EstimateEmbeddingMemoryBytes(em)
			if memBytes == 0 {
				memBytes = EstimateLocalModelDiskBytes(searchDirs, DiskFootprintCandidateNames(em.ServedModel, id)...)
			}
			if memBytes == 0 {
				memBytes = DefaultAuxiliaryModelFallbackBytes
			}
			pinned := isAuxiliaryModelPinnedOnBackend(backend, id, em.ServedModel)
			out = append(out, AuxiliaryModelFootprint{
				ID:          id,
				Engine:      EngineOMLX,
				MemoryBytes: memBytes,
				Pinned:      pinned,
				State:       "loaded",
			})
		}
	}
	return out
}

// CheckModelExecutionAllowed verifies with the centralized MemoryArbiter
// whether piModelOrID may currently execute inference (blocking unpinned local
// execution during an active or pending ExclusiveLease). Returns nil when no
// arbiter is configured or execution is permitted.
func (l *Library) CheckModelExecutionAllowed(piModelOrID string) error {
	arb := l.memoryArbiter()
	if arb == nil {
		return nil
	}
	trimmed := strings.TrimSpace(piModelOrID)
	if IsRemoteKitModel(trimmed) || IsByokRuntimeModel(trimmed) {
		return nil
	}
	modelID := trimmed
	pinned := false
	l.mu.Lock()
	if l.current != nil && l.current.Available {
		if row := l.rowByIDLocked(trimmed); row != nil {
			modelID = row.ID
		} else if row := l.rowByPiModelLocked(trimmed); row != nil {
			modelID = row.ID
		}
	}
	l.mu.Unlock()
	if modelID != "" {
		pinned = l.isModelPinnedByBackend(modelID)
	}
	if err := arb.AllowModelExecution(modelID, pinned); err != nil {
		return wrapArbiterLoadError(modelID, err)
	}
	return nil
}

func (l *Library) allowSpeculativeWarmup() bool {
	arb := l.memoryArbiter()
	if arb == nil {
		return true
	}
	return arb.AllowSpeculativeWarmup()
}

func (l *Library) modelDiskSearchDirs() []string {
	if l == nil {
		return nil
	}
	var dirs []string
	l.mu.Lock()
	if l.current != nil && l.current.Host != nil && strings.TrimSpace(l.current.Host.ModelsDir) != "" {
		dirs = append(dirs, strings.TrimSpace(l.current.Host.ModelsDir))
	}
	l.mu.Unlock()
	if tool := l.currentTool(); tool != nil && strings.TrimSpace(tool.BaseDirectory) != "" {
		dirs = append(dirs, strings.TrimSpace(tool.BaseDirectory))
	}
	if strings.TrimSpace(l.stateDirectory) != "" {
		dirs = append(dirs, strings.TrimSpace(l.stateDirectory))
	}
	return dirs
}

// EstimateModelMemoryBytesForID resolves the best known conservative unified
// memory footprint for modelID across catalog rows (MemoryBytes,
// MinimumMemoryBytes, DownloadBytes), auxiliary embedding backends, and
// verified on-disk manifest/weight files. Returns 0 when genuinely unknown.
func (l *Library) EstimateModelMemoryBytesForID(modelID string) uint64 {
	if l == nil {
		return 0
	}
	est, _ := l.estimateModelMemoryBytesForID(modelID)
	return est
}

func (l *Library) estimateModelMemoryBytesForID(modelID string) (estimatedBytes uint64, pinned bool) {
	id := strings.TrimSpace(modelID)
	if id == "" {
		return 0, false
	}
	pinned = l.isModelPinnedByBackend(id)
	var candidateNames []string
	candidateNames = append(candidateNames, id)
	l.mu.Lock()
	var matched *wire.LocalModel
	if l.current != nil && l.current.Available {
		if row := l.rowByIDLocked(id); row != nil {
			copied := *row
			matched = &copied
		} else if row := l.rowByPiModelLocked(id); row != nil {
			copied := *row
			matched = &copied
		}
	}
	l.mu.Unlock()
	if matched != nil {
		if !pinned {
			pinned = l.isModelPinnedByBackend(matched.ID)
		}
		candidateNames = append(candidateNames, matched.ID, matched.Name)
		if est := EstimateModelMemoryBytes(*matched); est > estimatedBytes {
			estimatedBytes = est
		}
	}
	if matched == nil {
		var matchedAux, auxPinned bool
		for _, backend := range l.backends {
			embProv, ok := backend.(embeddingModelsProvider)
			if !ok {
				continue
			}
			for _, em := range embProv.EmbeddingModels() {
				emID := strings.TrimSpace(em.ID)
				emServed := strings.TrimSpace(em.ServedModel)
				if emID == id || emServed == id || (emServed != "" && NormalizeOMLXModelID(emServed) == id) {
					matchedAux = true
					if isAuxiliaryModelPinnedOnBackend(backend, emID, emServed) {
						auxPinned = true
					}
					if emID != "" {
						candidateNames = append(candidateNames, emID)
					}
					if emServed != "" {
						candidateNames = append(candidateNames, emServed)
					}
					if est := EstimateEmbeddingMemoryBytes(em); est > estimatedBytes {
						estimatedBytes = est
					}
				}
			}
		}
		if matchedAux {
			pinned = auxPinned
		}
	}
	if estimatedBytes == 0 {
		if diskBytes := EstimateLocalModelDiskBytes(l.modelDiskSearchDirs(), DiskFootprintCandidateNames(candidateNames...)...); diskBytes > estimatedBytes {
			estimatedBytes = diskBytes
		}
	}
	return estimatedBytes, pinned
}

type resolvedAuxiliaryModel struct {
	found    bool
	loaded   bool
	canonID  string
	servedID string
	pinned   bool
}

func (l *Library) resolveAuxiliaryModel(rawID string) resolvedAuxiliaryModel {
	if l == nil || len(l.backends) == 0 {
		return resolvedAuxiliaryModel{}
	}
	trimmed := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(rawID), "omlx-embed:"))
	if trimmed == "" {
		return resolvedAuxiliaryModel{}
	}
	buildResolved := func(backend LocalModelBackend, em OMLXEmbeddingModel) resolvedAuxiliaryModel {
		emID := strings.TrimSpace(em.ID)
		emServed := strings.TrimSpace(em.ServedModel)
		normServed := NormalizeOMLXModelID(emServed)
		canon := emID
		if canon == "" {
			canon = normServed
		}
		if canon == "" {
			canon = emServed
		}
		if canon == "" {
			canon = trimmed
		}
		state := strings.TrimSpace(em.State)
		loaded := state == "" || state == "loaded"
		pinned := isAuxiliaryModelPinnedOnBackend(backend, canon, emServed)
		return resolvedAuxiliaryModel{
			found:    true,
			loaded:   loaded,
			canonID:  canon,
			servedID: emServed,
			pinned:   pinned,
		}
	}
	var fallback *resolvedAuxiliaryModel
	for _, backend := range l.backends {
		embProv, ok := backend.(embeddingModelsProvider)
		if !ok {
			continue
		}
		for _, em := range embProv.EmbeddingModels() {
			emID := strings.TrimSpace(em.ID)
			emServed := strings.TrimSpace(em.ServedModel)
			normServed := NormalizeOMLXModelID(emServed)
			if emID == trimmed {
				return buildResolved(backend, em)
			}
			if fallback == nil && (emServed == trimmed || (normServed != "" && normServed == trimmed)) {
				cand := buildResolved(backend, em)
				fallback = &cand
			}
		}
	}
	if fallback != nil {
		return *fallback
	}
	return resolvedAuxiliaryModel{}
}

// HasAuxiliaryModel reports whether any registered backend owns an auxiliary
// (non-chat embedding) model matching modelID.
func (l *Library) HasAuxiliaryModel(modelID string) bool {
	return l.resolveAuxiliaryModel(modelID).found
}

// AcquireAuxiliaryUseChecked acquires a real reference-counted active use lease
// for a loaded auxiliary/embedding model (accepting either raw IDs or
// "omlx-embed:<id>"). Holding the returned lease blocks MemoryArbiter or
// explicit unloads of that auxiliary model until the idempotent release func
// runs, and fails closed when unloading, not loaded, closed, or blocked by an
// active ExclusiveLease.
func (l *Library) AcquireAuxiliaryUseChecked(modelID string) (func(), bool) {
	rel, err := l.AcquireAuxiliaryUseCheckedWithError(modelID)
	return rel, err == nil
}

// AcquireAuxiliaryUseCheckedWithError acquires an auxiliary model use lease
// while returning any typed MemoryArbiter execution refusal error verbatim so
// callers can surface structured 503 arbiter refusals instead of collapsing
// denials into model_busy_unloading.
func (l *Library) AcquireAuxiliaryUseCheckedWithError(modelID string) (func(), error) {
	if l == nil {
		return func() {}, errors.New("local model library is unavailable")
	}
	trimmed := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(modelID), "omlx-embed:"))
	if trimmed == "" {
		return func() {}, errors.New("auxiliary model id is empty")
	}
	resolved := l.resolveAuxiliaryModel(trimmed)
	if !resolved.found || !resolved.loaded {
		return func() {}, errors.New("auxiliary model is not loaded")
	}
	ids := make([]string, 0, 3)
	addID := func(s string) {
		if s == "" {
			return
		}
		for _, existing := range ids {
			if existing == s {
				return
			}
		}
		ids = append(ids, s)
	}
	hasPrimaryChatID := func(candidate string) bool {
		if candidate == "" {
			return false
		}
		l.mu.Lock()
		defer l.mu.Unlock()
		return l.current != nil && l.current.Available && l.rowByIDLocked(candidate) != nil
	}
	addID(resolved.canonID)
	if !hasPrimaryChatID(resolved.servedID) {
		addID(resolved.servedID)
	}
	if !hasPrimaryChatID(trimmed) {
		addID(trimmed)
	}

	arb := l.memoryArbiter()
	if arb != nil {
		if err := arb.AllowModelExecution(resolved.canonID, resolved.pinned); err != nil {
			return func() {}, wrapArbiterLoadError(resolved.canonID, err)
		}
	}

	l.mu.Lock()
	if l.closed || l.stoppingCount > 0 {
		l.mu.Unlock()
		return func() {}, errors.New("local model library is closing")
	}
	for _, id := range ids {
		if l.isUnloadingLocked(id) || l.isArbiterUnloadingLocked(id) || l.isEngineRestartingLocked(id) {
			l.mu.Unlock()
			return func() {}, errors.New("auxiliary model is unloading or restarting")
		}
	}
	var arbRelease func()
	if arb = l.memoryArbiter(); arb != nil {
		if leaseReg, ok := arb.(interface {
			AcquireModelUseLease(keys []string, pinned bool) (func(), error)
		}); ok {
			rel, arbErr := leaseReg.AcquireModelUseLease(ids, resolved.pinned)
			if arbErr != nil {
				l.mu.Unlock()
				return func() {}, wrapArbiterLoadError(resolved.canonID, arbErr)
			}
			arbRelease = rel
		} else if err := arb.AllowModelExecution(resolved.canonID, resolved.pinned); err != nil {
			l.mu.Unlock()
			return func() {}, wrapArbiterLoadError(resolved.canonID, err)
		}
	}
	l.acquirePrefetchPreemptionLocked()
	if l.activity == nil {
		l.activity = make(map[string]*modelActivity)
	}
	for _, id := range ids {
		act := l.activity[id]
		if act == nil {
			act = &modelActivity{}
			l.activity[id] = act
		}
		act.activeLeases++
	}
	benchCancels := l.preemptOMLXBenchReservationsLocked()
	l.mu.Unlock()
	for _, cancel := range benchCancels {
		cancel()
	}

	var once sync.Once
	release := func() {
		once.Do(func() {
			l.mu.Lock()
			handoff := func() leaseIdleHandoff {
				defer l.mu.Unlock()
				if arbRelease != nil {
					arbRelease()
				}
				return l.releaseLeasesLocked(ids, true)
			}()
			l.dispatchIdleHandoff(handoff)
		})
	}
	return release, nil
}

func (l *Library) admitModelLoadForAction(
	ctx context.Context,
	modelID string,
	unloadFirst []string,
) (MemoryAdmissionGrant, *wire.LocalModelActionRefusal, error) {
	arb := l.memoryArbiter()
	if arb == nil {
		return nil, nil, nil
	}
	id := strings.TrimSpace(modelID)
	estBytes, pinned := l.estimateModelMemoryBytesForID(id)
	var cleanUnload []string
	if len(unloadFirst) > 0 {
		cleanUnload = make([]string, 0, len(unloadFirst))
		for _, u := range unloadFirst {
			if trimmed := strings.TrimSpace(u); trimmed != "" {
				cleanUnload = append(cleanUnload, trimmed)
			}
		}
	}
	grant, err := arb.AdmitModelLoad(ctx, MemoryAdmissionRequest{
		ModelID:        id,
		EstimatedBytes: estBytes,
		Pinned:         pinned,
		UnloadModelIDs: cleanUnload,
	})
	if err == nil {
		return grant, nil, nil
	}
	return nil, arbiterActionRefusal(err), wrapArbiterLoadError(id, err)
}

func (l *Library) checkArbiterExecutionBeforeAction(modelID string) (*wire.LocalModelActionRefusal, error) {
	arb := l.memoryArbiter()
	if arb == nil {
		return nil, nil
	}
	id := strings.TrimSpace(modelID)
	pinned := l.isModelPinnedByBackend(id)
	if err := arb.AllowModelExecution(id, pinned); err != nil {
		return arbiterActionRefusal(err), wrapArbiterLoadError(id, err)
	}
	return nil, nil
}

func arbiterActionRefusal(err error) *wire.LocalModelActionRefusal {
	if err == nil {
		return nil
	}
	if code, _, ok := IsMemoryArbiterError(err); ok {
		return &wire.LocalModelActionRefusal{
			Code:   code,
			Detail: MemoryArbiterSafeMessage(code),
		}
	}
	return &wire.LocalModelActionRefusal{
		Code:   CodeLoadFailed,
		Detail: "local model load was blocked by unified memory arbitration",
	}
}

func wrapArbiterLoadError(modelID string, err error) error {
	if err == nil {
		return nil
	}
	if code, retryable, ok := IsMemoryArbiterError(err); ok {
		return &LocalModelLoadError{
			Code:      code,
			ModelID:   strings.TrimSpace(modelID),
			Retryable: retryable,
			Cause:     err,
		}
	}
	return err
}

func (l *Library) resolveRestoreAdmissionTarget(stateDir string, source *OverlayState, planID string) (modelID string, estBytes uint64, shouldAdmit bool) {
	var candidates []string
	if stateDir != "" {
		if resumeModels, exists := ReadResumeLocalModels(stateDir); exists {
			if len(resumeModels) == 0 && !(source.UsesLocalKit() || (source == nil && planID != "")) {
				return "", 0, false
			}
			for _, id := range resumeModels {
				if trimmed := strings.TrimSpace(id); trimmed != "" {
					candidates = append(candidates, trimmed)
				}
			}
		}
	}
	selected := source.UsesLocalKit() || (source == nil && planID != "")
	if len(candidates) == 0 && !selected {
		return "", 0, false
	}
	if len(candidates) == 0 {
		if source != nil && strings.TrimSpace(source.RuntimeModel) != "" {
			candidates = append(candidates, NormalizeLocalPiModel(source.RuntimeModel))
		}
		if trimmedPlan := strings.TrimSpace(planID); trimmedPlan != "" {
			candidates = append(candidates, trimmedPlan)
		}
	}
	if len(candidates) == 0 {
		return "", 0, true
	}
	primaryID := candidates[0]
	for _, cand := range candidates {
		est, _ := l.estimateModelMemoryBytesForID(cand)
		if est > estBytes {
			estBytes = est
			primaryID = cand
		}
	}
	// Resolve canonical ID from snapshot when candidate was a piModel selector.
	l.mu.Lock()
	if l.current != nil && l.current.Available {
		if row := l.rowByPiModelLocked(primaryID); row != nil {
			primaryID = row.ID
			if rowEst := EstimateModelMemoryBytes(*row); rowEst > estBytes {
				estBytes = rowEst
			}
		}
	}
	l.mu.Unlock()
	return primaryID, estBytes, true
}

type auxiliaryEmbeddingUnloader struct {
	backend     IdleUnloadableBackend
	auxBackend  AuxiliaryUnloadableBackend
	servedModel string
}

func (u auxiliaryEmbeddingUnloader) HandlesModel(wire.LocalModel) bool { return true }

func (u auxiliaryEmbeddingUnloader) UnloadModel(ctx context.Context, _ string) error {
	if u.auxBackend != nil {
		return u.auxBackend.UnloadAuxiliaryModel(ctx, u.servedModel)
	}
	return u.backend.UnloadModel(ctx, u.servedModel)
}

func (l *Library) auxiliaryBackendForModelUnload(modelID string) (IdleUnloadableBackend, string) {
	trimmed := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(modelID), "omlx-embed:"))
	if trimmed == "" || len(l.backends) == 0 {
		return nil, ""
	}
	var fallback *auxiliaryEmbeddingUnloader
	for _, backend := range l.backends {
		embProv, ok := backend.(embeddingModelsProvider)
		if !ok {
			continue
		}
		unloadable, ok := backend.(IdleUnloadableBackend)
		if !ok {
			continue
		}
		auxUnloadable, _ := backend.(AuxiliaryUnloadableBackend)
		for _, em := range embProv.EmbeddingModels() {
			emID := strings.TrimSpace(em.ID)
			emServed := strings.TrimSpace(em.ServedModel)
			normServed := NormalizeOMLXModelID(emServed)
			if emID != trimmed && emServed != trimmed && (normServed == "" || normServed != trimmed) {
				continue
			}
			served := emServed
			if served == "" {
				served = trimmed
			}
			unloader := auxiliaryEmbeddingUnloader{
				backend:     unloadable,
				auxBackend:  auxUnloadable,
				servedModel: served,
			}
			if emID == trimmed {
				return unloader, EngineOMLX
			}
			if fallback == nil {
				cand := unloader
				fallback = &cand
			}
		}
	}
	if fallback != nil {
		return *fallback, EngineOMLX
	}
	return nil, ""
}
