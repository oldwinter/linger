package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func fixedHandler(status int, body string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	})
}

func TestCombineLocalModelsHandlersFallsThroughOn404(t *testing.T) {
	first := fixedHandler(http.StatusNotFound, `{"error":"first miss"}`)
	second := fixedHandler(http.StatusOK, `{"ok":true}`)
	combined := combineLocalModelsHandlers([]http.Handler{first, second})
	if combined == nil {
		t.Fatal("combined handler is nil")
	}
	rec := httptest.NewRecorder()
	combined.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/local-models/storage", nil))
	if rec.Code != http.StatusOK || rec.Body.String() != `{"ok":true}` {
		t.Fatalf("fallthrough = %d %s, want second handler response", rec.Code, rec.Body.String())
	}

	allMiss := combineLocalModelsHandlers([]http.Handler{first, first})
	rec = httptest.NewRecorder()
	allMiss.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/local-models/nope", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("all-miss = %d, want 404 preserved", rec.Code)
	}

	if got := combineLocalModelsHandlers([]http.Handler{nil, nil}); got != nil {
		t.Fatalf("nil-only handlers = %v, want nil", got)
	}
}
