package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeImageProvider struct {
	mu       sync.Mutex
	models   []ModelInfo
	inFlight atomic.Int32
	maxSeen  atomic.Int32
	blockCh  chan struct{}
	started  chan struct{}
	lastReq  ImageGenerateInput
	err      error
}

func (f *fakeImageProvider) ListImageModels(_ context.Context) []ModelInfo {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]ModelInfo, len(f.models))
	copy(out, f.models)
	return out
}

func (f *fakeImageProvider) GenerateImages(ctx context.Context, req ImageGenerateInput) (ImageGenerateOutput, error) {
	cur := f.inFlight.Add(1)
	defer f.inFlight.Add(-1)
	for {
		prev := f.maxSeen.Load()
		if cur <= prev || f.maxSeen.CompareAndSwap(prev, cur) {
			break
		}
	}
	f.mu.Lock()
	f.lastReq = req
	blockCh := f.blockCh
	started := f.started
	retErr := f.err
	f.mu.Unlock()

	if started != nil {
		select {
		case started <- struct{}{}:
		default:
		}
	}
	if blockCh != nil {
		select {
		case <-blockCh:
		case <-ctx.Done():
			return ImageGenerateOutput{}, ctx.Err()
		}
	}
	if retErr != nil {
		return ImageGenerateOutput{}, retErr
	}
	pngStub := base64.StdEncoding.EncodeToString([]byte("\x89PNG\r\n\x1a\nfake-image"))
	items := make([]ImageGenerateItem, req.N)
	for i := range items {
		items[i] = ImageGenerateItem{B64JSON: pngStub}
	}
	return ImageGenerateOutput{
		Created: 1735234567,
		Model:   req.ModelID,
		Data:    items,
	}, nil
}

