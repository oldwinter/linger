package agentpackage

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync/atomic"
	"testing"
	"time"
)

func TestBatchModelExactDiscoveryAndNoFallback(t *testing.T) {
	t.Parallel()
	var posts atomic.Int32
	var removed atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			if removed.Load() {
				_, _ = fmt.Fprint(w, `{"data":[{"id":"other"}]}`)
				return
			}
			_, _ = fmt.Fprint(w, `{"data":[{"id":"auto"},{"id":"default"},{"id":"other"},{"id":"a--b"},{"id":"embedding-x"}]}`)
		case "/v1/chat/completions":
			var wire map[string]any
			if err := json.NewDecoder(r.Body).Decode(&wire); err != nil {
				t.Error(err)
			}
			if wire["model"] != "a--b" || wire["tools"] != nil || wire["stream"] != false || len(wire) != 5 || r.Header.Get(PreviewCacheStoreHeader) != "off" {
				t.Error("unexpected model or permissions")
			}
			switch posts.Add(1) {
			case 2:
				http.Error(w, "rejected", http.StatusBadRequest)
				return
			case 3:
				http.Error(w, "timeout", http.StatusGatewayTimeout)
				return
			case 4:
				_, _ = fmt.Fprint(w, `{"choices":[{"message":{"content":"untrusted","tool_calls":[{}]}}]}`)
				return
			}
			_, _ = fmt.Fprint(w, `{"choices":[{"message":{"content":"ok"}}]}`)
		default:
			t.Errorf("unexpected path %q", r.URL.Path)
		}
	}))
	defer server.Close()
	c, err := NewLoopbackCompleterWithOptions(LoopbackCompleterOptions{Endpoint: server.URL, Timeout: time.Second, EnvLookup: func(string) string { return "" }})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if !slices.Equal(c.BatchModels(ctx), []string{"other", "a--b"}) {
		t.Fatal("unexpected choices")
	}
	for _, id := range []string{"", "auto", "default", "missing", "a/b"} {
		if _, err = c.CompleteBatchRow(ctx, id, "rules", "sample"); !errors.Is(err, ErrBatchModelMissing) {
			t.Fatalf("accepted %q", id)
		}
	}
	if result, err := c.CompleteBatchRow(ctx, "a--b", "rules", "sample"); err != nil || result != "ok" {
		t.Fatalf("result %q, error %v", result, err)
	}
	if _, err = c.CompleteBatchRow(ctx, "a--b", "rules", "sample"); !errors.Is(err, ErrCompletionRejected) {
		t.Fatalf("unexpected error %v", err)
	}
	if _, err = c.CompleteBatchRow(ctx, "a--b", "rules", "sample"); err == nil || errors.Is(err, ErrCompletionRejected) {
		t.Fatalf("ambiguous result treated as definite: %v", err)
	}
	if text, err := c.CompleteBatchRow(ctx, "a--b", "rules", "sample"); !errors.Is(err, ErrPreviewToolCall) || text != "" {
		t.Fatalf("accepted a tool call: %v", err)
	}
	removed.Store(true)
	if _, err = c.CompleteBatchRow(ctx, "a--b", "rules", "sample"); !errors.Is(err, ErrBatchModelMissing) {
		t.Fatal("stale model")
	}
	if posts.Load() != 4 {
		t.Fatalf("sent %d completions", posts.Load())
	}
}
