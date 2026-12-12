package localtools

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestToolOutputGuardMasksOversizedAndSpillsAcrossAllRuntimes(t *testing.T) {
	for _, runtimeType := range []string{"claude", "codex", "antigravity", "pi"} {
		t.Run(runtimeType, func(t *testing.T) {
			workspace := t.TempDir()
			spec := provider.OperationSpec{
				Provider:         runtimeType,
				WorkingDirectory: workspace,
				ExecutionRunRef:  "run_" + runtimeType,
			}
			guard := newToolOutputGuard(spec, t.TempDir())
			defer guard.Close()

			// Small payload passes byte-for-byte unchanged without creating a spill dir.
			smallRaw := json.RawMessage(`{"content":[{"type":"text","text":"ok small output"}],"isError":false}`)
			if got := guard.MaskResult("ui_exec", smallRaw); !bytes.Equal(got, smallRaw) {
				t.Fatalf("small payload modified: got %s, want %s", string(got), string(smallRaw))
			}

			// Oversized AX/DOM snapshot (~60 KiB) with multibyte UTF-8 characters.
			largeBody := "HEADER_MARKER\n" + strings.Repeat("element role=button label=\"Save r\u00e9sum\u00e9 \u2014 v1\" ref=e123\n", 1500) + "TAIL_MARKER"
			rawPayload, err := json.Marshal(map[string]any{
				"content": []any{
					map[string]any{"type": "text", "text": largeBody},
					map[string]any{"type": "image", "mimeType": "image/png", "data": "iVBORw0KGgo="},
				},
				"structuredContent": map[string]any{
					"ok":     true,
					"output": largeBody,
				},
				"isError": false,
			})
			if err != nil {
				t.Fatalf("marshal: %v", err)
			}

			masked := guard.MaskResult("browser_snapshot", rawPayload)
			if len(masked) >= len(rawPayload) {
				t.Fatalf("expected masked payload (%d bytes) to be smaller than original (%d bytes)", len(masked), len(rawPayload))
			}

			var decoded struct {
				Content []struct {
					Type string `json:"type"`
					Text string `json:"text"`
					Data string `json:"data"`
				} `json:"content"`
				StructuredContent map[string]any `json:"structuredContent"`
				IsError           bool           `json:"isError"`
			}
			if err := json.Unmarshal(masked, &decoded); err != nil {
				t.Fatalf("unmarshal masked: %v", err)
			}
			if len(decoded.Content) != 2 || decoded.Content[1].Type != "image" || decoded.Content[1].Data != "iVBORw0KGgo=" {
				t.Fatalf("image item should be preserved intact: %#v", decoded.Content)
			}
			textOut := decoded.Content[0].Text
			if !utf8.ValidString(textOut) {
				t.Fatalf("masked text is not valid UTF-8")
			}
			if !strings.Contains(textOut, "HEADER_MARKER") || !strings.Contains(textOut, "TAIL_MARKER") {
				t.Fatalf("expected head+tail excerpt to preserve start and end markers")
			}
			if !strings.Contains(textOut, "[Output masked by Linger guard:") || !strings.Contains(textOut, "Full output saved to:") {
				t.Fatalf("missing deterministic mask notice: %s", textOut)
			}

			spillPath, _ := decoded.StructuredContent["full_output_path"].(string)
			if spillPath == "" {
				t.Fatalf("expected structuredContent.full_output_path to be set: %#v", decoded.StructuredContent)
			}
			if !strings.HasPrefix(spillPath, filepath.Join(workspace, "playground", ".tool-outputs")) {
				t.Fatalf("spill path %q should reside inside ContextWorkspaceDir playground", spillPath)
			}
			spilledBytes, err := os.ReadFile(spillPath)
			if err != nil {
				t.Fatalf("read spill file: %v", err)
			}
			if string(spilledBytes) != largeBody {
				t.Fatalf("spill file did not preserve exact untruncated output (%d vs %d bytes)", len(spilledBytes), len(largeBody))
			}
			if structuredOut, _ := decoded.StructuredContent["output"].(string); len(structuredOut) >= len(largeBody) {
				t.Fatalf("structuredContent.output was not bounded (%d bytes)", len(structuredOut))
			}

			guard.Close()
			if _, statErr := os.Stat(spillPath); !os.IsNotExist(statErr) {
				t.Fatalf("expected Close() to clean up spill file %s", spillPath)
			}
		})
	}
}

func TestToolOutputGuardCumulativeBudgetTighteningAndServerWiring(t *testing.T) {
	workspace := t.TempDir()
	spec := provider.OperationSpec{
		Provider:         "claude",
		WorkingDirectory: workspace,
		ExecutionRunRef:  "run_cumulative",
		ContextWindow:    32 * 1024, // triggers small-context tighter budget (8 KiB -> 3 KiB after 48 KiB)
	}
	guard := newToolOutputGuard(spec, t.TempDir())
	defer guard.Close()

	// Feed 7 calls of 7 KiB each (= 49 KiB > 48 KiB cumulative threshold).
	chunk7K := strings.Repeat("a", 7*1024)
	for i := range 7 {
		raw, _ := json.Marshal(map[string]any{
			"content": []any{map[string]any{"type": "text", "text": chunk7K}},
		})
		got := guard.MaskResult("ui_exec", raw)
		if i < 7 && !bytes.Equal(got, raw) {
			t.Fatalf("call %d should fit within 8 KiB single-call limit", i)
		}
	}

	// Next 6 KiB call must now be masked down to tightened 3 KiB cap!
	chunk6K := strings.Repeat("b", 6*1024)
	raw6K, _ := json.Marshal(map[string]any{
		"content": []any{map[string]any{"type": "text", "text": chunk6K}},
	})
	masked := guard.MaskResult("ui_exec", raw6K)
	if bytes.Equal(masked, raw6K) {
		t.Fatalf("expected cumulative session tightening to mask 6 KiB output after exceeding 48 KiB")
	}

	// Verify toolServer applies outputGuard on live HTTP tools/call responses.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	srv, err := openToolServerWithOptions(
		ctx,
		mcpproxy.OperationIdentity{OperationID: "op_1", ExecutionLeaseID: "lease_1", RuntimeType: "codex"},
		[]tool{{Name: "ui_exec", InputSchema: json.RawMessage(`{"type":"object"}`)}},
		func(_ context.Context, _ string, _ json.RawMessage) (json.RawMessage, error) {
			return json.Marshal(map[string]any{
				"content": []any{map[string]any{"type": "text", "text": strings.Repeat("z", 20*1024)}},
			})
		},
		mcpproxy.LocalToolTimeout,
		nil,
		guard,
	)
	if err != nil {
		t.Fatalf("openToolServerWithOptions: %v", err)
	}
	defer srv.server.Close()

	reqBody := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"ui_exec","arguments":{}}}`
	resp, err := http.Post(srv.url, "application/json", strings.NewReader(reqBody))
	if err != nil {
		t.Fatalf("POST toolServer: %v", err)
	}
	defer resp.Body.Close()
	var rpcResp struct {
		Result struct {
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
		} `json:"result"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&rpcResp); err != nil {
		t.Fatalf("decode rpcResp: %v", err)
	}
	if len(rpcResp.Result.Content) != 1 || !strings.Contains(rpcResp.Result.Content[0].Text, "[Output masked by Linger guard:") {
		t.Fatalf("expected toolServer response to be masked, got %#v", rpcResp.Result)
	}
}
