package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestEngineLogsHTTPReadOnlyAllowlistAndRedaction(t *testing.T) {
	lmDir := t.TempDir()
	daemonDir := t.TempDir()
	omlxLogsDir := filepath.Join(lmDir, "logs")
	if err := os.MkdirAll(omlxLogsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	omlxLog := filepath.Join(omlxLogsDir, "omlx.log")
	content := strings.Join([]string{
		"2026-12-22T08:00:01Z INFO omlx boot ok",
		"2026-12-22T08:00:02Z DEBUG Authorization: Bearer sk-super-secret-1234567890abcdef",
		"2026-12-22T08:00:03Z DEBUG upstream https://user:pass123@relay.example.com/v1?api_key=leak999",
		"2026-12-22T08:00:04Z INFO decode 120 tokens in 1500ms (80.0 tok/s)",
	}, "\n") + "\n"
	if err := os.WriteFile(omlxLog, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}

	// Symlink trap for llama-server must be rejected cleanly.
	if runtime.GOOS != "windows" {
		secretOutside := filepath.Join(t.TempDir(), "etc-secret.txt")
		_ = os.WriteFile(secretOutside, []byte("OUTSIDE_SECRET_LINE\n"), 0o600)
		_ = os.Symlink(secretOutside, filepath.Join(omlxLogsDir, "llama-server.log"))
	}

	resetCalled := false
	resetModel := ""
	handler := NewLocalModelsControlHTTPHandler(EngineLogsOptions{
		LocalModelsStateDir: lmDir,
		DaemonStateDir:      daemonDir,
		OnResetDefaults: func(_ context.Context, modelID string) (ResetDefaultsResponse, error) {
			resetCalled = true
			resetModel = modelID
			return ResetDefaultsResponse{
				RestoredKeys:    []string{"daemon.idle_unload_ttl_sec"},
				RestartedOMLX:   true,
				ReloadedModelID: modelID,
				Summary:         "ok",
			}, nil
		},
	})

	// 1. Valid GET returns redacted lines and strips secrets.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/v1/local-models/logs?source=omlx&lines=50", nil)
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET logs status = %d body = %s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	for _, secret := range []string{"sk-super-secret-1234567890abcdef", "pass123", "leak999"} {
		if strings.Contains(body, secret) {
			t.Fatalf("secret %q leaked in engine logs response: %s", secret, body)
		}
	}
	if !strings.Contains(body, "80.0 tok/s") {
		t.Fatalf("expected non-secret telemetry line in response: %s", body)
	}

	// 2. Symlink source is NOT exposed.
	if runtime.GOOS != "windows" {
		symRec := httptest.NewRecorder()
		symReq := httptest.NewRequest(http.MethodGet, "/v1/local-models/logs?source=llama-server", nil)
		handler.ServeHTTP(symRec, symReq)
		if strings.Contains(symRec.Body.String(), "OUTSIDE_SECRET_LINE") {
			t.Fatalf("symlink outside allowlist was read: %s", symRec.Body.String())
		}
	}

	// 3. Path traversal / unknown source is rejected with 400.
	badRec := httptest.NewRecorder()
	badReq := httptest.NewRequest(http.MethodGet, "/v1/local-models/logs?source=../../etc/passwd", nil)
	handler.ServeHTTP(badRec, badReq)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("traversal source status = %d, want 400", badRec.Code)
	}

	// 4. Non-GET on /v1/local-models/logs is rejected with 405.
	postLogsRec := httptest.NewRecorder()
	postLogsReq := httptest.NewRequest(http.MethodPost, "/v1/local-models/logs", nil)
	handler.ServeHTTP(postLogsRec, postLogsReq)
	if postLogsRec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST /logs status = %d, want 405", postLogsRec.Code)
	}

	// 5. POST /v1/local-models/reset-defaults invokes handler & validates model_id.
	resetRec := httptest.NewRecorder()
	resetReq := httptest.NewRequest(http.MethodPost, "/v1/local-models/reset-defaults", bytes.NewBufferString(`{"model_id":"qwen3-14b:4bit"}`))
	handler.ServeHTTP(resetRec, resetReq)
	if resetRec.Code != http.StatusOK || !resetCalled || resetModel != "qwen3-14b:4bit" {
		t.Fatalf("reset-defaults failed: status=%d called=%v model=%q body=%s", resetRec.Code, resetCalled, resetModel, resetRec.Body.String())
	}
	var env struct {
		OK   bool                  `json:"ok"`
		Data ResetDefaultsResponse `json:"data"`
	}
	if err := json.Unmarshal(resetRec.Body.Bytes(), &env); err != nil || !env.OK || !env.Data.RestartedOMLX {
		t.Fatalf("unexpected reset-defaults response: %s", resetRec.Body.String())
	}
}
