package localmodels

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	onnxRetrievalProviderTag      = "onnx-runtime"
	onnxRetrievalAPIKeyFilename   = "onnx-retrieval-api-key"
	maxRuntimeDescriptorReadBytes = 64 << 10
)

// ONNXRetrievalFallbackOptions configures the cross-platform ONNX retrieval
// runtime descriptor fallback written into <StateDirectory>/omlx-runtime.json
// when Apple Silicon oMLX is absent or inactive.
type ONNXRetrievalFallbackOptions struct {
	StateDirectory string
	BaseURL        string
	APIKey         string
	EmbeddingModel string
	RerankModel    string
	OMLXActive     bool
	Now            func() time.Time
}

type runtimeDescriptorWithProvider struct {
	Version        int    `json:"version"`
	Provider       string `json:"provider,omitempty"`
	BaseURL        string `json:"base_url"`
	APIKeyFile     string `json:"api_key_file,omitempty"`
	EmbeddingModel string `json:"embedding_model,omitempty"`
	RerankModel    string `json:"rerank_model,omitempty"`
	UpdatedAt      string `json:"updated_at,omitempty"`
}

// SyncONNXRetrievalFallbackDescriptor writes or clears an authenticated v1
// loopback descriptor at <StateDirectory>/omlx-runtime.json compatible with
// Node Services' LocalRetrievalClient when oMLX is not active.
//
// Invariants:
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

	existingOwnedByONNX, exists, readErr := inspectDescriptorOwnership(descPath)
	if readErr != nil {
		return false, readErr
	}

	// Never touch an active oMLX descriptor (or any non-ONNX descriptor).
	if opts.OMLXActive {
		return false, nil
	}
	if exists && !existingOwnedByONNX {
		return false, nil
	}

	embModel := strings.TrimSpace(opts.EmbeddingModel)
	rerankModel := strings.TrimSpace(opts.RerankModel)
	baseURL := validatedLoopbackURL(strings.TrimSpace(opts.BaseURL))

	if baseURL == "" || (embModel == "" && rerankModel == "") {
		if exists && existingOwnedByONNX {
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

	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	doc := runtimeDescriptorWithProvider{
		Version:        1,
		Provider:       onnxRetrievalProviderTag,
		BaseURL:        baseURL,
		APIKeyFile:     keyPath,
		EmbeddingModel: embModel,
		RerankModel:    rerankModel,
		UpdatedAt:      nowFn().UTC().Format(time.RFC3339),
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

func inspectDescriptorOwnership(descPath string) (ownedByONNX bool, exists bool, err error) {
	info, statErr := os.Lstat(descPath)
	if statErr != nil {
		if os.IsNotExist(statErr) {
			return false, false, nil
		}
		return false, false, statErr
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return false, true, errors.New("refusing symlinked omlx-runtime.json descriptor")
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxRuntimeDescriptorReadBytes {
		return false, true, nil
	}
	raw, readErr := os.ReadFile(descPath)
	if readErr != nil {
		return false, true, readErr
	}
	var doc struct {
		Provider string `json:"provider"`
	}
	if unmarshalErr := json.Unmarshal(raw, &doc); unmarshalErr != nil {
		return false, true, nil //nolint:nilerr // malformed non-ONNX descriptor is treated as not owned by ONNX
	}
	return strings.EqualFold(strings.TrimSpace(doc.Provider), onnxRetrievalProviderTag), true, nil
}
