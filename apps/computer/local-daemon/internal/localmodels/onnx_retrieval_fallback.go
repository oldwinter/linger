package localmodels

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	onnxRetrievalProviderTag      = "onnx-runtime"
	onnxRetrievalAPIKeyFilename   = "onnx-retrieval-api-key"
	maxRuntimeDescriptorReadBytes = 64 << 10
)

var (
	runtimeDescriptorLocksMu sync.Mutex
	runtimeDescriptorLocks   = map[string]*sync.Mutex{}
)

// runtimeDescriptorLock serializes all in-process publications and revocations
// of <stateDir>/omlx-runtime.json and <stateDir>/onnx-retrieval-api-key across
// OMLXBackend and LocalMediaService ONNX fallback.
func runtimeDescriptorLock(stateDir string) *sync.Mutex {
	key := filepath.Clean(strings.TrimSpace(stateDir))
	if abs, err := filepath.Abs(key); err == nil {
		key = filepath.Clean(abs)
	}
	runtimeDescriptorLocksMu.Lock()
	defer runtimeDescriptorLocksMu.Unlock()
	mu, ok := runtimeDescriptorLocks[key]
	if !ok {
		mu = &sync.Mutex{}
		runtimeDescriptorLocks[key] = mu
	}
	return mu
}

// ONNXRetrievalFallbackOptions configures the cross-platform ONNX retrieval
// runtime descriptor fallback written into <StateDirectory>/omlx-runtime.json
// when Apple Silicon oMLX is absent or inactive.
type ONNXRetrievalFallbackOptions struct {
	StateDirectory  string
	BaseURL         string
	APIKey          string
	EmbeddingModel  string
	RerankModel     string
	OMLXActive      bool
	OMLXActiveProbe func() bool
	OwnerID         string
	Now             func() time.Time
}

type runtimeDescriptorWithProvider struct {
	Version        int    `json:"version"`
	Provider       string `json:"provider,omitempty"`
	OwnerID        string `json:"owner_id,omitempty"`
	BaseURL        string `json:"base_url"`
	APIKeyFile     string `json:"api_key_file,omitempty"`
	EmbeddingModel string `json:"embedding_model,omitempty"`
	RerankModel    string `json:"rerank_model,omitempty"`
	UpdatedAt      string `json:"updated_at,omitempty"`
}

// publishOMLXRuntimeDescriptor serializes oMLX descriptor publication with
// ONNX fallback for the same state directory. Inside the lock it inspects real
// on-disk ownership so oMLX always reclaims a descriptor currently owned by
// ONNX (or missing on disk), while avoiding unnecessary rewrites when an
// identical oMLX descriptor is already present on disk.
func publishOMLXRuntimeDescriptor(
	descriptorPath string,
	descriptor OMLXRuntimeDescriptor,
	contentChanged bool,
) (written bool, err error) {
	cleanDesc := filepath.Clean(strings.TrimSpace(descriptorPath))
	if cleanDesc == "" || cleanDesc == "." {
		return false, nil
	}
	stateDir := filepath.Dir(cleanDesc)
	keyPath := filepath.Join(stateDir, onnxRetrievalAPIKeyFilename)

	mu := runtimeDescriptorLock(stateDir)
	mu.Lock()
	defer mu.Unlock()

	ownedByONNX, _, exists, readErr := inspectDescriptorOwnership(cleanDesc)
	if readErr != nil {
		return false, readErr
	}
	if !contentChanged && exists && !ownedByONNX {
		return false, nil
	}

	encoded, encErr := json.MarshalIndent(descriptor, "", "  ") //nolint:gosec // G117: owner-only 0600 loopback descriptor matching OMLXRuntimeDescriptor v1 schema
	if encErr != nil {
		return false, encErr
	}
	encoded = append(encoded, '\n')
	if writeErr := writePrivateFileAtomic(cleanDesc, encoded); writeErr != nil {
		return false, writeErr
	}
	if ownedByONNX {
		_ = os.Remove(keyPath)
	}
	return true, nil
}

