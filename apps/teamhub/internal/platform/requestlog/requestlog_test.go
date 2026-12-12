package requestlog

import (
	"bytes"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMiddlewarePropagatesRequestIDAndStatus(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&buf, nil))
	handler := Middleware(logger, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	request := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	request.Header.Set(Header, "req-teamhub")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	if recorder.Header().Get(Header) != "req-teamhub" {
		t.Fatalf("response request id = %q", recorder.Header().Get(Header))
	}
	line := buf.String()
	for _, want := range []string{"req-teamhub", "\"status\":204", "/healthz"} {
		if !strings.Contains(line, want) {
			t.Fatalf("log %q missing %s", line, want)
		}
	}
}

func TestRequestIDRejectsUnsafeValues(t *testing.T) {
	t.Parallel()
	if got := RequestID("bad id"); got != "" {
		t.Fatalf("unsafe id accepted: %q", got)
	}
}
