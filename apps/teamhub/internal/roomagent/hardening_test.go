package roomagent

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestNewAgentManagementClientRejectsInvalidTokenAndDefaultsNilClient(t *testing.T) {
	for _, token := range []string{"", "   ", "\t", "bad\ntoken", "bad\rtoken", "bad\r\nX-Injected: 1"} {
		if _, err := NewAgentManagementClient("http://agent.test", token, nil); err == nil {
			t.Fatalf("invalid token %q was accepted", token)
		}
	}
	client, err := NewAgentManagementClient("http://agent.test", "valid-token", nil)
	if err != nil {
		t.Fatalf("valid client failed: %v", err)
	}
	if client == nil {
		t.Fatal("nil client returned without error")
	}
}

func TestHTTPGatewayRejectsInvalidPathIDsBeforeCallingAgentManagement(t *testing.T) {
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	t.Cleanup(server.Close)

	gateway, err := NewHTTPGateway(server.URL, "service-secret", server.Client())
	if err != nil {
		t.Fatal(err)
	}

	invalidScanCommands := []LocalSkillScanCommand{
		{TenantID: "../other", OwnerActorID: "actor_1", ComputerID: "comp_1"},
		{TenantID: "tenant_1", OwnerActorID: "actor_1/evil", ComputerID: "comp_1"},
		{TenantID: "tenant_1", OwnerActorID: "actor_1", ComputerID: ""},
	}
	for _, cmd := range invalidScanCommands {
		if _, err := gateway.ScanLocalSkills(t.Context(), cmd); !errors.Is(err, ErrLocalComputerNotFound) {
			t.Fatalf("ScanLocalSkills(%+v) err=%v want ErrLocalComputerNotFound", cmd, err)
		}
	}

	invalidCancelCommands := []RunCancelCommand{
		{RequestID: "req_1", RunID: ""},
		{RequestID: "req_1", RunID: "../other"},
		{RequestID: "req_1", RunID: "run_1", AgentID: "../bad", RoomID: "room_1"},
		{RequestID: "req_1", RunID: "run_1", AgentID: "agent_1", RoomID: "../bad"},
		{RequestID: "req_1", RunID: "run_1", RoomID: "room_1"},
	}
	for _, cmd := range invalidCancelCommands {
		if _, err := gateway.CancelRun(t.Context(), cmd); err == nil {
			t.Fatalf("CancelRun(%+v) succeeded unexpectedly", cmd)
		}
	}

	if got := hits.Load(); got != 0 {
		t.Fatalf("invalid requests reached upstream server %d times", got)
	}
}

func TestLocalComputerPermissionStatusEmptyPlatformFailsClosed(t *testing.T) {
	var zero LocalComputerPermissionStatus
	if zero.Granted("linger", []string{"screen_recording"}) {
		t.Fatal("zero-value permission status must fail closed")
	}
	if !(LocalComputerPermissionStatus{Platform: "windows"}).Granted("linger", []string{"screen_recording"}) {
		t.Fatal("explicit non-darwin platform should treat macOS permissions as granted")
	}
}

func TestModelCallClientRejectsOversizedResponseExplicitly(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"model":"m","text":"` + strings.Repeat("x", maxModelCallResponseBytes+16) + `"}`))
	}))
	t.Cleanup(server.Close)

	client, err := NewModelCallClient(server.URL, "service-token")
	if err != nil {
		t.Fatal(err)
	}
	_, _, err = client.Text(t.Context(), ModelCallRequest{
		Kind: KindProfile, Key: "profile:oversized", Input: "hello",
	})
	if err == nil || !strings.Contains(err.Error(), "exceeded") {
		t.Fatalf("err=%v want explicit oversized response error", err)
	}
}

func TestHTTPGatewayConcurrentCallsAreRaceFree(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/cancel"):
			_, _ = w.Write([]byte(`{"run_id":"run_1","status":"cancel_requested"}`))
		case strings.HasSuffix(r.URL.Path, "/registration-changes"):
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)

	gateway, err := NewHTTPGateway(server.URL, "service-secret", server.Client())
	if err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	errCh := make(chan error, 16)
	for i := range 8 {
		wg.Add(2)
		go func(idx int) {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			res, err := gateway.CancelRun(ctx, RunCancelCommand{
				RequestID: "req_" + string(rune('a'+idx)),
				RunID:     "run_1",
				AgentID:   "agent_1",
				RoomID:    "room_1",
			})
			if err != nil || res.RunID != "run_1" {
				errCh <- errors.New("cancel failed")
			}
		}(i)
		go func() {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			if err := gateway.NotifyAgentRegistrationChanged(ctx, "agent_1"); err != nil {
				errCh <- err
			}
		}()
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("concurrent gateway call failed: %v", err)
	}
}