// revokeOMLXRuntimeDescriptor removes an oMLX-owned descriptor when oMLX stops
// so ONNX retrieval fallback can safely take over without overwriting a live
// oMLX file. It never deletes a descriptor owned by ONNX.
func revokeOMLXRuntimeDescriptor(descriptorPath string) error {
	cleanDesc := filepath.Clean(strings.TrimSpace(descriptorPath))
	if cleanDesc == "" || cleanDesc == "." {
		return nil
	}
	stateDir := filepath.Dir(cleanDesc)

	mu := runtimeDescriptorLock(stateDir)
	mu.Lock()
	defer mu.Unlock()

	ownedByONNX, _, exists, readErr := inspectDescriptorOwnership(cleanDesc)
	if readErr != nil {
		return readErr
	}
	if !exists || ownedByONNX {
		return nil
	}
	if err := os.Remove(cleanDesc); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

// SyncONNXRetrievalFallbackDescriptor writes or clears an authenticated v1
// loopback descriptor at <StateDirectory>/omlx-runtime.json compatible with
// Node Services' LocalRetrievalClient when oMLX is not active.
//
// Invariants:
//   - Serializes with oMLX descriptor publication under a per-stateDir mutex.
//   - Re-evaluates live oMLX status and real on-disk ownership inside the lock.
//   - Never overwrites or removes a descriptor owned by oMLX (provider != "onnx-runtime").
//   - Never writes chat_model or decision_model so LocalDecisionClient stays cleanly disabled.
//   - Validates BaseURL strictly as direct loopback HTTP and stores APIKey in a 0600 file.
func SyncONNXRetrievalFallbackDescriptor(opts ONNXRetrievalFallbackOptions) (written bool, err error) {
	stateDir := strings.TrimSpace(opts.StateDirectory)
	if stateDir == "" {
		return false, nil
	}
	cleanState := filepath.Clean(stateDir)
	descPath := filepath.Join(cleanState, omlxRuntimeDescriptorFilename)
	keyPath := filepath.Join(cleanState, onnxRetrievalAPIKeyFilename)

	// Evaluate Now before acquiring the descriptor mutex so callers/tests that
	// interleave concurrent oMLX publications inside Now never deadlock and are
	// strictly observed inside the serialized critical section below.
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	updatedAt := nowFn().UTC().Format(time.RFC3339)

	mu := runtimeDescriptorLock(cleanState)
	mu.Lock()
	defer mu.Unlock()

	omlxActive := opts.OMLXActive || (opts.OMLXActiveProbe != nil && opts.OMLXActiveProbe())
	if omlxActive {
		return false, nil
	}

	existingOwnedByONNX, existingOwnerID, exists, readErr := inspectDescriptorOwnership(descPath)
	if readErr != nil {
		return false, readErr
	}
	// Never touch an active oMLX descriptor (or any non-ONNX descriptor).
	if exists && !existingOwnedByONNX {
		return false, nil
	}

	embModel := strings.TrimSpace(opts.EmbeddingModel)
	rerankModel := strings.TrimSpace(opts.RerankModel)
	baseURL := validatedLoopbackURL(strings.TrimSpace(opts.BaseURL))
	ownerID := strings.TrimSpace(opts.OwnerID)

	if baseURL == "" || (embModel == "" && rerankModel == "") {
		if exists && existingOwnedByONNX && (ownerID == "" || existingOwnerID == "" || existingOwnerID == ownerID) {
			_ = os.Remove(descPath)
			_ = os.Remove(keyPath)
		}
		return false, nil
	}

	apiKey := strings.TrimSpace(opts.APIKey)
	if apiKey == "" {
		return false, errors.New("onnx retrieval fallback requires a non-empty bearer token")
	}
	if err := os.MkdirAll(cleanState, 0o700); err != nil {
		return false, fmt.Errorf("create local-models state dir: %w", err)
	}
	if err := writePrivateFileAtomic(keyPath, []byte(apiKey+"\n")); err != nil {
		return false, fmt.Errorf("write onnx retrieval api key: %w", err)
	}

	doc := runtimeDescriptorWithProvider{
		Version:        1,
		Provider:       onnxRetrievalProviderTag,
		OwnerID:        ownerID,
		BaseURL:        baseURL,
		APIKeyFile:     keyPath,
		EmbeddingModel: embModel,
		RerankModel:    rerankModel,
		UpdatedAt:      updatedAt,
	}
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return false, fmt.Errorf("encode onnx retrieval descriptor: %w", err)
	}
	encoded = append(encoded, '\n')
	if err := writePrivateFileAtomic(descPath, encoded); err != nil {
		return false, fmt.Errorf("write onnx retrieval descriptor: %w", err)
	}
	return true, nil
}

// RevokeONNXRetrievalFallbackDescriptor removes an ONNX-owned omlx-runtime.json
// and its onnx-retrieval-api-key file on shutdown. When ownerID is non-empty,
// it only removes descriptors matching that owner (or legacy ONNX descriptors
// without owner_id). It never touches an oMLX-owned descriptor.
func RevokeONNXRetrievalFallbackDescriptor(stateDir, ownerID string) error {
	cleanState := filepath.Clean(strings.TrimSpace(stateDir))
	if cleanState == "" || cleanState == "." {
		return nil
	}
	descPath := filepath.Join(cleanState, omlxRuntimeDescriptorFilename)
	keyPath := filepath.Join(cleanState, onnxRetrievalAPIKeyFilename)
	ownerID = strings.TrimSpace(ownerID)

	mu := runtimeDescriptorLock(cleanState)
	mu.Lock()
	defer mu.Unlock()

	ownedByONNX, existingOwnerID, exists, readErr := inspectDescriptorOwnership(descPath)
	if readErr != nil {
		return readErr
	}
	if !exists || !ownedByONNX {
		return nil
	}
	if ownerID != "" && existingOwnerID != "" && existingOwnerID != ownerID {
		return nil
	}
	var errs []error
	if err := os.Remove(descPath); err != nil && !os.IsNotExist(err) {
		errs = append(errs, err)
	}
	if err := os.Remove(keyPath); err != nil && !os.IsNotExist(err) {
		errs = append(errs, err)
	}
	return errors.Join(errs...)
}

func inspectDescriptorOwnership(descPath string) (ownedByONNX bool, ownerID string, exists bool, err error) {
	info, statErr := os.Lstat(descPath)
	if statErr != nil {
		if os.IsNotExist(statErr) {
			return false, "", false, nil
		}
		return false, "", false, statErr
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return false, "", true, errors.New("refusing symlinked omlx-runtime.json descriptor")
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxRuntimeDescriptorReadBytes {
		return false, "", true, nil
	}
	raw, readErr := os.ReadFile(descPath)
	if readErr != nil {
		return false, "", true, readErr
	}
	var doc struct {
		Provider string `json:"provider"`
		OwnerID  string `json:"owner_id"`
	}
	if unmarshalErr := json.Unmarshal(raw, &doc); unmarshalErr != nil {
		return false, "", true, nil //nolint:nilerr // malformed non-ONNX descriptor is treated as not owned by ONNX
	}
	return strings.EqualFold(strings.TrimSpace(doc.Provider), onnxRetrievalProviderTag), strings.TrimSpace(doc.OwnerID), true, nil
}
