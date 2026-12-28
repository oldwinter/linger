package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

type stubArbiterError struct {
	code      string
	retryable bool
	msg       string
}

func (e *stubArbiterError) Error() string                { return e.msg }
func (e *stubArbiterError) MemoryArbiterCode() string    { return e.code }
func (e *stubArbiterError) MemoryArbiterRetryable() bool { return e.retryable }

type arbiterDenyingLifecycle struct {
	err error
}

func (l arbiterDenyingLifecycle) LoadModel(context.Context, string) error   { return l.err }
func (l arbiterDenyingLifecycle) UnloadModel(context.Context, string) error { return nil }

func TestUnifiedGatewayArbiterDenialMapsToSafeHTTP503WithoutLeakingInternals(t *testing.T) {
	t.Parallel()

	rawSecretDetail := "secret-internal-model-xyz needs 14500000000 bytes while wan2.1-t2v-1.3b holds 13958643712 bytes"
	arbErr := fmt.Errorf("arbiter denied: %w", &stubArbiterError{
		code:      localmodels.CodeMemoryArbiterExclusiveLeaseActive,
		retryable: true,
		msg:       rawSecretDetail,
	})

	cat := &fakeCatalog{
		models: []ModelInfo{
			{
				ID:           "qwen3-8b",
				Name:         "Qwen 3 8B",
				Kind:         ModelKindLLM,
				Capabilities: []string{CapabilityChat},
				PiModel:      "localmodels-omlx/qwen3-8b",
				State:        "idle",
				Engine:       "omlx",
				BaseURL:      "http://127.0.0.1:18100/v1",
				ServedModel:  "qwen3-8b",
				Installed:    true,
			},
			{
				ID:           "bge-m3-embed",
				Name:         "BGE M3 Embed",
				Kind:         ModelKindEmbedding,
				Capabilities: []string{CapabilityEmbedding},
				PiModel:      "omlx-embed:bge-m3-embed",
				State:        "idle",
				Engine:       "omlx",
				BaseURL:      "http://127.0.0.1:18100/v1",
				ServedModel:  "bge-m3-embed",
				Installed:    true,
			},
		},
		loadErr: arbErr,
	}

	svc, err := NewService(Options{
		StateDirectory:     t.TempDir(),
		Catalog:            cat,
		Lifecycle:          arbiterDenyingLifecycle{err: arbErr},
		AirgapEnabled:      func() bool { return false },
		DiscoverLANIPs:     func() []string { return nil },
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { svc.Close(context.Background()) })

	port := freeLoopbackPort(t)
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	status, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	apiKey, _ := svc.SecretAPIKey()

	// 1. Control HTTP POST /v1/unified-gateway/models/load must return HTTP 503
	// (NEVER HTTP 500 internal_error) and MUST NOT leak rawSecretDetail.
	ctrlHandler := svc.ControlHTTPHandler()
	ctrlReq := httptest.NewRequest(http.MethodPost, "/v1/unified-gateway/models/load", strings.NewReader(`{"model_id":"qwen3-8b"}`))
	ctrlReq.Header.Set("Content-Type", "application/json")
	ctrlRec := httptest.NewRecorder()
	ctrlHandler.ServeHTTP(ctrlRec, ctrlReq)
	ctrlBody := ctrlRec.Body.String()
	if ctrlRec.Code != http.StatusServiceUnavailable {
		t.Fatalf("control models/load status = %d, want 503; body=%s", ctrlRec.Code, ctrlBody)
	}
	if strings.Contains(ctrlBody, "internal_error") || strings.Contains(ctrlBody, "secret-internal-model-xyz") || strings.Contains(ctrlBody, "14500000000") || strings.Contains(ctrlBody, "wan2.1-t2v-1.3b") {
		t.Fatalf("control models/load leaked internal error details: %s", ctrlBody)
	}
	var ctrlJSON struct {
		OK    bool `json:"ok"`
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal([]byte(ctrlBody), &ctrlJSON); err != nil {
		t.Fatalf("decode control error JSON: %v (body=%s)", err, ctrlBody)
	}
	if ctrlJSON.Error.Code != localmodels.CodeMemoryArbiterExclusiveLeaseActive {
		t.Fatalf("control error code = %q, want %s", ctrlJSON.Error.Code, localmodels.CodeMemoryArbiterExclusiveLeaseActive)
	}

	// 2. Gateway POST /v1/chat/completions must return HTTP 503 with safe message.
	chatReq, _ := http.NewRequest(
		http.MethodPost,
		status.BaseURL+"/chat/completions",
		bytes.NewReader([]byte(`{"model":"qwen3-8b","messages":[{"role":"user","content":"hello"}]}`)),
	)
	chatReq.Header.Set("Authorization", "Bearer "+apiKey)
	chatReq.Header.Set("Content-Type", "application/json")
	chatResp, err := http.DefaultClient.Do(chatReq)
	if err != nil {
		t.Fatalf("POST /v1/chat/completions: %v", err)
	}
	chatRaw, _ := io.ReadAll(chatResp.Body)
	_ = chatResp.Body.Close()
	if chatResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("chat completions status = %d, want 503; body=%s", chatResp.StatusCode, string(chatRaw))
	}
	if strings.Contains(string(chatRaw), "secret-internal-model-xyz") || strings.Contains(string(chatRaw), "14500000000") || strings.Contains(string(chatRaw), "wan2.1-t2v-1.3b") {
		t.Fatalf("chat completions leaked internal arbiter details: %s", string(chatRaw))
	}

	// 3. Gateway POST /v1/embeddings must return HTTP 503 with safe message.
	embReq, _ := http.NewRequest(
		http.MethodPost,
		status.BaseURL+"/embeddings",
		bytes.NewReader([]byte(`{"model":"bge-m3-embed","input":"hello"}`)),
	)
	embReq.Header.Set("Authorization", "Bearer "+apiKey)
	embReq.Header.Set("Content-Type", "application/json")
	embResp, err := http.DefaultClient.Do(embReq)
	if err != nil {
		t.Fatalf("POST /v1/embeddings: %v", err)
	}
	embRaw, _ := io.ReadAll(embResp.Body)
	_ = embResp.Body.Close()
	if embResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("embeddings status = %d, want 503; body=%s", embResp.StatusCode, string(embRaw))
	}
	if strings.Contains(string(embRaw), "secret-internal-model-xyz") || strings.Contains(string(embRaw), "14500000000") || strings.Contains(string(embRaw), "wan2.1-t2v-1.3b") {
		t.Fatalf("embeddings leaked internal arbiter details: %s", string(embRaw))
	}

	// 4. Control HTTP with a GatewayError carrying an arbiter code and unset Status
	// must still be forced to HTTP 503 and sanitized message.
	svc2, err := NewService(Options{
		StateDirectory: t.TempDir(),
		Catalog:        cat,
		Lifecycle: arbiterDenyingLifecycle{err: &GatewayError{
			Code:    localmodels.CodeMemoryArbiterInsufficientHeadroom,
			Message: rawSecretDetail,
			Status:  0,
		}},
		AirgapEnabled:      func() bool { return false },
		DiscoverLANIPs:     func() []string { return nil },
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewService2: %v", err)
	}
	t.Cleanup(func() { svc2.Close(context.Background()) })
	ctrlRec2 := httptest.NewRecorder()
	ctrlReq2 := httptest.NewRequest(http.MethodPost, "/v1/unified-gateway/models/load", strings.NewReader(`{"model_id":"qwen3-8b"}`))
	ctrlReq2.Header.Set("Content-Type", "application/json")
	svc2.ControlHTTPHandler().ServeHTTP(ctrlRec2, ctrlReq2)
	if ctrlRec2.Code != http.StatusServiceUnavailable {
		t.Fatalf("control models/load GatewayError status = %d, want 503; body=%s", ctrlRec2.Code, ctrlRec2.Body.String())
	}
	if strings.Contains(ctrlRec2.Body.String(), "secret-internal-model-xyz") || strings.Contains(ctrlRec2.Body.String(), "14500000000") {
		t.Fatalf("control models/load GatewayError leaked internal details: %s", ctrlRec2.Body.String())
	}
}
