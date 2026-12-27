package native

import (
	"context"
	"encoding/json"
	"io"
	"slices"
	"testing"
	"time"
)

func TestAntigravityUsesAdvertisedEffortIDAcrossTurns(t *testing.T) {
	t.Parallel()
	reader, writer := io.Pipe()
	defer writer.Close()
	defer reader.Close()
	var writes []string
	conn := newACPConn(agyWriteFunc(func(p []byte) (int, error) {
		var req struct {
			ID     json.RawMessage
			Method string
			Params struct{ ConfigID, Value string }
		}
		if err := json.Unmarshal(p, &req); err != nil {
			return 0, err
		}
		result := map[string]any{}
		option := func(id string) []acpConfigOption {
			return []acpConfigOption{
				{ID: "model", CurrentValue: "pro", Options: []acpConfigOptionEntry{{Value: "pro"}, {Value: "flash"}}},
				{ID: id, Category: "thought_level", CurrentValue: "low", Options: []acpConfigOptionEntry{{Value: "low"}, {Value: "high"}}},
			}
		}
		switch req.Method {
		case "initialize":
			result["protocolVersion"] = 1
		case "session/new":
			result["sessionId"] = "synthetic"
			result["configOptions"] = option("depth")
		case "session/resume":
			result["configOptions"] = option("new-depth")
		case "session/set_config_option":
			writes = append(writes, req.Params.ConfigID+"="+req.Params.Value)
			if req.Params.ConfigID == "model" {
				result["configOptions"] = option("flash-depth")
			}
		case "session/prompt":
			result["stopReason"] = "end_turn"
			result["usage"] = map[string]int{"inputTokens": 1}
		default:
			t.Fatalf("unexpected ACP request %s", req.Method)
		}
		return len(p), json.NewEncoder(writer).Encode(map[string]any{"id": req.ID, "result": result})
	}), nil)
	go conn.serve(reader)
	proc := &acpProcess{conn: conn, storeRoot: t.TempDir()}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	for i, spec := range []RunSpec{
		{Effort: "high"},
		{Effort: "low"},
		{Effort: "high", SystemPrompt: "changed"},
		{Effort: "high", SystemPrompt: "changed", Model: "flash"},
	} {
		turn := newAntigravityTurn(ctx, cancel, Profile{}, spec, proc, i > 0, false, releaseFence{}, nil)
		if out := turn.exchange("test", nil); out.Status != statusCompleted {
			t.Fatalf("turn %d: %+v", i, out)
		}
	}
	if want := []string{"depth=high", "depth=low", "new-depth=high", "model=flash", "flash-depth=high"}; !slices.Equal(writes, want) {
		t.Fatalf("writes %v, want %v", writes, want)
	}
}