func TestImagesGenerationsEndpointValidationSecurityAndActivity(t *testing.T) {
	var (
		actMu     sync.Mutex
		actEvents []struct {
			kind, target, boundary, state string
			sent, recv                    int64
		}
	)
	imgProv := &fakeImageProvider{
		models: []ModelInfo{{
			ID:             "flux2-klein-4b",
			Name:           "FLUX.2 Klein 4B",
			Kind:           ModelKindImageGeneration,
			Capabilities:   []string{CapabilityImageGeneration},
			State:          "idle",
			Engine:         "mflux",
			MaxConcurrency: 1,
			Installed:      true,
		}},
	}
	cat := &fakeCatalog{
		models: []ModelInfo{{
			ID:             "qwen3.5-9b",
			Name:           "Qwen 3.5 9B",
			Kind:           ModelKindLLM,
			Capabilities:   []string{CapabilityChat},
			State:          "loaded",
			Engine:         "omlx",
			BaseURL:        "http://127.0.0.1:8000",
			ServedModel:    "qwen3.5-9b",
			MaxConcurrency: 2,
			Installed:      true,
		}},
	}
	svc, err := NewService(Options{
		StateDirectory: t.TempDir(),
		Catalog:        cat,
		Images:         imgProv,
		AirgapEnabled:  func() bool { return false },
		DiscoverLANIPs: func() []string { return nil },
		RecordActivity: func(kind, modelTarget, boundary, state string, sentBytes, receivedBytes int64) {
			actMu.Lock()
			actEvents = append(actEvents, struct {
				kind, target, boundary, state string
				sent, recv                    int64
			}{kind, modelTarget, boundary, state, sentBytes, receivedBytes})
			actMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	port := freeLoopbackPort(t)
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	snap, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	key, _ := svc.SecretAPIKey()

	if !strings.HasSuffix(snap.Endpoints.ImagesGenerations, "/v1/images/generations") {
		t.Fatalf("unexpected ImagesGenerations endpoint: %q", snap.Endpoints.ImagesGenerations)
	}

	postRaw := func(rawBody string, headers map[string]string) (*http.Response, []byte) {
		req, _ := http.NewRequest(http.MethodPost, snap.Endpoints.ImagesGenerations, strings.NewReader(rawBody))
		req.Header.Set("Authorization", "Bearer "+key)
		req.Header.Set("Content-Type", "application/json")
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, doErr := http.DefaultClient.Do(req)
		if doErr != nil {
			t.Fatalf("POST /v1/images/generations: %v", doErr)
		}
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp, b
	}

	// 1. Valid request with n=2, size=768x768, default b64_json.
	secretPrompt := "top-secret-zebra-prompt-do-not-log"
	r, b := postRaw(`{"model":"flux2-klein-4b","prompt":"`+secretPrompt+`","n":2,"size":"768x768","response_format":"b64_json"}`, nil)
	if r.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", r.StatusCode, b)
	}
	var okResp struct {
		Created int64 `json:"created"`
		Data    []struct {
			B64JSON string `json:"b64_json"`
		} `json:"data"`
	}
	if err := json.Unmarshal(b, &okResp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if okResp.Created != 1735234567 || len(okResp.Data) != 2 || okResp.Data[0].B64JSON == "" {
		t.Fatalf("unexpected image response: %+v", okResp)
	}
	if imgProv.lastReq.Width != 768 || imgProv.lastReq.Height != 768 || imgProv.lastReq.N != 2 {
		t.Fatalf("unexpected provider request: %+v", imgProv.lastReq)
	}

	// Verify networkactivity recorded image_generation with device-perspective bytes and ZERO prompt content!
	actMu.Lock()
	foundImgAct := false
	for _, ev := range actEvents {
		if strings.Contains(ev.target, secretPrompt) || strings.Contains(ev.kind, secretPrompt) {
			t.Fatalf("prompt text leaked into networkactivity: %+v", ev)
		}
		if ev.kind == "image_generation" && ev.target == "flux2-klein-4b" && ev.state == "complete" {
			foundImgAct = true
			if ev.sent <= 0 || ev.recv <= 0 {
				t.Fatalf("expected positive device sent/received bytes, got %+v", ev)
			}
		}
	}
	actMu.Unlock()
	if !foundImgAct {
		t.Fatalf("expected image_generation activity event, got %+v", actEvents)
	}

	// 2. Reject invalid inputs fail-closed.
	badCases := []struct {
		name       string
		body       string
		headers    map[string]string
		wantStatus int
	}{
		{
			name:       "reject_url_response_format",
			body:       `{"model":"flux2-klein-4b","prompt":"cat","response_format":"url"}`,
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "reject_empty_prompt",
			body:       `{"model":"flux2-klein-4b","prompt":"   "}`,
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "reject_oversized_prompt",
			body:       `{"model":"flux2-klein-4b","prompt":"` + strings.Repeat("a", 4001) + `"}`,
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "reject_n_out_of_range",
			body:       `{"model":"flux2-klein-4b","prompt":"cat","n":5}`,
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "reject_n_zero",
			body:       `{"model":"flux2-klein-4b","prompt":"cat","n":0}`,
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "reject_disallowed_size",
			body:       `{"model":"flux2-klein-4b","prompt":"cat","size":"4096x4096"}`,
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "reject_duplicate_json_key",
			body:       `{"model":"flux2-klein-4b","model":"other","prompt":"cat"}`,
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "reject_non_canonical_key_casing",
			body:       `{"Model":"flux2-klein-4b","prompt":"cat"}`,
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "reject_unknown_field",
			body:       `{"model":"flux2-klein-4b","prompt":"cat","evil_flag":true}`,
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "reject_chat_model_wrong_capability",
			body:       `{"model":"qwen3.5-9b","prompt":"cat"}`,
			wantStatus: http.StatusBadRequest,
		},
		{
			name:       "reject_origin_header",
			body:       `{"model":"flux2-klein-4b","prompt":"cat"}`,
			headers:    map[string]string{"Origin": "https://evil.example"},
			wantStatus: http.StatusForbidden,
		},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			resp, respBody := postRaw(tc.body, tc.headers)
			if resp.StatusCode != tc.wantStatus {
				t.Fatalf("%s: status=%d want=%d body=%s", tc.name, resp.StatusCode, tc.wantStatus, respBody)
			}
		})
	}

	// 3. Unexposed image model MUST return 404.
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{
		ModelExposure: map[string]bool{"flux2-klein-4b": false},
	}); err != nil {
		t.Fatalf("hide image model: %v", err)
	}
	rHidden, _ := postRaw(`{"model":"flux2-klein-4b","prompt":"cat"}`, nil)
	if rHidden.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for unexposed image model, got %d", rHidden.StatusCode)
	}
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{
		ModelExposure: map[string]bool{"flux2-klein-4b": true},
	}); err != nil {
		t.Fatalf("re-expose image model: %v", err)
	}

	// 4. Exclusive concurrency lock (MaxConcurrency=1) + client disconnect cancellation.
	imgProv.mu.Lock()
	imgProv.blockCh = make(chan struct{})
	imgProv.started = make(chan struct{}, 2)
	imgProv.mu.Unlock()

	cancelCtx, cancelReq := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		req, _ := http.NewRequestWithContext(cancelCtx, http.MethodPost, snap.Endpoints.ImagesGenerations, bytes.NewBufferString(`{"model":"flux2-klein-4b","prompt":"first"}`))
		req.Header.Set("Authorization", "Bearer "+key)
		req.Header.Set("Content-Type", "application/json")
		resp, doErr := http.DefaultClient.Do(req)
		if doErr == nil {
			_ = resp.Body.Close()
		}
	}()
	select {
	case <-imgProv.started:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for first image generation to start")
	}
	// Cancel first client -> frees exclusive slot so second request succeeds once unblocked.
	cancelReq()
	wg.Wait()

	imgProv.mu.Lock()
	close(imgProv.blockCh)
	imgProv.blockCh = nil
	imgProv.mu.Unlock()

	r2, b2 := postRaw(`{"model":"flux2-klein-4b","prompt":"after cancel"}`, nil)
	if r2.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 after cancelled request released slot, got %d: %s", r2.StatusCode, b2)
	}
	if imgProv.maxSeen.Load() > 1 {
		t.Fatalf("expected exclusive concurrency <= 1, observed max=%d", imgProv.maxSeen.Load())
	}
}

