package transport

import (
	"context"
	"encoding/json"
	"fmt"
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
	makeFrame := func(action string, modelID string, includeSF bool, sfVal any) []byte {
		t.Helper()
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
			"action":           action,
		}
		if modelID != "" {
			frame["model_id"] = modelID
		}
		if includeSF {
			frame["selected_files"] = sfVal
		}
		encoded, err := json.Marshal(frame)
		if err != nil {
			t.Fatalf("marshal gateway frame: %v", err)
		}
		return encoded
	}

	// 1. Valid unique selected_files on download passes decodeGatewayCommand.
	validEncoded := makeFrame("download", "qwen3-14b:oQe", true, []string{"config.json", "model-00001-of-00002.safetensors"})
	cmd, err := decodeGatewayCommand(validEncoded)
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

	// 2. Omitted selected_files remains 100% backward-compatible across all actions.
	for _, tc := range []struct {
		action string
		model  string
	}{
		{"download", "qwen3-14b:oQe"},
		{"load", "qwen3-14b:oQe"},
		{"unload", "qwen3-14b:oQe"},
		{"remove", "qwen3-14b:oQe"},
		{"cancel", "qwen3-14b:oQe"},
		{"refresh", ""},
		{"upgrade_engine", "qwen3-14b:oQe"},
	} {
		t.Run("omitted_"+tc.action, func(t *testing.T) {
			if _, err := decodeGatewayCommand(makeFrame(tc.action, tc.model, false, nil)); err != nil {
				t.Fatalf("omitted selected_files on action=%s failed: %v", tc.action, err)
			}
		})
	}

	// 3. Negative cases: ANY selected_files presence on non-download (including [] and null),
	// plus null/empty/non-array/non-string/duplicate/oversize/traversal on download MUST fail at decodeGatewayCommand!
	overLimit := make([]string, 65)
	for i := range overLimit {
		overLimit[i] = fmt.Sprintf("shard-%02d.safetensors", i)
	}
	negatives := []struct {
		name   string
		action string
		model  string
		val    any
	}{
		{"empty_array_on_load", "load", "qwen3-14b:oQe", []string{}},
		{"null_on_load", "load", "qwen3-14b:oQe", nil},
		{"valid_file_on_load", "load", "qwen3-14b:oQe", []string{"config.json"}},
		{"empty_array_on_refresh", "refresh", "", []string{}},
		{"null_on_refresh", "refresh", "", nil},
		{"file_on_remove", "remove", "qwen3-14b:oQe", []string{"config.json"}},
		{"file_on_unload", "unload", "qwen3-14b:oQe", []string{"config.json"}},
		{"file_on_cancel", "cancel", "qwen3-14b:oQe", []string{"config.json"}},
		{"file_on_upgrade_engine", "upgrade_engine", "qwen3-14b:oQe", []string{"config.json"}},
		{"null_on_download", "download", "qwen3-14b:oQe", nil},
		{"empty_array_on_download", "download", "qwen3-14b:oQe", []string{}},
		{"string_instead_of_array_on_download", "download", "qwen3-14b:oQe", "config.json"},
		{"number_element_on_download", "download", "qwen3-14b:oQe", []any{123}},
		{"null_element_on_download", "download", "qwen3-14b:oQe", []any{nil}},
		{"object_element_on_download", "download", "qwen3-14b:oQe", []any{map[string]any{"path": "config.json"}}},
		{"duplicate_entries_on_download", "download", "qwen3-14b:oQe", []string{"config.json", "config.json"}},
		{"traversal_on_download", "download", "qwen3-14b:oQe", []string{"../evil.safetensors"}},
		{"absolute_path_on_download", "download", "qwen3-14b:oQe", []string{"/etc/passwd"}},
		{"flag_prefix_on_download", "download", "qwen3-14b:oQe", []string{"--base-dir"}},
		{"exceeds_max_items_on_download", "download", "qwen3-14b:oQe", overLimit},
	}
	for _, tc := range negatives {
		t.Run("reject_"+tc.name, func(t *testing.T) {
			if _, err := decodeGatewayCommand(makeFrame(tc.action, tc.model, true, tc.val)); err == nil {
				t.Fatalf("decodeGatewayCommand(%s) succeeded, want rejection", tc.name)
			}
		})
	}

	// 4. Strict DisallowUnknownFields remains enforced on unrelated keys.
	var badFrame map[string]any
	_ = json.Unmarshal(validEncoded, &badFrame)
	badFrame["unknown_extra_field"] = true
	badEncoded, _ := json.Marshal(badFrame)
	if _, err := decodeGatewayCommand(badEncoded); err == nil {
		t.Fatal("decodeGatewayCommand must still reject unknown top-level keys")
	}

	// 5. Full WebSocket GatewayControlPlane Receive path preserves selected_files without closing stream.
	var validFrameMap map[string]any
	_ = json.Unmarshal(validEncoded, &validFrameMap)
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sock, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer sock.Close()
		if err := sock.WriteJSON(validFrameMap); err != nil {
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
