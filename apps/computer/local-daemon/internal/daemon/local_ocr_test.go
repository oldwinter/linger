package daemon

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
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
	for _, f := range []string{
		filepath.Join(detDir, "inference.onnx"),
		filepath.Join(recDir, "inference.onnx"),
		filepath.Join(recDir, "inference.yml"),
	} {
		if err := os.WriteFile(f, []byte("stub"), 0o600); err != nil {
			t.Fatalf("write %s: %v", f, err)
		}
	}
	return stateDir, baseDir, toolsDir, modDir, py
}

func TestLocalMediaGatewayAndControlLocalOCR(t *testing.T) {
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
}
