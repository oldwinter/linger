package transport

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestDecodeGatewayCommandLocalModelsSelectedFiles(t *testing.T) {
	expiresAt := time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano)
	frame := map[string]any{
		"type":             "execute",
		"kind":             wire.KindLocalModels,
		"protocol_version": "2",
		"command_id":       "cmd-sel-1",
		"runner_id":        "computer-1",
		"tenant_id":        "tenant-1",
		"owner_actor_id":   "owner-1",
		"connection_epoch": 1,
		"expires_at":       expiresAt,
		"action":           "download",
		"model_id":         "qwen3-14b:oQe",
		"selected_files":   []string{"config.json", "model-00001-of-00002.safetensors"},
	}
	encoded, err := json.Marshal(frame)
	if err != nil {
		t.Fatalf("marshal gateway frame: %v", err)
	}

	// 1. Direct production decodeGatewayCommand (wire.Discriminate + strict wire.Decode).
	cmd, err := decodeGatewayCommand(encoded)
	if err != nil {
		t.Fatalf("decodeGatewayCommand rejected valid selected_files download frame: %v", err)
	}
	if cmd.Type != protocol.CommandCapabilityLocalModels || cmd.CommandID != "cmd-sel-1" {
		t.Fatalf("unexpected decoded command: %+v", cmd)
	}
	var decoded wire.CapabilityLocalModelsExecute
	if err := json.Unmarshal(cmd.Payload, &decoded); err != nil {
		t.Fatalf("unmarshal command payload: %v", err)
	}
	if decoded.Action != "download" || decoded.ModelID != "qwen3-14b:oQe" ||
		!slices.Equal(decoded.SelectedFiles, []string{"config.json", "model-00001-of-00002.safetensors"}) {
		t.Fatalf("unexpected decoded CapabilityLocalModelsExecute: %+v", decoded)
	}

	// 2. Strict DisallowUnknownFields remains enforced on unrelated keys.
	badFrame := map[string]any{}
	for k, v := range frame {
		badFrame[k] = v
	}
	badFrame["unknown_extra_field"] = true
	badEncoded, _ := json.Marshal(badFrame)
	if _, err := decodeGatewayCommand(badEncoded); err == nil {
		t.Fatal("decodeGatewayCommand must still reject unknown top-level keys")
	}

	// 3. Full WebSocket GatewayControlPlane Receive path preserves selected_files without closing stream.
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sock, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer sock.Close()
		if err := sock.WriteJSON(frame); err != nil {
			t.Error(err)
			return
		}
		_, _, _ = sock.ReadMessage()
	}))
	defer server.Close()

	wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
	stream, err := (GatewayControlPlane{URL: wsURL, BearerToken: "tok"}).Connect(context.Background(), Hello{})
	if err != nil {
		t.Fatalf("Connect: %v", err)
	}
	defer stream.Close()

	gotCmd, err := stream.Receive(context.Background())
	if err != nil {
		t.Fatalf("stream.Receive failed on selected_files frame: %v", err)
	}
	var wsDecoded wire.CapabilityLocalModelsExecute
	if err := json.Unmarshal(gotCmd.Payload, &wsDecoded); err != nil {
		t.Fatalf("unmarshal ws payload: %v", err)
	}
	if !slices.Equal(wsDecoded.SelectedFiles, []string{"config.json", "model-00001-of-00002.safetensors"}) {
		t.Fatalf("ws decoded selected_files = %v", wsDecoded.SelectedFiles)
	}
}
