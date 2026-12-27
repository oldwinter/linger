package multimodal

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestONNXForwardedSetting(t *testing.T) {
	env := []string{
		"HOME=/tmp/home",
		"LINGER_ONNX_EMBED_MICRO_BATCH_SIZE= 8 ",
		"AWS_SECRET_ACCESS_KEY=super-secret",
	}
	if got := onnxForwardedSetting(env, onnxEmbedMicroBatchSizeEnvKey); got != "8" {
		t.Fatalf("onnxForwardedSetting = %q, want %q", got, "8")
	}
	if got := onnxForwardedSetting([]string{"LINGER_ONNX_EMBED_MICRO_BATCH_SIZE=8\nEVIL=1"}, onnxEmbedMicroBatchSizeEnvKey); got != "" {
		t.Fatalf("expected control characters to be rejected, got %q", got)
	}
	if got := onnxForwardedSetting([]string{"HOME=/tmp/home"}, onnxEmbedMicroBatchSizeEnvKey); got != "" {
		t.Fatalf("expected empty string when unset, got %q", got)
	}
}

func TestONNXAdapterForwardsEmbedMicroBatchEnvAndStripsSecrets(t *testing.T) {
	pyBin, err := exec.LookPath("python3")
	if err != nil {
		pyBin, err = exec.LookPath("python")
		if err != nil {
			t.Skip("python interpreter not available on PATH")
		}
	}

	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	baseDir := filepath.Join(root, "models")
	toolsDir := filepath.Join(root, "tools")
	modDir := filepath.Join(root, "mod")

	pkgDir := filepath.Join(modDir, "localmodels_multimodal", "workers")
	if err := os.MkdirAll(pkgDir, 0o700); err != nil {
		t.Fatalf("mkdir workers: %v", err)
	}
	if err := os.WriteFile(filepath.Join(modDir, "localmodels_multimodal", "__init__.py"), []byte(""), 0o600); err != nil {
		t.Fatalf("write init: %v", err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "__init__.py"), []byte(""), 0o600); err != nil {
		t.Fatalf("write workers init: %v", err)
	}

	envCapturePath := filepath.Join(root, "captured_env.json")
	encodedCapturePath, err := json.Marshal(envCapturePath)
	if err != nil {
		t.Fatalf("marshal capture path: %v", err)
	}
	stubServer := `
import argparse, hmac, json, os, signal, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

parser = argparse.ArgumentParser()
parser.add_argument("--host", default="127.0.0.1")
parser.add_argument("--port", type=int, default=0)
parser.add_argument("--models-root", required=True)
parser.add_argument("--state-dir", default="")
parser.add_argument("--hardware-accel-mode", default="auto")
args = parser.parse_args()

TOKEN = os.environ.get("LINGER_ONNX_AUTH_TOKEN", "")
with open(` + string(encodedCapturePath) + `, "w", encoding="utf-8") as fh:
    json.dump({
        "micro_batch": os.environ.get("LINGER_ONNX_EMBED_MICRO_BATCH_SIZE", ""),
        "secret_present": "AWS_SECRET_ACCESS_KEY" in os.environ,
    }, fh)

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        return
    def _send(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def _auth(self):
        got = self.headers.get("Authorization", "")
        if not got.startswith("Bearer ") or not hmac.compare_digest(got[7:], TOKEN):
            self._send(401, {"error": {"code": "UNAUTHENTICATED", "message": "bad token"}})
            return False
        return True
    def do_GET(self):
        if not self._auth():
            return
        if self.path == "/health":
            self._send(200, {"ok": True, "provider": "CPUExecutionProvider"})
            return
        self._send(404, {"error": {"code": "NOT_FOUND", "message": "not found"}})
    def do_POST(self):
        if not self._auth():
            return
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length)
        if self.path == "/v1/embeddings":
            doc = json.loads(raw.decode("utf-8"))
            inp = doc.get("input", [])
            if isinstance(inp, str):
                inp = [inp]
            self._send(200, {
                "object": "list",
                "model": "qwen3-embedding-0.6b-onnx",
                "provider": "CPUExecutionProvider",
                "data": [{"object": "embedding", "index": i, "embedding": [1.0, 0.0]} for i in range(len(inp))],
            })
            return
        self._send(404, {"error": {"code": "NOT_FOUND", "message": "not found"}})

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

	embDir := filepath.Join(baseDir, "multimodal", ONNXEngineID, onnxModelEmbeddingDirName, "onnx")
	if err := os.MkdirAll(embDir, 0o700); err != nil {
		t.Fatalf("mkdir emb: %v", err)
	}
	if err := os.WriteFile(filepath.Join(embDir, "model_int8.onnx"), []byte("emb-weights"), 0o600); err != nil {
		t.Fatalf("write emb: %v", err)
	}

	t.Setenv("LINGER_ONNX_EMBED_MICRO_BATCH_SIZE", "8")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "must-be-stripped")

	adapter, err := NewONNXAdapter(ONNXConfig{
		StateDirectory:  stateDir,
		BaseDirectory:   baseDir,
		ToolsDirectory:  toolsDir,
		PythonPath:      pyBin,
		ModuleDirectory: modDir,
		IdleTTL:         5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	_, _, _, release, err := adapter.acquireServer(context.Background())
	if err != nil {
		t.Fatalf("acquireServer: %v", err)
	}
	release()

	raw, err := os.ReadFile(envCapturePath)
	if err != nil {
		t.Fatalf("read captured env: %v", err)
	}
	var captured struct {
		MicroBatch    string `json:"micro_batch"`
		SecretPresent bool   `json:"secret_present"`
	}
	if err := json.Unmarshal(raw, &captured); err != nil {
		t.Fatalf("unmarshal captured env: %v", err)
	}
	if captured.MicroBatch != "8" {
		t.Fatalf("worker LINGER_ONNX_EMBED_MICRO_BATCH_SIZE = %q, want %q", captured.MicroBatch, "8")
	}
	if captured.SecretPresent {
		t.Fatalf("worker must not inherit unallowlisted host secrets")
	}
}
