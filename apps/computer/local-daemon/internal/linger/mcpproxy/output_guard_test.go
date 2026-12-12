package mcpproxy

import (
	"bytes"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestProxyOutputGuardMasksOversizedRPCResponses(t *testing.T) {
	spillDir := t.TempDir()
	guard := newProxyOutputGuard(spillDir)
	defer guard.close()

	smallResp := []byte(`{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"small result"}]}}`)
	if got, changed := guard.maskRPCResponse("github", smallResp); changed || !bytes.Equal(got, smallResp) {
		t.Fatalf("small response should stay unchanged: changed=%v", changed)
	}

	largeText := "START_MCP\n" + strings.Repeat("row data value=1234567890\n", 2500) + "END_MCP"
	largeResp, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"result": map[string]any{
			"content": []any{
				map[string]any{"type": "text", "text": largeText},
			},
		},
	})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}

	masked, changed := guard.maskRPCResponse("github", largeResp)
	if !changed {
		t.Fatalf("expected oversized MCP response to be masked")
	}
	if len(masked) >= len(largeResp) {
		t.Fatalf("masked length %d should be smaller than original %d", len(masked), len(largeResp))
	}

	var decoded struct {
		Result struct {
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
		} `json:"result"`
	}
	if err := json.Unmarshal(masked, &decoded); err != nil {
		t.Fatalf("unmarshal masked: %v", err)
	}
	gotText := decoded.Result.Content[0].Text
	if !strings.Contains(gotText, "START_MCP") || !strings.Contains(gotText, "END_MCP") {
		t.Fatalf("expected head+tail excerpt to retain boundary markers")
	}
	if !strings.Contains(gotText, "[Output masked by Linger guard:") || !strings.Contains(gotText, "Full output saved to:") {
		t.Fatalf("expected deterministic mask notice with spill path, got: %s", gotText)
	}

	// Verify spill file contains full original output.
	entries, err := os.ReadDir(spillDir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected 1 spill file in %s, got %d (%v)", spillDir, len(entries), err)
	}
	spilled, err := os.ReadFile(spillDir + string(os.PathSeparator) + entries[0].Name())
	if err != nil || string(spilled) != largeText {
		t.Fatalf("spill file mismatch: err=%v len=%d want=%d", err, len(spilled), len(largeText))
	}
}
