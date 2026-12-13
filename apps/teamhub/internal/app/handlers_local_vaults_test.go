package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
)

func TestMapLocalVaultErrorStatus(t *testing.T) {
	t.Parallel()
	cases := []struct {
		upstream int
		code     string
		want     int
	}{
		{404, "VAULT_NOT_FOUND", http.StatusNotFound},
		{404, "VAULT_FILE_NOT_FOUND", http.StatusNotFound},
		{400, "VAULT_INVALID_PATH", http.StatusBadRequest},
		{400, "VAULT_SENSITIVE_PATH", http.StatusBadRequest},
		{403, "VAULT_READ_ONLY", http.StatusForbidden},
		{403, "VAULT_SYMLINK_ESCAPE", http.StatusForbidden},
		{403, "VAULT_WRITE_OUTSIDE_INBOX", http.StatusForbidden},
		{409, "VAULT_DUPLICATE", http.StatusConflict},
		{503, "LOCAL_VAULTS_UNAVAILABLE", http.StatusServiceUnavailable},
	}
	for _, tc := range cases {
		if got := mapLocalVaultErrorStatus(tc.upstream, tc.code); got != tc.want {
			t.Errorf("mapLocalVaultErrorStatus(%d, %q) = %d, want %d", tc.upstream, tc.code, got, tc.want)
		}
	}
}

func TestDispatchLocalVaultActions(t *testing.T) {
	t.Parallel()
	var seenActions []string
	fakeNode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		seenActions = append(seenActions, body.Action)
		w.Header().Set("Content-Type", "application/json")
		switch body.Action {
		case "local_vault_list":
			_, _ = w.Write([]byte(`{"action":"local_vault_list","result":{"items":[{"vault_id":"lvlt_abcdefgh","label":"Notes","vault_name":"Notes","is_obsidian_vault":true,"access_mode":"read_only","status":"ready","note_count":42}]}}`))
		case "local_vault_search":
			_, _ = w.Write([]byte(`{"action":"local_vault_search","result":{"query":"rag","total_hits":1,"duration_ms":2,"hits":[]}}`))
		default:
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"code":"VAULT_INVALID_INPUT","message":"bad"}}`))
		}
	}))
	defer fakeNode.Close()

	a := &App{cfg: config.Config{NodeServicesURL: fakeNode.URL, NodeServicesInternalToken: "tok"}}
	comp := agentruntimestate.LocalComputer{
		ComputerID: "comp_1",
		Owner:      agentruntimestate.LocalComputerOwner{TenantID: "ten_1", OwnerActorID: "act_1"},
	}
	res, err := a.dispatchLocalGatewayControl(context.Background(), comp, "local_vault_list", nil)
	if err != nil {
		t.Fatalf("local_vault_list: %v", err)
	}
	items, ok := res["items"].([]any)
	if !ok || len(items) != 1 {
		t.Fatalf("unexpected items: %#v", res)
	}
	searchRes, err := a.dispatchLocalGatewayControl(context.Background(), comp, "local_vault_search", map[string]any{"query": "rag"})
	if err != nil {
		t.Fatalf("local_vault_search: %v", err)
	}
	if searchRes["query"] != "rag" {
		t.Fatalf("unexpected searchRes: %#v", searchRes)
	}
	if len(seenActions) != 2 || seenActions[0] != "local_vault_list" || seenActions[1] != "local_vault_search" {
		t.Fatalf("unexpected actions: %v", seenActions)
	}
}