type countingImageResolver struct {
	listCalls    atomic.Int32
	resolveCalls atomic.Int32
	genCalls     atomic.Int32
}

func (c *countingImageResolver) ListImageModels(_ context.Context) []ModelInfo {
	c.listCalls.Add(1)
	return nil
}

func (c *countingImageResolver) ResolveImageModels(_ context.Context, _ string, _ bool) []ModelInfo {
	c.resolveCalls.Add(1)
	return nil
}

func (c *countingImageResolver) GenerateImages(_ context.Context, _ ImageGenerateInput) (ImageGenerateOutput, error) {
	c.genCalls.Add(1)
	return ImageGenerateOutput{}, nil
}

func TestImagesAndModelsPreCanceledContextZeroProviderCalls(t *testing.T) {
	t.Parallel()

	prov := &countingImageResolver{}
	svc, err := NewService(Options{
		StateDirectory: t.TempDir(),
		Images:         prov,
		AirgapEnabled:  func() bool { return false },
		DiscoverLANIPs: func() []string { return nil },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	key, _ := svc.SecretAPIKey()
	port := svc.Config().Port

	preCanceled, cancel := context.WithCancel(context.Background())
	cancel()

	routes := []struct {
		method string
		path   string
		body   string
	}{
		{method: http.MethodPost, path: "/v1/images/generations", body: `{"model":"flux2-klein-4b","prompt":"canceled","response_format":"b64_json"}`},
		{method: http.MethodGet, path: "/v1/models"},
		{method: http.MethodGet, path: "/v1/models/flux2-klein-4b"},
	}
	hostPort := "127.0.0.1:" + strconv.Itoa(port)
	for _, rt := range routes {
		req := httptest.NewRequest(rt.method, "http://"+hostPort+rt.path, strings.NewReader(rt.body))
		req.Host = hostPort
		req.RemoteAddr = "127.0.0.1:54321"
		req.Header.Set("Authorization", "Bearer "+key)
		if rt.body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		req = req.WithContext(preCanceled)
		rec := httptest.NewRecorder()
		svc.handler.ServeHTTP(rec, req)
	}

	if prov.listCalls.Load() != 0 || prov.resolveCalls.Load() != 0 || prov.genCalls.Load() != 0 {
		t.Fatalf("pre-canceled public requests invoked image provider (list=%d resolve=%d gen=%d), want (0, 0, 0)",
			prov.listCalls.Load(), prov.resolveCalls.Load(), prov.genCalls.Load())
	}
}
