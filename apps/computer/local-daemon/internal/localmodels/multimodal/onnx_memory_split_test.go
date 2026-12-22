package multimodal

import (
	"os/exec"
	"sync"
	"testing"
)

func TestONNXAdapterResidentMemoryBreakdownAtomicUnderConcurrentShutdown(t *testing.T) {
	t.Parallel()

	adapter, err := NewONNXAdapter(ONNXConfig{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}

	fakeCmd := &exec.Cmd{}
	const iterations = 400
	var wg sync.WaitGroup
	wg.Add(2)

	// Writer toggles between loaded embedding+OCR and worker shutdown.
	go func() {
		defer wg.Done()
		for i := range iterations {
			adapter.mu.Lock()
			if i%2 == 0 {
				adapter.cmd = fakeCmd
				adapter.serverURL = "http://127.0.0.1:18080"
				adapter.loadedModels = map[string]bool{
					ONNXModelEmbeddingID: true,
					ONNXModelOCRID:       true,
				}
			} else {
				adapter.cmd = nil
				adapter.serverURL = ""
				adapter.loadedModels = nil
			}
			adapter.mu.Unlock()
		}
	}()

	// Reader verifies retrieval + non-retrieval always equals total atomically.
	go func() {
		defer wg.Done()
		expectedEmb := uint64(750_000_000)
		expectedOCR := uint64(512 << 20)
		for range iterations * 2 {
			b := adapter.ResidentMemoryBreakdown()
			if b.RetrievalBytes+b.NonRetrievalBytes != b.TotalBytes {
				t.Errorf("non-atomic ONNX split: retrieval=%d nonRetrieval=%d total=%d",
					b.RetrievalBytes, b.NonRetrievalBytes, b.TotalBytes)
				return
			}
			if len(b.RetrievalModels)+len(b.NonRetrievalModels) != len(b.ActiveModels) {
				t.Errorf("non-atomic ONNX model split: %+v", b)
				return
			}
			if b.TotalBytes != 0 && b.TotalBytes != expectedEmb+expectedOCR {
				t.Errorf("unexpected total ONNX bytes=%d", b.TotalBytes)
				return
			}
		}
	}()

	wg.Wait()
}
