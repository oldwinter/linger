package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
)

func TestMapLocalGatewayErrorStatusAndLegacySupportDetection(t *testing.T) {
	for _, tc := range []struct {
		upstream int
		code     string
		want     int
	}{
		{400, "EXTGW_INVALID_PORT", http.StatusBadRequest},
		{400, "EXTGW_INVALID_RUNTIME", http.StatusBadRequest},
		{400, "EXTGW_INVALID_REQUEST", http.StatusBadRequest},
		{502, "PRIVACY_AIRLOCK_UNSUPPORTED_PROTOCOL", http.StatusConflict},
		{502, "EXTGW_UNSUPPORTED_PROTOCOL", http.StatusConflict},
		{502, "EXTGW_HERMES_IGNORE_USER_CONFIG", http.StatusConflict},
		{502, "EXTGW_AIRLOCK_PROXY_REQUIRED", http.StatusConflict},
		{502, "EXTGW_UPSTREAM_UNAVAILABLE", http.StatusConflict},
		{503, "LOCAL_COMPUTER_OFFLINE", http.StatusConflict},
		{409, "LOCAL_AI_CONTROL_UNSUPPORTED", http.StatusServiceUnavailable},
		{503, "SERVICE_UNAVAILABLE", http.StatusServiceUnavailable},
		{403, "FORBIDDEN", http.StatusForbidden},
		{502, "UNKNOWN_FAILURE", http.StatusBadGateway},
	} {
		if got := mapLocalGatewayErrorStatus(tc.upstream, tc.code); got != tc.want {
			t.Errorf("mapLocalGatewayErrorStatus(%d, %q) = %d, want %d", tc.upstream, tc.code, got, tc.want)
		}
	}

	if !isUnsupportedLocalGatewayDaemonError(&localGatewayUpstreamError{Code: "LOCAL_AI_CONTROL_UNSUPPORTED"}) {
		t.Fatal("expected LOCAL_AI_CONTROL_UNSUPPORTED to be detected as unsupported daemon")
	}
	if !isUnsupportedLocalGatewayDaemonError(&localGatewayUpstreamError{Code: "LOCAL_AI_CONTROL_INVALID", Message: "unsupported local_ai_control action"}) {
		t.Fatal("expected unsupported action message to be detected as legacy daemon")
	}
	if isUnsupportedLocalGatewayDaemonError(&localGatewayUpstreamError{Code: "EXTGW_UPSTREAM_UNAVAILABLE", Message: "Magpie stopped"}) {
		t.Fatal("stopped Magpie must not be misclassified as unsupported daemon")
	}
}

func TestDispatchLocalGatewayControlForwardsStructuredErrorAndResult(t *testing.T) {
	var seenAction string
	var seenAuth string
	var seenPath string
	fakeNode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPath = r.URL.Path
		seenAuth = r.Header.Get("Authorization")
		var body struct {
			Action string `json:"action"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		seenAction = body.Action
		w.Header().Set("Content-Type", "application/json")
		if body.Action == "local_gateway_takeover" {
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":{"code":"PRIVACY_AIRLOCK_UNSUPPORTED_PROTOCOL","message":"gemini blocked"}}`))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"action":"local_gateway_status","result":{"provider":"extgw-magpie","enabled":false}}`))
	}))
	defer fakeNode.Close()

	a := &App{cfg: config.Config{NodeServicesURL: fakeNode.URL, NodeServicesInternalToken: "tok-test"}}
	comp := agentruntimestate.LocalComputer{
		ComputerID: "comp_123",
		Owner:      agentruntimestate.LocalComputerOwner{TenantID: "ten_1", OwnerActorID: "actor_1"},
	}

	res, err := a.dispatchLocalGatewayControl(context.Background(), comp, "local_gateway_status", map[string]any{"force": true})
	if err != nil {
		t.Fatalf("dispatchLocalGatewayControl(status): %v", err)
	}
	if seenPath != "/v1/tenants/ten_1/owners/actor_1/local-computers/comp_123/local-ai-control" ||
		seenAuth != "Bearer tok-test" || seenAction != "local_gateway_status" {
		t.Fatalf("unexpected upstream request: path=%q auth=%q action=%q", seenPath, seenAuth, seenAction)
	}
	if res["provider"] != "extgw-magpie" {
		t.Fatalf("unexpected result: %+v", res)
	}

	_, err = a.dispatchLocalGatewayControl(context.Background(), comp, "local_gateway_takeover", map[string]any{"runtimes": []string{"gemini"}})
	if err == nil {
		t.Fatal("expected structured error for gemini takeover")
	}
	var upErr *localGatewayUpstreamError
	if !errors.As(err, &upErr) || upErr.Status != http.StatusConflict || upErr.Code != "PRIVACY_AIRLOCK_UNSUPPORTED_PROTOCOL" {
		t.Fatalf("unexpected error: %#v", err)
	}
}
