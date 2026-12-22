package localmodels

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	ctrlserver "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/control"
)

type muxFakeController struct{}

func (muxFakeController) Status(context.Context) (map[string]any, error) {
	return map[string]any{}, nil
}
func (muxFakeController) Runtimes(context.Context) (any, error) { return nil, nil }
func (muxFakeController) Runners(context.Context) (any, error)  { return nil, nil }
func (muxFakeController) Runner(context.Context, string) (any, bool, error) {
	return nil, false, nil
}
func (muxFakeController) StopRunner(context.Context, string) (any, bool, error) {
	return nil, false, nil
}
func (muxFakeController) Services(context.Context) (any, error) { return nil, nil }
func (muxFakeController) StartService(context.Context, ctrlserver.ServiceStart) (any, bool, error) {
	return nil, false, nil
}
func (muxFakeController) StopService(context.Context, string) (any, bool, error) {
	return nil, false, nil
}
func (muxFakeController) Shutdown()           {}
func (muxFakeController) ShutdownIfIdle() int { return 0 }

func unifiedMuxForTest() http.Handler {
	logs := NewLocalModelsControlHTTPHandler(EngineLogsOptions{
		OnResetDefaults: func(context.Context, string) (ResetDefaultsResponse, error) {
			return ResetDefaultsResponse{Noop: true, Summary: "noop"}, nil
		},
	})
	storage := NewModelStorageHTTPHandler(ModelStorageOptions{})
	return NewUnifiedLocalModelsControlHandler(logs, storage)
}

func TestUnifiedLocalModelsControlHandlerDispatchesEveryRoute(t *testing.T) {
	handler := unifiedMuxForTest()
	cases := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/v1/local-models/logs", ""},
		{http.MethodPost, "/v1/local-models/reset-defaults", `{}`},
		{http.MethodGet, "/v1/local-models/storage", ""},
		{http.MethodPost, "/v1/local-models/storage/relocate/preflight", `{"target_dir":"/tmp/x/models"}`},
		{http.MethodPost, "/v1/local-models/storage/relocate", `{"target_dir":"/tmp/x/models"}`},
		{http.MethodPost, "/v1/local-models/storage/relocate/cancel", `{}`},
		{http.MethodPost, "/v1/local-models/trash-delete", `{"model_id":"qwen3-4b:Q4_K_M","permanent":false}`},
	}
	for _, tc := range cases {
		rec := httptest.NewRecorder()
		var body io.Reader
		if tc.body != "" {
			body = strings.NewReader(tc.body)
		}
		handler.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, body))
		if rec.Code == http.StatusNotFound && strings.Contains(rec.Body.String(), "Unknown local-models control endpoint") {
			t.Fatalf("%s %s returned unknown-endpoint 404: %s", tc.method, tc.path, rec.Body.String())
		}
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/local-models/nope", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("unknown path = %d, want 404", rec.Code)
	}
}

func TestUnifiedLocalModelsControlHandlerOverUnixSocket(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix socket wiring test")
	}
	handler := NewUnifiedLocalModelsControlHandler(
		NewLocalModelsControlHTTPHandler(EngineLogsOptions{
			OnResetDefaults: func(context.Context, string) (ResetDefaultsResponse, error) {
				return ResetDefaultsResponse{Noop: true, Summary: "noop"}, nil
			},
		}),
		NewModelStorageHTTPHandler(ModelStorageOptions{}),
	)
	stateDir := t.TempDir()
	server, err := ctrlserver.New(stateDir, muxFakeController{})
	if err != nil {
		t.Fatal(err)
	}
	server.SetLocalModelsHandler(handler)
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Close(ctx)
	})
	socketPath, err := ctrlserver.SocketPath(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	client := unixHTTPClient(socketPath)
	for _, tc := range []struct{ method, path, body string }{
		{http.MethodGet, "/v1/local-models/logs", ""},
		{http.MethodPost, "/v1/local-models/reset-defaults", `{}`},
		{http.MethodGet, "/v1/local-models/storage", ""},
		{http.MethodPost, "/v1/local-models/storage/relocate/cancel", `{}`},
		{http.MethodPost, "/v1/local-models/trash-delete", `{"model_id":"qwen3-4b:Q4_K_M","permanent":false}`},
	} {
		var body io.Reader
		if tc.body != "" {
			body = strings.NewReader(tc.body)
		}
		req, err := http.NewRequest(tc.method, "http://control.sock"+tc.path, body)
		if err != nil {
			t.Fatal(err)
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatalf("%s %s over unix socket: %v", tc.method, tc.path, err)
		}
		raw, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if res.StatusCode == http.StatusNotFound && strings.Contains(string(raw), "Unknown local-models control endpoint") {
			t.Fatalf("%s %s over unix socket returned unknown-endpoint 404: %s", tc.method, tc.path, raw)
		}
	}
}

func TestUnifiedLocalModelsPreflightBothSpellingsOverUnixSocket(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix socket wiring test")
	}
	fake := newFakeTool(t)
	entry := storageModelEntry(t, fake, "idle", true)
	fake.write("status.json", status(entry))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())
	handler := NewUnifiedLocalModelsControlHandler(
		NewLocalModelsControlHTTPHandler(EngineLogsOptions{}),
		NewModelStorageHTTPHandler(ModelStorageOptions{Library: library}),
	)
	stateDir := t.TempDir()
	server, err := ctrlserver.New(stateDir, muxFakeController{})
	if err != nil {
		t.Fatal(err)
	}
	server.SetLocalModelsHandler(handler)
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Close(ctx)
	})
	socketPath, err := ctrlserver.SocketPath(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	client := unixHTTPClient(socketPath)
	target := filepath.Join(t.TempDir(), "dest", "models")
	payload := `{"target_dir":` + strconv.Quote(target) + `}`
	for _, path := range []string{
		"/v1/local-models/storage/preflight",
		"/v1/local-models/storage/relocate/preflight",
	} {
		req, err := http.NewRequest(http.MethodPost, "http://control.sock"+path, strings.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		raw, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if res.StatusCode != http.StatusOK {
			t.Fatalf("POST %s = %d %s, want exact 200", path, res.StatusCode, raw)
		}
		if !strings.Contains(string(raw), `"ok":true`) {
			t.Fatalf("POST %s body = %s, want ok payload", path, raw)
		}
	}
	for _, tc := range []struct{ method, path string }{
		{http.MethodGet, "/v1/local-models/logs"},
		{http.MethodGet, "/v1/local-models/storage"},
		{http.MethodPost, "/v1/local-models/storage/relocate/cancel"},
	} {
		req, err := http.NewRequest(tc.method, "http://control.sock"+tc.path, nil)
		if err != nil {
			t.Fatal(err)
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", tc.method, tc.path, err)
		}
		_ = res.Body.Close()
		if res.StatusCode != http.StatusOK {
			t.Fatalf("%s %s = %d, want 200", tc.method, tc.path, res.StatusCode)
		}
	}
}

func unixHTTPClient(socketPath string) *http.Client {
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var dialer net.Dialer
			return dialer.DialContext(ctx, "unix", socketPath)
		},
	}
	return &http.Client{Transport: transport, Timeout: 10 * time.Second}
}
