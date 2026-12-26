package multimodal

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

func makeTestPNGBytes(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 32, 16))
	for y := 0; y < 16; y++ {
		for x := 0; x < 32; x++ {
			img.Set(x, y, color.RGBA{R: 255, G: 255, B: 255, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func setupStubONNXEnv(t *testing.T, withOCR, withEmb, withRerank bool) (stateDir, baseDir, toolsDir, modDir string) {
	t.Helper()
	root := t.TempDir()
	stateDir = filepath.Join(root, "state")
	baseDir = filepath.Join(root, "models")
	toolsDir = filepath.Join(root, "tools")
	modDir = filepath.Join(root, "mod")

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
OFFLINE_OK = os.environ.get("HF_HUB_OFFLINE") == "1" and os.environ.get("TRANSFORMERS_OFFLINE") == "1"
PROVIDER = "CoreMLExecutionProvider" if args.hardware_accel_mode == "gpu" else "CPUExecutionProvider"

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
            self._send(200, {"ok": True, "provider": PROVIDER, "offline_ok": OFFLINE_OK, "pid": os.getpid()})
            return
        self._send(404, {"error": {"code": "NOT_FOUND", "message": "not found"}})
    def do_POST(self):
        if not self._auth():
            return
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length)
        if self.path == "/v1/ocr":
            self._send(200, {
                "text": "LingerX OCR OK",
                "lines": [{"text": "LingerX OCR OK", "confidence": 0.99, "box": [[0,0],[32,0],[32,16],[0,16]]}],
                "latency_ms": 12,
                "provider": PROVIDER,
                "model": "pp-ocrv6-medium",
                "offline_ok": OFFLINE_OK,
            })
            return
        if self.path == "/v1/embeddings":
            doc = json.loads(raw.decode("utf-8"))
            inp = doc.get("input", [])
            if isinstance(inp, str):
                inp = [inp]
            vec = [1.0] + [0.0] * 1023
            self._send(200, {
                "object": "list",
                "model": "qwen3-embedding-0.6b-onnx",
                "provider": PROVIDER,
                "data": [{"object": "embedding", "index": i, "embedding": vec} for i in range(len(inp))],
            })
            return
        if self.path == "/v1/rerank":
            doc = json.loads(raw.decode("utf-8"))
            docs = doc.get("documents", [])
            self._send(200, {
                "model": "qwen3-reranker-0.6b-onnx",
                "provider": PROVIDER,
                "results": [{"index": i, "relevance_score": round(1.0 - i * 0.2, 4)} for i in range(len(docs))],
            })
            return
        self._send(404, {"error": {"code": "NOT_FOUND", "message": "not found"}})

srv = ThreadingHTTPServer((args.host, args.port), Handler)
srv.daemon_threads = True
def stop(*_a):
    threading.Thread(target=srv.shutdown, daemon=True).start()
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
sys.stdout.write(json.dumps({"event": "ready", "host": args.host, "port": srv.server_address[1], "provider": PROVIDER}) + "\n")
sys.stdout.flush()
try:
    srv.serve_forever(poll_interval=0.05)
finally:
    srv.server_close()
`
	if err := os.WriteFile(filepath.Join(pkgDir, "onnx_server.py"), []byte(stubServer), 0o600); err != nil {
		t.Fatalf("write stub onnx_server.py: %v", err)
	}

	onnxRoot := filepath.Join(baseDir, "multimodal", ONNXEngineID)
	if withOCR {
		detDir := filepath.Join(onnxRoot, onnxModelOCRDirName, "det")
		recDir := filepath.Join(onnxRoot, onnxModelOCRDirName, "rec")
		if err := os.MkdirAll(detDir, 0o700); err != nil {
			t.Fatalf("mkdir det: %v", err)
		}
		if err := os.MkdirAll(recDir, 0o700); err != nil {
			t.Fatalf("mkdir rec: %v", err)
		}
		if err := os.WriteFile(filepath.Join(detDir, "inference.onnx"), []byte("det-weights"), 0o600); err != nil {
			t.Fatalf("write det: %v", err)
		}
		if err := os.WriteFile(filepath.Join(detDir, "inference.yml"), []byte("Global:\n  model_name: PP-OCRv6_medium_det\n"), 0o600); err != nil {
			t.Fatalf("write det yml: %v", err)
		}
		if err := os.WriteFile(filepath.Join(recDir, "inference.onnx"), []byte("rec-weights"), 0o600); err != nil {
			t.Fatalf("write rec: %v", err)
		}
		if err := os.WriteFile(filepath.Join(recDir, "inference.yml"), []byte("PostProcess:\n  character_dict:\n  - A\n"), 0o600); err != nil {
			t.Fatalf("write rec yml: %v", err)
		}
		writeValidPPOCRv6Manifest(t, filepath.Join(onnxRoot, onnxModelOCRDirName))
	}
	if withEmb {
		embDir := filepath.Join(onnxRoot, onnxModelEmbeddingDirName, "onnx")
		if err := os.MkdirAll(embDir, 0o700); err != nil {
			t.Fatalf("mkdir emb: %v", err)
		}
		if err := os.WriteFile(filepath.Join(embDir, "model_int8.onnx"), []byte("emb-weights"), 0o600); err != nil {
			t.Fatalf("write emb: %v", err)
		}
	}
	if withRerank {
		rerankDir := filepath.Join(onnxRoot, onnxModelRerankerDirName, "onnx")
		if err := os.MkdirAll(rerankDir, 0o700); err != nil {
			t.Fatalf("mkdir rerank: %v", err)
		}
		if err := os.WriteFile(filepath.Join(rerankDir, "model_q4.onnx"), []byte("rerank-weights"), 0o600); err != nil {
			t.Fatalf("write rerank: %v", err)
		}
	}

	return stateDir, baseDir, toolsDir, modDir
}

func TestONNXAdapterOCRLazyStartReloadAndIdleReclaim(t *testing.T) {
	t.Parallel()
	stateDir, baseDir, toolsDir, modDir := setupStubONNXEnv(t, true, true, true)
	adapter, err := NewONNXAdapter(ONNXConfig{
		StateDirectory:  stateDir,
		BaseDirectory:   baseDir,
		ToolsDirectory:  toolsDir,
		PythonPath:      "python3",
		ModuleDirectory: modDir,
		IdleTTL:         250 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	if !adapter.Installed() {
		t.Fatal("expected adapter Installed()=true with python3 override")
	}
	if adapter.Running() {
		t.Fatal("expected lazy start (Running()=false before first request)")
	}

	// Default hardware accel is enabled -> gpu provider.
	pngBytes := makeTestPNGBytes(t)
	res, err := adapter.OCR(context.Background(), OCRRequest{ImageBytes: pngBytes})
	if err != nil {
		t.Fatalf("OCR (accel on): %v", err)
	}
	if res.Text != "LingerX OCR OK" || res.Provider != "CoreMLExecutionProvider" {
		t.Fatalf("unexpected OCR result: %+v", res)
	}
	if !adapter.Running() {
		t.Fatal("expected onnx_server running right after OCR")
	}

	// Toggle hardware accel OFF -> ReloadHardwareAccel stops server, next OCR launches CPU EP.
	if _, err := SetHardwareAccel(stateDir, false); err != nil {
		t.Fatalf("SetHardwareAccel(false): %v", err)
	}
	adapter.ReloadHardwareAccel(false)
	if adapter.Running() {
		t.Fatal("expected server stopped after ReloadHardwareAccel(false)")
	}
	resCPU, err := adapter.OCR(context.Background(), OCRRequest{ImageBytes: pngBytes})
	if err != nil {
		t.Fatalf("OCR (accel off): %v", err)
	}
	if resCPU.Provider != "CPUExecutionProvider" {
		t.Fatalf("expected CPUExecutionProvider after toggle off, got %q", resCPU.Provider)
	}

	// Wait for idle reclamation to stop the child cleanly.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if !adapter.Running() {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if adapter.Running() {
		t.Fatal("expected idle reclamation to stop onnx_server after IdleTTL")
	}
}

func TestONNXAdapterAirgapAndMissingWeightsRefusal(t *testing.T) {
	stateDir, baseDir, toolsDir, modDir := setupStubONNXEnv(t, false, false, false)
	adapter, err := NewONNXAdapter(ONNXConfig{
		StateDirectory:  stateDir,
		BaseDirectory:   baseDir,
		ToolsDirectory:  toolsDir,
		PythonPath:      "python3",
		ModuleDirectory: modDir,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	prevAirgap := airgap.Enabled()
	if _, err := airgap.SetEnabled(true, "onnx-test", false); err != nil {
		t.Fatalf("airgap.SetEnabled(true): %v", err)
	}
	t.Cleanup(func() { _, _ = airgap.SetEnabled(prevAirgap, "onnx-test-restore", false) })

	_, ocrErr := adapter.OCR(context.Background(), OCRRequest{ImageBytes: makeTestPNGBytes(t)})
	if !errors.Is(ocrErr, ErrONNXAirgapBlocked) {
		t.Fatalf("expected ErrONNXAirgapBlocked under airgap mode, got %v", ocrErr)
	}
	if errors.Is(ocrErr, ErrONNXModelNotInstalled) {
		t.Fatalf("airgap refusal must not collapse into ErrONNXModelNotInstalled: %v", ocrErr)
	}
	if adapter.Running() {
		t.Fatal("refused OCR must never spawn onnx_server")
	}

	// Retrieval proxy must also return HTTP 409 AIRGAP_BLOCKED when airgap is enabled and weights are missing.
	proxyURL, token, err := adapter.StartRetrievalProxy()
	if err != nil {
		t.Fatalf("StartRetrievalProxy: %v", err)
	}
	req, _ := http.NewRequest(http.MethodPost, proxyURL+"/v1/embeddings", strings.NewReader(`{"input":["hello"]}`))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("post embeddings under airgap: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("airgap missing embedding status = %d, want 409", resp.StatusCode)
	}
	var errEnv struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&errEnv)
	if errEnv.Error.Code != airgap.ErrorCodeBlocked {
		t.Fatalf("airgap missing embedding code = %q, want %q", errEnv.Error.Code, airgap.ErrorCodeBlocked)
	}

	// With airgap OFF, missing OCR weights returns ordinary ErrONNXModelNotInstalled.
	if _, err := airgap.SetEnabled(false, "onnx-test-off", false); err != nil {
		t.Fatalf("airgap.SetEnabled(false): %v", err)
	}
	_, notInstalledErr := adapter.OCR(context.Background(), OCRRequest{ImageBytes: makeTestPNGBytes(t)})
	if !errors.Is(notInstalledErr, ErrONNXModelNotInstalled) || errors.Is(notInstalledErr, ErrONNXAirgapBlocked) {
		t.Fatalf("expected ErrONNXModelNotInstalled when airgap off, got %v", notInstalledErr)
	}

	// Oversized image payload maps strictly to ErrOCRPayloadTooLarge (413), not ErrInvalidOCRRequest (400).
	oversized := make([]byte, MaxOCRImageBytes+1)
	copy(oversized, makeTestPNGBytes(t))
	_, tooLargeErr := adapter.OCR(context.Background(), OCRRequest{ImageBytes: oversized})
	if !errors.Is(tooLargeErr, ErrOCRPayloadTooLarge) || errors.Is(tooLargeErr, ErrInvalidOCRRequest) {
		t.Fatalf("expected ErrOCRPayloadTooLarge for oversized payload, got %v", tooLargeErr)
	}
}

func sha256AndSize(t *testing.T, path string) (string, int64) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), int64(len(raw))
}

func buildValidPPOCRv6ManifestDoc(t *testing.T, ocrDir string) map[string]any {
	t.Helper()
	detOnnxSHA, detOnnxSize := sha256AndSize(t, filepath.Join(ocrDir, "det", "inference.onnx"))
	detYmlSHA, detYmlSize := sha256AndSize(t, filepath.Join(ocrDir, "det", "inference.yml"))
	recOnnxSHA, recOnnxSize := sha256AndSize(t, filepath.Join(ocrDir, "rec", "inference.onnx"))
	recYmlSHA, recYmlSize := sha256AndSize(t, filepath.Join(ocrDir, "rec", "inference.yml"))
	detBytes := detOnnxSize + detYmlSize
	recBytes := recOnnxSize + recYmlSize
	return map[string]any{
		"schema_version": 2,
		"file_count":     4,
		"bytes_total":    detBytes + recBytes,
		"artifacts": []map[string]any{
			{
				"repo_id":     "PaddlePaddle/PP-OCRv6_medium_det_onnx",
				"subdir":      "det",
				"revision":    "main",
				"file_count":  2,
				"bytes_total": detBytes,
				"files": []map[string]any{
					{"path": "inference.onnx", "size": detOnnxSize, "sha256": detOnnxSHA},
					{"path": "inference.yml", "size": detYmlSize, "sha256": detYmlSHA},
				},
			},
			{
				"repo_id":     "PaddlePaddle/PP-OCRv6_medium_rec_onnx",
				"subdir":      "rec",
				"revision":    "main",
				"file_count":  2,
				"bytes_total": recBytes,
				"files": []map[string]any{
					{"path": "inference.onnx", "size": recOnnxSize, "sha256": recOnnxSHA},
					{"path": "inference.yml", "size": recYmlSize, "sha256": recYmlSHA},
				},
			},
		},
	}
}

func writeValidPPOCRv6Manifest(t *testing.T, ocrDir string) {
	t.Helper()
	raw, err := json.Marshal(buildValidPPOCRv6ManifestDoc(t, ocrDir))
	if err != nil {
		t.Fatalf("marshal pp-ocrv6 manifest: %v", err)
	}
	if err := os.WriteFile(filepath.Join(ocrDir, ".complete.json"), raw, 0o600); err != nil {
		t.Fatalf("write pp-ocrv6 manifest: %v", err)
	}
}

func TestONNXAdapterCompositeManifestParityForPPOCRv6(t *testing.T) {
	t.Parallel()
	stateDir, baseDir, toolsDir, modDir := setupStubONNXEnv(t, true, false, false)
	adapter, err := NewONNXAdapter(ONNXConfig{
		StateDirectory:  stateDir,
		BaseDirectory:   baseDir,
		ToolsDirectory:  toolsDir,
		PythonPath:      "python3",
		ModuleDirectory: modDir,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	ocrDir := filepath.Join(baseDir, "multimodal", ONNXEngineID, onnxModelOCRDirName)
	detOnnxSHA, detOnnxSize := sha256AndSize(t, filepath.Join(ocrDir, "det", "inference.onnx"))
	detYmlSHA, detYmlSize := sha256AndSize(t, filepath.Join(ocrDir, "det", "inference.yml"))
	recOnnxSHA, recOnnxSize := sha256AndSize(t, filepath.Join(ocrDir, "rec", "inference.onnx"))
	recYmlSHA, recYmlSize := sha256AndSize(t, filepath.Join(ocrDir, "rec", "inference.yml"))
	pngBytes := makeTestPNGBytes(t)

	writeManifest := func(doc map[string]any) {
		t.Helper()
		raw, _ := json.Marshal(doc)
		if err := os.WriteFile(filepath.Join(ocrDir, ".complete.json"), raw, 0o600); err != nil {
			t.Fatalf("write manifest: %v", err)
		}
	}
	assertRejectedNoSpawn := func(label string) {
		t.Helper()
		if adapter.ModelInstalled(ONNXModelOCRID) {
			t.Fatalf("%s: ModelInstalled MUST return false", label)
		}
		_, ocrErr := adapter.OCR(context.Background(), OCRRequest{ImageBytes: pngBytes})
		if !errors.Is(ocrErr, ErrONNXModelNotInstalled) {
			t.Fatalf("%s: OCR err = %v, want ErrONNXModelNotInstalled", label, ocrErr)
		}
		if adapter.Running() {
			t.Fatalf("%s: worker must NOT be spawned when manifest verification fails", label)
		}
	}

	// 1. A single-repo partial v2 manifest covering only det MUST be rejected.
	writeManifest(map[string]any{
		"schema_version": 2,
		"artifacts": []map[string]any{
			{
				"repo_id":  "PaddlePaddle/PP-OCRv6_medium_det_onnx",
				"subdir":   "det",
				"revision": "main",
				"files": []map[string]any{
					{"path": "inference.onnx", "size": detOnnxSize, "sha256": detOnnxSHA},
					{"path": "inference.yml", "size": detYmlSize, "sha256": detYmlSHA},
				},
			},
		},
	})
	assertRejectedNoSpawn("partial single-repo manifest")

	// 2. Missing required det/inference.yml in manifest MUST be rejected.
	writeManifest(map[string]any{
		"schema_version": 2,
		"artifacts": []map[string]any{
			{
				"repo_id":  "PaddlePaddle/PP-OCRv6_medium_det_onnx",
				"subdir":   "det",
				"revision": "main",
				"files": []map[string]any{
					{"path": "inference.onnx", "size": detOnnxSize, "sha256": detOnnxSHA},
				},
			},
			{
				"repo_id":  "PaddlePaddle/PP-OCRv6_medium_rec_onnx",
				"subdir":   "rec",
				"revision": "main",
				"files": []map[string]any{
					{"path": "inference.onnx", "size": recOnnxSize, "sha256": recOnnxSHA},
					{"path": "inference.yml", "size": recYmlSize, "sha256": recYmlSHA},
				},
			},
		},
	})
	assertRejectedNoSpawn("missing det/inference.yml")

	// 3. Wrong artifact revision (not matching expected "main") MUST be rejected.
	writeManifest(map[string]any{
		"schema_version": 2,
		"artifacts": []map[string]any{
			{
				"repo_id":  "PaddlePaddle/PP-OCRv6_medium_det_onnx",
				"subdir":   "det",
				"revision": "legacy-v0",
				"files": []map[string]any{
					{"path": "inference.onnx", "size": detOnnxSize, "sha256": detOnnxSHA},
					{"path": "inference.yml", "size": detYmlSize, "sha256": detYmlSHA},
				},
			},
			{
				"repo_id":  "PaddlePaddle/PP-OCRv6_medium_rec_onnx",
				"subdir":   "rec",
				"revision": "main",
				"files": []map[string]any{
					{"path": "inference.onnx", "size": recOnnxSize, "sha256": recOnnxSHA},
					{"path": "inference.yml", "size": recYmlSize, "sha256": recYmlSHA},
				},
			},
		},
	})
	assertRejectedNoSpawn("mismatched revision")

	// 4. Omitted size on a listed file MUST be rejected.
	writeManifest(map[string]any{
		"schema_version": 2,
		"artifacts": []map[string]any{
			{
				"repo_id":  "PaddlePaddle/PP-OCRv6_medium_det_onnx",
				"subdir":   "det",
				"revision": "main",
				"files": []map[string]any{
					{"path": "inference.onnx", "sha256": detOnnxSHA},
					{"path": "inference.yml", "size": detYmlSize, "sha256": detYmlSHA},
				},
			},
			{
				"repo_id":  "PaddlePaddle/PP-OCRv6_medium_rec_onnx",
				"subdir":   "rec",
				"revision": "main",
				"files": []map[string]any{
					{"path": "inference.onnx", "size": recOnnxSize, "sha256": recOnnxSHA},
					{"path": "inference.yml", "size": recYmlSize, "sha256": recYmlSHA},
				},
			},
		},
	})
	assertRejectedNoSpawn("omitted file size")

	// 5. Explicit size=0 on a listed file MUST be rejected.
	writeManifest(map[string]any{
		"schema_version": 2,
		"artifacts": []map[string]any{
			{
				"repo_id":  "PaddlePaddle/PP-OCRv6_medium_det_onnx",
				"subdir":   "det",
				"revision": "main",
				"files": []map[string]any{
					{"path": "inference.onnx", "size": 0, "sha256": detOnnxSHA},
					{"path": "inference.yml", "size": detYmlSize, "sha256": detYmlSHA},
				},
			},
			{
				"repo_id":  "PaddlePaddle/PP-OCRv6_medium_rec_onnx",
				"subdir":   "rec",
				"revision": "main",
				"files": []map[string]any{
					{"path": "inference.onnx", "size": recOnnxSize, "sha256": recOnnxSHA},
					{"path": "inference.yml", "size": recYmlSize, "sha256": recYmlSHA},
				},
			},
		},
	})
	assertRejectedNoSpawn("zero file size")

	// 6. Mismatched summary file_count=40 MUST be rejected.
	badCountDoc := buildValidPPOCRv6ManifestDoc(t, ocrDir)
	badCountDoc["file_count"] = 40
	writeManifest(badCountDoc)
	assertRejectedNoSpawn("mismatched file_count=40")

	// 7. Wrong 64-hex sha256 (64x 'a') MUST be rejected by real file hash check.
	wrongSHA := strings.Repeat("a", 64)
	writeManifest(map[string]any{
		"schema_version": 2,
		"artifacts": []map[string]any{
			{
				"repo_id":  "PaddlePaddle/PP-OCRv6_medium_det_onnx",
				"subdir":   "det",
				"revision": "main",
				"files": []map[string]any{
					{"path": "inference.onnx", "size": detOnnxSize, "sha256": wrongSHA},
					{"path": "inference.yml", "size": detYmlSize, "sha256": detYmlSHA},
				},
			},
			{
				"repo_id":  "PaddlePaddle/PP-OCRv6_medium_rec_onnx",
				"subdir":   "rec",
				"revision": "main",
				"files": []map[string]any{
					{"path": "inference.onnx", "size": recOnnxSize, "sha256": recOnnxSHA},
					{"path": "inference.yml", "size": recYmlSize, "sha256": recYmlSHA},
				},
			},
		},
	})
	assertRejectedNoSpawn("wrong 64-hex sha256")

	// 8. Missing .complete.json (manifestless composite directory) MUST be rejected.
	if err := os.Remove(filepath.Join(ocrDir, ".complete.json")); err != nil {
		t.Fatalf("remove .complete.json: %v", err)
	}
	assertRejectedNoSpawn("missing .complete.json")

	// 9. Valid v2 composite manifest with real SHA-256 digests passes, then same-length
	//    tampering of det/inference.yml on disk MUST immediately fail verification.
	writeValidPPOCRv6Manifest(t, ocrDir)
	if !adapter.ModelInstalled(ONNXModelOCRID) {
		t.Fatal("complete v2 det+rec manifest with genuine sha256 digests must be recognized as installed")
	}
	detYmlPath := filepath.Join(ocrDir, "det", "inference.yml")
	origDetYml, err := os.ReadFile(detYmlPath)
	if err != nil {
		t.Fatalf("read det/inference.yml: %v", err)
	}
	tampered := bytes.Repeat([]byte("X"), len(origDetYml))
	if bytes.Equal(tampered, origDetYml) {
		tampered[0] = 'Y'
	}
	if err := os.WriteFile(detYmlPath, tampered, 0o600); err != nil {
		t.Fatalf("tamper det/inference.yml: %v", err)
	}
	assertRejectedNoSpawn("same-length tampered det/inference.yml")

	// Restore det/inference.yml and confirm positive verification again.
	if err := os.WriteFile(detYmlPath, origDetYml, 0o600); err != nil {
		t.Fatalf("restore det/inference.yml: %v", err)
	}
	if !adapter.ModelInstalled(ONNXModelOCRID) {
		t.Fatal("restored valid det+rec files must pass manifest verification")
	}
}

func TestONNXAdapterRetrievalProxyAuthAndInference(t *testing.T) {
	t.Parallel()
	stateDir, baseDir, toolsDir, modDir := setupStubONNXEnv(t, false, true, true)
	adapter, err := NewONNXAdapter(ONNXConfig{
		StateDirectory:  stateDir,
		BaseDirectory:   baseDir,
		ToolsDirectory:  toolsDir,
		PythonPath:      "python3",
		ModuleDirectory: modDir,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	proxyURL, token, err := adapter.StartRetrievalProxy()
	if err != nil {
		t.Fatalf("StartRetrievalProxy: %v", err)
	}

	// Unauthenticated request rejected with 401.
	respUnauth, err := http.Post(proxyURL+"/v1/embeddings", "application/json", strings.NewReader(`{"input":["hello"]}`))
	if err != nil {
		t.Fatalf("post unauth: %v", err)
	}
	_ = respUnauth.Body.Close()
	if respUnauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without bearer token, got %d", respUnauth.StatusCode)
	}

	// Cross-origin request rejected with 403.
	originReq, _ := http.NewRequest(http.MethodPost, proxyURL+"/v1/embeddings", strings.NewReader(`{"input":["hello"]}`))
	originReq.Header.Set("Authorization", "Bearer "+token)
	originReq.Header.Set("Origin", "https://evil.example")
	respOrigin, err := http.DefaultClient.Do(originReq)
	if err != nil {
		t.Fatalf("post origin: %v", err)
	}
	_ = respOrigin.Body.Close()
	if respOrigin.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 with Origin header, got %d", respOrigin.StatusCode)
	}

	// Authenticated embeddings request returns 1024-dim vector.
	embReq, _ := http.NewRequest(http.MethodPost, proxyURL+"/v1/embeddings", strings.NewReader(`{"input":["hello","world"]}`))
	embReq.Header.Set("Content-Type", "application/json")
	embReq.Header.Set("Authorization", "Bearer "+token)
	embResp, err := http.DefaultClient.Do(embReq)
	if err != nil {
		t.Fatalf("post embeddings: %v", err)
	}
	defer func() { _ = embResp.Body.Close() }()
	if embResp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(embResp.Body)
		t.Fatalf("expected 200 embeddings, got %d: %s", embResp.StatusCode, body)
	}
	var embDoc struct {
		Data []struct {
			Embedding []float64 `json:"embedding"`
		} `json:"data"`
	}
	if err := json.NewDecoder(embResp.Body).Decode(&embDoc); err != nil {
		t.Fatalf("decode embeddings: %v", err)
	}
	if len(embDoc.Data) != 2 || len(embDoc.Data[0].Embedding) != 1024 {
		t.Fatalf("unexpected embedding shape: len=%d dim=%d", len(embDoc.Data), len(embDoc.Data[0].Embedding))
	}

	// Authenticated rerank request returns ranked scores.
	rrReq, _ := http.NewRequest(http.MethodPost, proxyURL+"/v1/rerank", strings.NewReader(`{"query":"q","documents":["a","b"]}`))
	rrReq.Header.Set("Content-Type", "application/json")
	rrReq.Header.Set("Authorization", "Bearer "+token)
	rrResp, err := http.DefaultClient.Do(rrReq)
	if err != nil {
		t.Fatalf("post rerank: %v", err)
	}
	defer func() { _ = rrResp.Body.Close() }()
	if rrResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 rerank, got %d", rrResp.StatusCode)
	}
}
