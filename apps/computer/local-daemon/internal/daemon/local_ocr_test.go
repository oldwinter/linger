package daemon

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

func setupDaemonONNXStub(t *testing.T) (stateDir, baseDir, toolsDir, modDir, pythonPath string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX Python stub used for daemon OCR integration test")
	}
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable")
	}
	root := t.TempDir()
	stateDir = filepath.Join(root, "state")
	baseDir = filepath.Join(root, "models")
	toolsDir = filepath.Join(root, "tools")
	modDir = filepath.Join(root, "mod")

	pkgDir := filepath.Join(modDir, "localmodels_multimodal", "workers")
	if err := os.MkdirAll(pkgDir, 0o700); err != nil {
		t.Fatalf("mkdir workers: %v", err)
	}
	for _, f := range []string{
		filepath.Join(modDir, "localmodels_multimodal", "__init__.py"),
		filepath.Join(pkgDir, "__init__.py"),
	} {
		if err := os.WriteFile(f, []byte(""), 0o600); err != nil {
			t.Fatalf("write init: %v", err)
		}
	}
	stubServer := `
import argparse, json, os, signal, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

parser = argparse.ArgumentParser()
parser.add_argument("--host", default="127.0.0.1")
parser.add_argument("--port", type=int, default=0)
parser.add_argument("--models-root", required=True)
parser.add_argument("--state-dir", default="")
parser.add_argument("--hardware-accel-mode", default="auto")
args, _ = parser.parse_known_args()
token = os.environ.get("LINGER_ONNX_AUTH_TOKEN", "")

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *a):
        return
    def _send(self, code, payload):
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)
    def _auth(self):
        return self.headers.get("Authorization") == f"Bearer {token}"
    def do_GET(self):
        if not self._auth():
            self._send(401, {"error": {"code": "UNAUTHORIZED", "message": "denied"}})
            return
        self._send(200, {"status": "ok", "provider": "CPUExecutionProvider", "hardware_accel": False, "loaded_models": ["pp-ocrv6-medium"]})
    def do_POST(self):
        if not self._auth():
            self._send(401, {"error": {"code": "UNAUTHORIZED", "message": "denied"}})
            return
        n = int(self.headers.get("Content-Length", "0"))
        _ = self.rfile.read(n)
        self._send(200, {
            "text": "Daemon OCR Verified",
            "lines": [{"text": "Daemon OCR Verified", "confidence": 0.991, "box": [[0, 0], [120, 0], [120, 24], [0, 24]]}],
            "latency_ms": 14,
            "provider": "CPUExecutionProvider",
            "model": "pp-ocrv6-medium",
        })

srv = ThreadingHTTPServer((args.host, args.port), Handler)
srv.daemon_threads = True
def stop(*_a):
    threading.Thread(target=srv.shutdown, daemon=True).start()
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
sys.stdout.write(json.dumps({"event": "ready", "host": args.host, "port": srv.server_address[1], "provider": "CPUExecutionProvider"}) + "\n")
sys.stdout.flush()
try:
    srv.serve_forever(poll_interval=0.05)
finally:
    srv.server_close()
`
	if err := os.WriteFile(filepath.Join(pkgDir, "onnx_server.py"), []byte(stubServer), 0o600); err != nil {
		t.Fatalf("write stub onnx_server.py: %v", err)
	}

	ocrRoot := filepath.Join(baseDir, "multimodal", multimodal.ONNXEngineID, "PP-OCRv6-medium-ONNX")
	detDir := filepath.Join(ocrRoot, "det")
	recDir := filepath.Join(ocrRoot, "rec")
	for _, d := range []string{stateDir, toolsDir, detDir, recDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}
	stubContent := []byte("stub")
	stubSum := sha256.Sum256(stubContent)
	stubSHA := hex.EncodeToString(stubSum[:])
	stubSize := int64(len(stubContent))
	for _, f := range []string{
		filepath.Join(detDir, "inference.onnx"),
		filepath.Join(detDir, "inference.yml"),
		filepath.Join(recDir, "inference.onnx"),
		filepath.Join(recDir, "inference.yml"),
	} {
		if err := os.WriteFile(f, stubContent, 0o600); err != nil {
			t.Fatalf("write %s: %v", f, err)
		}
	}
	manifestBytes, err := json.Marshal(map[string]any{
		"schema_version": 2,
		"file_count":     4,
		"bytes_total":    stubSize * 4,
		"artifacts": []map[string]any{
			{
				"repo_id":     "PaddlePaddle/PP-OCRv6_medium_det_onnx",
				"subdir":      "det",
				"revision":    "main",
				"file_count":  2,
				"bytes_total": stubSize * 2,
				"files": []map[string]any{
					{"path": "inference.onnx", "size": stubSize, "sha256": stubSHA},
					{"path": "inference.yml", "size": stubSize, "sha256": stubSHA},
				},
			},
			{
				"repo_id":     "PaddlePaddle/PP-OCRv6_medium_rec_onnx",
				"subdir":      "rec",
				"revision":    "main",
				"file_count":  2,
				"bytes_total": stubSize * 2,
				"files": []map[string]any{
					{"path": "inference.onnx", "size": stubSize, "sha256": stubSHA},
					{"path": "inference.yml", "size": stubSize, "sha256": stubSHA},
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("marshal pp-ocrv6 manifest: %v", err)
	}
	if err := os.WriteFile(filepath.Join(ocrRoot, ".complete.json"), manifestBytes, 0o600); err != nil {
		t.Fatalf("write pp-ocrv6 .complete.json: %v", err)
	}
	return stateDir, baseDir, toolsDir, modDir, py
}

func TestLocalMediaGatewayAndControlLocalOCR(t *testing.T) {
	t.Parallel()
	stateDir, baseDir, toolsDir, modDir, py := setupDaemonONNXStub(t)

	adapter, err := multimodal.NewONNXAdapter(multimodal.ONNXConfig{
		StateDirectory:  stateDir,
		BaseDirectory:   baseDir,
		ToolsDirectory:  toolsDir,
		PythonPath:      py,
		ModuleDirectory: modDir,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}
	svc, err := NewLocalMediaService(LocalMediaOptions{
		StateDirectory: stateDir,
		BaseDirectory:  baseDir,
		ToolsDirectory: toolsDir,
		ONNX:           adapter,
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })
	if err := svc.Start(); err != nil {
		t.Fatalf("start local media gateway: %v", err)
	}

	pngBytes := []byte{
		0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
		0x00, 0x00, 0x00, 0x0D, 'I', 'H', 'D', 'R',
	}
	reqBody, _ := json.Marshal(map[string]any{
		"image_base64": base64.StdEncoding.EncodeToString(pngBytes),
		"mime_type":    "image/png",
	})

	// 1. Unauthenticated gateway call -> 401.
	resp, err := http.Post(svc.GatewayURL()+"/v1/local-media/ocr", "application/json", bytes.NewReader(reqBody))
	if err != nil {
		t.Fatalf("post unauth ocr: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth status = %d, want 401", resp.StatusCode)
	}

	// 2. Authenticated gateway call -> 200 with structured OCR payload.
	req, _ := http.NewRequest(http.MethodPost, svc.GatewayURL()+"/v1/local-media/ocr", bytes.NewReader(reqBody))
	req.Header.Set("Authorization", "Bearer "+svc.BearerToken())
	req.Header.Set("Content-Type", "application/json")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("post auth ocr: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("auth status = %d, want 200", resp.StatusCode)
	}
	var ocrOut struct {
		Text     string `json:"text"`
		Provider string `json:"provider"`
		Model    string `json:"model"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&ocrOut); err != nil {
		t.Fatalf("decode gateway ocr: %v", err)
	}
	if ocrOut.Text != "Daemon OCR Verified" || ocrOut.Model != "pp-ocrv6-medium" {
		t.Fatalf("unexpected gateway ocr output: %+v", ocrOut)
	}

	// 3. LocalAiController `local_ocr` action succeeds with identical structure.
	ctrl := NewLocalAiController("comp-ocr-test")
	ctrl.SetLocalMedia(svc)
	ctrlRes, err := ctrl.Execute("local_ocr", reqBody)
	if err != nil {
		t.Fatalf("ctrl.Execute(local_ocr): %v", err)
	}
	if ctrlRes["text"] != "Daemon OCR Verified" {
		t.Fatalf("unexpected ctrl local_ocr result: %+v", ctrlRes)
	}

	// 4. gateway.json carries computer_id when bound via SetComputerID.
	svc.SetComputerID("comp-local-a")
	gwRaw, err := os.ReadFile(filepath.Join(stateDir, localMediaGatewayDirName, localMediaGatewayFileName))
	if err != nil {
		t.Fatalf("read gateway.json: %v", err)
	}
	var gwDesc LocalMediaGatewayDescriptor
	if err := json.Unmarshal(gwRaw, &gwDesc); err != nil {
		t.Fatalf("unmarshal gateway.json: %v", err)
	}
	if gwDesc.ComputerID != "comp-local-a" {
		t.Fatalf("gateway.json computer_id = %q, want comp-local-a", gwDesc.ComputerID)
	}
}

func TestLocalMediaAsyncEmbeddingInstallAutoPublishesAndCloseRevokesDescriptor(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell stub used for async multimodal test")
	}
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable")
	}

	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	baseDir := filepath.Join(root, "models")
	toolsDir := filepath.Join(root, "tools")
	modDir := filepath.Join(root, "mod")

	// Install fake onnx-runtime launcher in toolsDir so ONNXAdapter.Installed() == true.
	venvBin := filepath.Join(toolsDir, "multimodal", multimodal.ONNXEngineID, "venv", "bin")
	if err := os.MkdirAll(venvBin, 0o700); err != nil {
		t.Fatalf("mkdir venvBin: %v", err)
	}
	if err := os.WriteFile(filepath.Join(venvBin, "python"), []byte("#!/bin/sh\nexec \""+py+"\" \"$@\"\n"), 0o700); err != nil {
		t.Fatalf("write venv python: %v", err)
	}
	if err := os.WriteFile(filepath.Join(venvBin, multimodal.ONNXLauncherName), []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatalf("write launcher: %v", err)
	}

	// Stub python package that simulates a 450ms async embedding download and writes weights before exiting.
	pkgDir := filepath.Join(modDir, "localmodels_multimodal")
	if err := os.MkdirAll(pkgDir, 0o700); err != nil {
		t.Fatalf("mkdir pkgDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "__init__.py"), []byte(""), 0o600); err != nil {
		t.Fatalf("write init: %v", err)
	}
	stubMain := `
import json, os, sys, time
from pathlib import Path

args = sys.argv[1:]
base_dir = ""
for i, a in enumerate(args):
    if a == "--base-dir" and i + 1 < len(args):
        base_dir = args[i + 1]

if len(args) >= 2 and args[0] == "status":
    print(json.dumps({
        "observed_at": "2026-12-22T00:00:00Z",
        "platform": {"os": "darwin", "arch": "arm64", "apple_silicon": True, "supported": True},
        "engines": [],
        "models": [],
    }))
    sys.exit(0)

if len(args) >= 3 and args[0] == "model" and args[1] == "download":
    print(json.dumps({"event": "progress", "phase": "download", "done_bytes": 100, "total_bytes": 1000}), flush=True)
    time.sleep(0.45)
    emb_dir = Path(base_dir) / "multimodal" / "onnx-runtime" / "Qwen3-Embedding-0.6B-ONNX" / "onnx"
    emb_dir.mkdir(parents=True, exist_ok=True)
    (emb_dir / "model_int8.onnx").write_bytes(b"fake-onnx-weights")
    (emb_dir.parent / "tokenizer.json").write_text("{}", encoding="utf-8")
    print(json.dumps({"event": "result", "ok": True, "transferred_bytes": 1000, "source_host": "huggingface.co"}), flush=True)
    sys.exit(0)

print(json.dumps({"ok": True}))
`
	if err := os.WriteFile(filepath.Join(pkgDir, "__main__.py"), []byte(stubMain), 0o600); err != nil {
		t.Fatalf("write __main__.py: %v", err)
	}

	mgr, err := multimodal.NewManager(multimodal.ManagerConfig{
		StateDirectory:           stateDir,
		BaseDirectory:            baseDir,
		ToolsDirectory:           toolsDir,
		PythonPath:               py,
		ModuleDirectory:          modDir,
		AllowUnsupportedPlatform: true,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	onnxAdapter, err := multimodal.NewONNXAdapter(multimodal.ONNXConfig{
		StateDirectory:  stateDir,
		BaseDirectory:   baseDir,
		ToolsDirectory:  toolsDir,
		PythonPath:      py,
		ModuleDirectory: modDir,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}
	svc, err := NewLocalMediaService(LocalMediaOptions{
		StateDirectory: stateDir,
		BaseDirectory:  baseDir,
		ToolsDirectory: toolsDir,
		Manager:        mgr,
		ONNX:           onnxAdapter,
		ComputerID:     "comp-async-1",
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	if err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}

	descPath := filepath.Join(stateDir, "local-models", "omlx-runtime.json")
	keyPath := filepath.Join(stateDir, "local-models", "onnx-retrieval-api-key")

	// Before download completes, descriptor must not exist.
	if _, err := os.Stat(descPath); !os.IsNotExist(err) {
		t.Fatalf("expected no descriptor before install, err=%v", err)
	}

	// Kick off async download via Manage (returns immediately after first progress event).
	if _, err := svc.Manage(context.Background(), json.RawMessage(`{"target_type":"model","target_id":"qwen3-embedding-0.6b-onnx","action":"download"}`)); err != nil {
		t.Fatalf("Manage download: %v", err)
	}

	// Without any manual SyncONNXRetrievalFallback or daemon restart, descriptor must auto-appear once async download settles.
	deadline := time.Now().Add(5 * time.Second)
	var doc map[string]any
	for time.Now().Before(deadline) {
		raw, readErr := os.ReadFile(descPath)
		if readErr == nil && json.Unmarshal(raw, &doc) == nil && doc["provider"] == "onnx-runtime" {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if doc == nil || doc["provider"] != "onnx-runtime" || doc["embedding_model"] != multimodal.ONNXModelEmbeddingID {
		t.Fatalf("expected auto-published ONNX omlx-runtime.json after async download settled, got %+v", doc)
	}
	if _, err := os.Stat(keyPath); err != nil {
		t.Fatalf("expected onnx-retrieval-api-key present, err=%v", err)
	}

	// Verify live retrieval proxy URL from descriptor answers /health with Bearer token.
	baseURL, _ := doc["base_url"].(string)
	keyBytes, _ := os.ReadFile(keyPath)
	hReq, _ := http.NewRequest(http.MethodGet, baseURL+"/health", nil)
	hReq.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(keyBytes)))
	hResp, err := http.DefaultClient.Do(hReq)
	if err != nil {
		t.Fatalf("proxy health: %v", err)
	}
	_ = hResp.Body.Close()
	if hResp.StatusCode != http.StatusOK {
		t.Fatalf("proxy health status = %d, want 200", hResp.StatusCode)
	}

	// Close() MUST revoke this instance's ONNX descriptor and key file cleanly.
	if err := svc.Close(context.Background()); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if _, err := os.Stat(descPath); !os.IsNotExist(err) {
		t.Fatalf("expected ONNX omlx-runtime.json removed on Close, err=%v", err)
	}
	if _, err := os.Stat(keyPath); !os.IsNotExist(err) {
		t.Fatalf("expected onnx-retrieval-api-key removed on Close, err=%v", err)
	}

	// Negative case: if an oMLX-owned descriptor is present, Close() must NOT delete it.
	svc2, err := NewLocalMediaService(LocalMediaOptions{
		StateDirectory: stateDir,
		BaseDirectory:  baseDir,
		ToolsDirectory: toolsDir,
		ONNX:           onnxAdapter,
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService 2: %v", err)
	}
	omlxRaw := `{"version":1,"base_url":"http://127.0.0.1:8000","chat_model":"qwen3-8b"}`
	if err := os.MkdirAll(filepath.Dir(descPath), 0o700); err != nil {
		t.Fatalf("mkdir local-models: %v", err)
	}
	if err := os.WriteFile(descPath, []byte(omlxRaw), 0o600); err != nil {
		t.Fatalf("write omlx descriptor: %v", err)
	}
	_ = svc2.Close(context.Background())
	if _, err := os.Stat(descPath); err != nil {
		t.Fatalf("Close() must never delete oMLX-owned descriptor: %v", err)
	}
}

func TestLocalMediaOCRAirgapNotInstalledAndPayloadTooLargeCodes(t *testing.T) {
	stateDir, baseDir, toolsDir, modDir, py := setupDaemonONNXStub(t)
	// Remove OCR weights to test structured airgap vs missing-model error codes.
	if err := os.RemoveAll(filepath.Join(baseDir, "multimodal", multimodal.ONNXEngineID, "PP-OCRv6-medium-ONNX")); err != nil {
		t.Fatalf("remove ocr weights: %v", err)
	}

	onnxAdapter, err := multimodal.NewONNXAdapter(multimodal.ONNXConfig{
		StateDirectory:  stateDir,
		BaseDirectory:   baseDir,
		ToolsDirectory:  toolsDir,
		PythonPath:      py,
		ModuleDirectory: modDir,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}
	svc, err := NewLocalMediaService(LocalMediaOptions{
		StateDirectory: stateDir,
		BaseDirectory:  baseDir,
		ToolsDirectory: toolsDir,
		ONNX:           onnxAdapter,
		ComputerID:     "comp-err-codes",
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	if err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = svc.Close(context.Background()) }()

	pngBytes := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 'I', 'H', 'D', 'R'}
	reqBody, _ := json.Marshal(map[string]any{
		"image_base64": base64.StdEncoding.EncodeToString(pngBytes),
		"mime_type":    "image/png",
	})

	prevAirgap := airgap.Enabled()
	t.Cleanup(func() { _, _ = airgap.SetEnabled(prevAirgap, "local-ocr-err-restore", false) })

	// 1. Airgap ON + missing weights -> HTTP 409 / AIRGAP_BLOCKED on BOTH HTTP gateway and LocalAiController.
	if _, err := airgap.SetEnabled(true, "local-ocr-airgap-on", false); err != nil {
		t.Fatalf("airgap on: %v", err)
	}
	req, _ := http.NewRequest(http.MethodPost, svc.GatewayURL()+"/v1/local-media/ocr", bytes.NewReader(reqBody))
	req.Header.Set("Authorization", "Bearer "+svc.BearerToken())
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("http ocr airgap: %v", err)
	}
	var env struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&env)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusConflict || env.Error.Code != airgap.ErrorCodeBlocked {
		t.Fatalf("airgap HTTP ocr = (%d, %q), want (409, %q)", resp.StatusCode, env.Error.Code, airgap.ErrorCodeBlocked)
	}

	ctrl := NewLocalAiController("comp-err-codes")
	ctrl.SetLocalMedia(svc)
	_, ctrlErr := ctrl.Execute("local_ocr", reqBody)
	var actionErr *multimodal.ManagerActionError
	if !errors.As(ctrlErr, &actionErr) || actionErr.Code != airgap.ErrorCodeBlocked {
		t.Fatalf("airgap control local_ocr err = %v (code=%v), want %q", ctrlErr, actionErr, airgap.ErrorCodeBlocked)
	}

	// 2. Airgap OFF + missing weights -> HTTP 503 / LOCAL_MEDIA_NOT_INSTALLED.
	if _, err := airgap.SetEnabled(false, "local-ocr-airgap-off", false); err != nil {
		t.Fatalf("airgap off: %v", err)
	}
	req2, _ := http.NewRequest(http.MethodPost, svc.GatewayURL()+"/v1/local-media/ocr", bytes.NewReader(reqBody))
	req2.Header.Set("Authorization", "Bearer "+svc.BearerToken())
	req2.Header.Set("Content-Type", "application/json")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatalf("http ocr not installed: %v", err)
	}
	env.Error.Code = ""
	_ = json.NewDecoder(resp2.Body).Decode(&env)
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusServiceUnavailable || env.Error.Code != "LOCAL_MEDIA_NOT_INSTALLED" {
		t.Fatalf("missing weights HTTP ocr = (%d, %q), want (503, LOCAL_MEDIA_NOT_INSTALLED)", resp2.StatusCode, env.Error.Code)
	}

	// 3. Oversized raw image -> HTTP 413 / PAYLOAD_TOO_LARGE (never collapsed into 400).
	oversized := make([]byte, multimodal.MaxOCRImageBytes+1)
	copy(oversized, pngBytes)
	req3, _ := http.NewRequest(http.MethodPost, svc.GatewayURL()+"/v1/local-media/ocr", bytes.NewReader(oversized))
	req3.Header.Set("Authorization", "Bearer "+svc.BearerToken())
	req3.Header.Set("Content-Type", "image/png")
	resp3, err := http.DefaultClient.Do(req3)
	if err != nil {
		t.Fatalf("http ocr oversized: %v", err)
	}
	env.Error.Code = ""
	_ = json.NewDecoder(resp3.Body).Decode(&env)
	_ = resp3.Body.Close()
	if resp3.StatusCode != http.StatusRequestEntityTooLarge || env.Error.Code != "PAYLOAD_TOO_LARGE" {
		t.Fatalf("oversized HTTP ocr = (%d, %q), want (413, PAYLOAD_TOO_LARGE)", resp3.StatusCode, env.Error.Code)
	}

	// 4. Context deadline exceeded maps to 504 LOCAL_MEDIA_TIMEOUT.
	if status, code := classifyLocalMediaError(context.DeadlineExceeded); status != http.StatusGatewayTimeout || code != "LOCAL_MEDIA_TIMEOUT" {
		t.Fatalf("classifyLocalMediaError(DeadlineExceeded) = (%d, %q), want (504, LOCAL_MEDIA_TIMEOUT)", status, code)
	}
}
