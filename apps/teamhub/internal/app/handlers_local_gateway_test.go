package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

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
		{504, "LOCAL_AI_CONTROL_TIMEOUT", http.StatusGatewayTimeout},
		{504, "LOCAL_MEDIA_TIMEOUT", http.StatusGatewayTimeout},
		{504, "HUB_SEARCH_TIMEOUT", http.StatusGatewayTimeout},
		{504, "SERVICE_UNAVAILABLE", http.StatusGatewayTimeout},
		{504, "UPSTREAM_GENERIC_TIMEOUT", http.StatusGatewayTimeout},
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

func TestDispatchLocalGatewayControlRejectsNullAndInvalidResultPayloads(t *testing.T) {
	cases := []struct {
		name string
		body string
	}{
		{name: "json_null", body: `null`},
		{name: "null_result_field", body: `{"action":"local_gateway_models","result":null}`},
		{name: "non_object_result_field", body: `{"action":"local_gateway_models","result":"bad"}`},
		{name: "json_array", body: `[]`},
	}

	comp := agentruntimestate.LocalComputer{
		ComputerID: "comp_123",
		Owner:      agentruntimestate.LocalComputerOwner{TenantID: "ten_1", OwnerActorID: "actor_1"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fakeNode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer fakeNode.Close()

			a := &App{cfg: config.Config{NodeServicesURL: fakeNode.URL, NodeServicesInternalToken: "tok-test"}}
			res, err := a.dispatchLocalGatewayControl(context.Background(), comp, "local_gateway_models", nil)
			if err == nil || res != nil {
				t.Fatalf("expected BAD_GATEWAY error and nil result for body=%s, got res=%#v err=%v", tc.body, res, err)
			}
			var upErr *localGatewayUpstreamError
			if !errors.As(err, &upErr) || upErr.Status != http.StatusBadGateway || upErr.Code != "BAD_GATEWAY" {
				t.Fatalf("unexpected error for body=%s: %#v", tc.body, err)
			}
		})
	}
}

func TestListLocalComputerLocalGatewayModelsReturnsBadGatewayOnUpstreamNull(t *testing.T) {
	fakeNode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`null`))
	}))
	defer fakeNode.Close()

	application := newLocalAiLabTestApp(fakeNode.URL, "secret-token")
	now := time.Now().UTC()
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_online": {
			ComputerID: "comp_online",
			Status:     "online",
			LastSeenAt: &now,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	params := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_online"}}
	c, rec := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_online/local-gateway/models", nil, params)
	application.listLocalComputerLocalGatewayModels(c)

	if rec.Code != http.StatusBadGateway {
		t.Fatalf("status=%d want 502 (body=%s)", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "BAD_GATEWAY") {
		t.Fatalf("expected BAD_GATEWAY response body, got %s", rec.Body.String())
	}
}

func TestDispatchLocalGatewayControlDeadlineExceededReturns504(t *testing.T) {
	slowNode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(120 * time.Millisecond):
		case <-r.Context().Done():
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"result":{"ok":true}}`))
	}))
	defer slowNode.Close()

	a := &App{cfg: config.Config{NodeServicesURL: slowNode.URL, NodeServicesInternalToken: "tok-test"}}
	comp := agentruntimestate.LocalComputer{
		ComputerID: "comp_slow",
		Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_1"},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()

	_, err := a.dispatchLocalGatewayControlWithTimeout(ctx, comp, "local_ocr", map[string]any{}, time.Second)
	if err == nil {
		t.Fatal("expected timeout error")
	}
	var upErr *localGatewayUpstreamError
	if !errors.As(err, &upErr) || upErr.Status != http.StatusGatewayTimeout || upErr.Code != "LOCAL_AI_CONTROL_TIMEOUT" {
		t.Fatalf("expected 504 LOCAL_AI_CONTROL_TIMEOUT on DeadlineExceeded, got %#v", err)
	}
}
