package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
)

func TestComputeMeshGameModeReconcilesOnRestartAndSurfacesDispatchFailure(t *testing.T) {
	var (
		mu             sync.Mutex
		daemonEnabled  = true // simulates freshly restarted Daemon defaulting to true
		failSetMode    = false
		setModeCalls   = 0
		lastSetEnabled bool
	)
	mockNS := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		mu.Lock()
		defer mu.Unlock()
		switch req.Action {
		case "mesh_status":
			state := "normal"
			if !daemonEnabled {
				state = "disabled"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"computer_id": "comp_gm",
					"peers":       []any{},
					"game_mode": map[string]any{
						"enabled":       daemonEnabled,
						"state":         state,
						"active_action": "none",
					},
					"online": true,
				},
			})
		case "set_game_mode":
			setModeCalls++
			if failSetMode {
				w.WriteHeader(http.StatusBadGateway)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": "relay disconnected"})
				return
			}
			en, _ := req.Payload["enabled"].(bool)
			daemonEnabled = en
			lastSetEnabled = en
			state := "normal"
			if !en {
				state = "disabled"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"enabled":       en,
					"state":         state,
					"active_action": "none",
				},
			})
		default:
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer mockNS.Close()

	application := newLocalAiLabTestApp(mockNS.URL, "internal-token")
	now := time.Now().UTC()
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_gm": {
			ComputerID: "comp_gm",
			Status:     "online",
			LastSeenAt: &now,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	// User disables game mode in DB.
	if _, err := application.localAiLabService().SetComputeMeshGameMode(context.Background(), "comp_gm", false); err != nil {
		t.Fatalf("SetComputeMeshGameMode: %v", err)
	}

	// Online GET /compute-mesh observes restarted Daemon reporting enabled=true and reconciles it to false (#1199).
	meshParams := gin.Params{{Key: "computerId", Value: "comp_gm"}}
	c, rec := localAiTestContext(http.MethodGet, "/v0/local-computers/comp_gm/compute-mesh", nil, meshParams)
	application.getLocalComputerComputeMesh(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET compute-mesh status=%d body=%s", rec.Code, rec.Body.String())
	}
	var snap struct {
		GameMode struct {
			Enabled bool   `json:"enabled"`
			State   string `json:"state"`
		} `json:"game_mode"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &snap); err != nil {
		t.Fatalf("decode mesh snapshot: %v", err)
	}
	if snap.GameMode.Enabled || snap.GameMode.State != "disabled" {
		t.Fatalf("expected reconciled game_mode enabled=false state=disabled, got %+v", snap.GameMode)
	}
	mu.Lock()
	if setModeCalls != 1 || lastSetEnabled {
		mu.Unlock()
		t.Fatalf("expected 1 set_game_mode(false) reconciliation call, got calls=%d enabled=%v", setModeCalls, lastSetEnabled)
	}
	failSetMode = true
	mu.Unlock()

	// PUT /compute-mesh/game-mode must surface live relay failure as HTTP 503 instead of silent 200 (#1199).
	c, rec = localAiTestContext(http.MethodPut, "/v0/local-computers/comp_gm/compute-mesh/game-mode", map[string]any{"enabled": true}, meshParams)
	application.setLocalComputerComputeMeshGameMode(c)
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "COMPUTE_MESH_DAEMON_SYNC_FAILED") {
		t.Fatalf("expected 503 COMPUTE_MESH_DAEMON_SYNC_FAILED on relay error, got status=%d body=%s", rec.Code, rec.Body.String())
	}
}
