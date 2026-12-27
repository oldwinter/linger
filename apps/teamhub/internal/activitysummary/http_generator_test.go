package activitysummary

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestHTTPGeneratorMapsSuccessAirgapAndInvalidOutput(t *testing.T) {
	var status int
	var body string
	var gotAuth string
	var gotLocalOnly bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		var req map[string]any
		if err := json.NewDecoder(r.Body).Decode(&req); err == nil {
			if v, ok := req["local_only"].(bool); ok {
				gotLocalOnly = v
			}
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	defer srv.Close()

	gen, err := NewHTTPGenerator(srv.URL, "svc-token", srv.Client())
	if err != nil || gen == nil {
		t.Fatalf("NewHTTPGenerator failed: gen=%v err=%v", gen, err)
	}

	req := GenerateRequest{
		TenantID:     "t1",
		OwnerActorID: "u1",
		RoomID:       "r1",
		SegmentKey:   "linger:f5ae7ce76d1ae8bf",
		Instructions: "Return JSON",
		Prompt:       "Steps...",
		LocalOnly:    true,
		Timeout:      15 * time.Second,
	}

	status = http.StatusOK
	body = `{"zh":"\u6838\u67e5\u8d85\u65f6\u5e76\u66f4\u65b0\u914d\u7f6e","en":"Checked timeout and updated config","model":"local/qwen"}`
	sum, err := gen.Generate(context.Background(), req)
	if err != nil {
		t.Fatalf("200 failed: %v", err)
	}
	if gotAuth != "Bearer svc-token" || !gotLocalOnly {
		t.Fatalf("auth=%q localOnly=%v", gotAuth, gotLocalOnly)
	}
	if sum.En != "Checked timeout and updated config" || sum.Model != "local/qwen" {
		t.Fatalf("unexpected summary: %+v", sum)
	}

	status = http.StatusForbidden
	body = `{"error":{"code":"AIRGAP_BLOCKED","message":"blocked"}}`
	if _, err := gen.Generate(context.Background(), req); !errors.Is(err, ErrAirgapBlocked) {
		t.Fatalf("403 error=%v, want ErrAirgapBlocked", err)
	}

	status = http.StatusBadGateway
	body = `{"error":{"code":"MODEL_OUTPUT_INVALID","message":"invalid"}}`
	if _, err := gen.Generate(context.Background(), req); !errors.Is(err, ErrInvalidOutput) {
		t.Fatalf("502 error=%v, want ErrInvalidOutput", err)
	}

	status = http.StatusServiceUnavailable
	body = `{"error":{"code":"SERVICE_UNAVAILABLE","message":"down"}}`
	if _, err := gen.Generate(context.Background(), req); err == nil || errors.Is(err, ErrAirgapBlocked) || errors.Is(err, ErrInvalidOutput) {
		t.Fatalf("503 should return provider error, got %v", err)
	}
}
