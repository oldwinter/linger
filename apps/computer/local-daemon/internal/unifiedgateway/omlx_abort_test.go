package unifiedgateway

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

func TestArmOMLXStreamAbortFiresOnCancelAndSkipsOnNormalFinish(t *testing.T) {
	var abortHits atomic.Int32
	abortCh := make(chan string, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/requests/") && strings.HasSuffix(r.URL.Path, "/abort") {
			abortHits.Add(1)
			abortCh <- r.RequestURI
			w.WriteHeader(http.StatusOK)
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	model := ModelInfo{
		ID:          "qwen35",
		ServedModel: "mlx-community/Qwen3.5-9B",
		Engine:      localmodels.EngineOMLX,
		BaseURL:     srv.URL + "/v1",
		APIKey:      "gw-omlx-key",
	}
	resp := &http.Response{Header: http.Header{}}
	resp.Header.Set(localmodels.OMLXRequestIDHeader, "chatcmpl-gw-99")

	// 1. Normal completion disarms before cancelUpstream -> 0 abort calls.
	normalCtx, cancelNormal := context.WithCancel(context.Background())
	stopNormal := armOMLXStreamAbort(normalCtx, srv.Client(), model, resp)
	stopNormal()
	cancelNormal()
	time.Sleep(20 * time.Millisecond)
	if abortHits.Load() != 0 {
		t.Fatalf("normal completion must not abort, got %d hits", abortHits.Load())
	}

	// 2. Mid-stream cancellation fires single-request abort immediately.
	streamCtx, cancelStream := context.WithCancel(context.Background())
	stopStream := armOMLXStreamAbort(streamCtx, srv.Client(), model, resp)
	defer stopStream()
	cancelStream()

	select {
	case uri := <-abortCh:
		want := "/admin/api/models/mlx-community%2FQwen3.5-9B/requests/chatcmpl-gw-99/abort"
		if uri != want {
			t.Fatalf("abort URI = %q, want %q", uri, want)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for oMLX stream abort")
	}

	// 3. Non-oMLX engine does not fire abort.
	nonOMLX := model
	nonOMLX.Engine = "llama.cpp"
	otherCtx, cancelOther := context.WithCancel(context.Background())
	stopOther := armOMLXStreamAbort(otherCtx, srv.Client(), nonOMLX, resp)
	defer stopOther()
	cancelOther()
	time.Sleep(20 * time.Millisecond)
	if abortHits.Load() != 1 {
		t.Fatalf("non-oMLX cancellation must not abort, got %d total hits", abortHits.Load())
	}
}
