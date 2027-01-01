package localtools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestOutputGuardMultiSegmentContinuationStartsAtFirstTruncation(t *testing.T) {
	guard := newToolOutputGuardWithScope(provider.OperationSpec{ContextWindow: 8 * 1024}, t.TempDir(), "scope")
	defer guard.Close()
	first := "short segment"
	second := strings.Repeat("long segment ", 2_000)
	full := first + "\n\n" + second
	path := guard.writeSpillFile("multi", full)
	items := []any{map[string]any{"type": "text", "text": first}, map[string]any{"type": "text", "text": second}}
	masked, _, changed := maskContentItems(items, 512, len(full), path)
	if !changed {
		t.Fatal("expected multi-segment masking")
	}
	notice := masked[1].(map[string]any)["text"].(string)
	marker := "next_offset="
	start := strings.Index(notice, marker)
	if start < 0 {
		t.Fatal("missing continuation offset")
	}
	start += len(marker)
	end := strings.IndexByte(notice[start:], '.')
	if end < 0 {
		t.Fatal("malformed continuation offset")
	}
	offset, err := strconv.Atoi(notice[start : start+end])
	if err != nil || offset <= len(first) {
		t.Fatalf("offset=%d err=%v did not include intact first segment", offset, err)
	}
	continuationOffset := offset
	var continuation strings.Builder
	for {
		page, err := guard.ReadSpill(filepath.Base(path), offset, len(full))
		if err != nil {
			t.Fatalf("continuation read failed: %v", err)
		}
		continuation.Write(page.Data)
		if page.EOF {
			break
		}
		offset = page.NextOffset
	}
	if continuation.String() != full[continuationOffset:] {
		t.Fatalf("continuation mismatch")
	}
}

func TestOutputGuardMultiSegmentContinuationStopsAtFirstTruncation(t *testing.T) {
	guard := newToolOutputGuardWithScope(provider.OperationSpec{ContextWindow: 8 * 1024}, t.TempDir(), "scope")
	defer guard.Close()
	seg0 := strings.Repeat("first segment ", 800)
	seg1 := strings.Repeat("second segment ", 800)
	full := seg0 + "\n\n" + seg1
	path := guard.writeSpillFile("double", full)
	items := []any{map[string]any{"type": "text", "text": seg0}, map[string]any{"type": "text", "text": seg1}}
	masked, _, changed := maskContentItems(items, 512, len(full), path)
	if !changed {
		t.Fatal("expected multi-segment masking")
	}
	notice := masked[1].(map[string]any)["text"].(string)
	marker := "next_offset="
	start := strings.Index(notice, marker)
	if start < 0 {
		t.Fatal("missing continuation offset")
	}
	start += len(marker)
	end := strings.IndexByte(notice[start:], '.')
	if end < 0 {
		t.Fatal("malformed continuation offset")
	}
	offset, err := strconv.Atoi(notice[start : start+end])
	if err != nil {
		t.Fatal(err)
	}
	_, expectedHead := mcpproxy.HeadTailExcerptWithHeadBytes(seg0, allocateTextBudgets([]int{len(seg0), len(seg1)}, 512)[0])
	if offset != expectedHead {
		t.Fatalf("next_offset=%d want first head=%d", offset, expectedHead)
	}
	continuationOffset := offset
	var continuation strings.Builder
	for {
		page, err := guard.ReadSpill(filepath.Base(path), offset, len(full))
		if err != nil {
			t.Fatal(err)
		}
		continuation.Write(page.Data)
		if page.EOF {
			break
		}
		offset = page.NextOffset
	}
	if continuation.String() != full[continuationOffset:] {
		t.Fatal("continuation changed bytes")
	}
}

func TestOutputGuardStructuredMultiSegmentContinuationStopsAtFirstTruncation(t *testing.T) {
	guard := newToolOutputGuardWithScope(provider.OperationSpec{ContextWindow: 8 * 1024}, t.TempDir(), "scope")
	defer guard.Close()
	seg0 := strings.Repeat("first structured ", 800)
	seg1 := strings.Repeat("second structured ", 800)
	full := seg0 + "\n\n" + seg1
	path := guard.writeSpillFile("structured", full)
	obj := map[string]any{"output": seg0, "text": seg1}
	masked, _, changed := maskStructuredContent(obj, 512, path)
	if !changed {
		t.Fatal("expected structured masking")
	}
	notice := masked["text"].(string)
	marker := "next_offset="
	start := strings.Index(notice, marker)
	if start < 0 {
		t.Fatal("missing continuation offset")
	}
	start += len(marker)
	end := strings.IndexByte(notice[start:], '.')
	if end < 0 {
		t.Fatal("malformed continuation offset")
	}
	offset, err := strconv.Atoi(notice[start : start+end])
	if err != nil || offset <= 0 {
		t.Fatalf("invalid offset=%d err=%v", offset, err)
	}
	_, expectedHead := mcpproxy.HeadTailExcerptWithHeadBytes(seg0, allocateTextBudgets([]int{len(seg0), len(seg1)}, 512)[0])
	if offset != expectedHead {
		t.Fatalf("next_offset=%d want first head=%d", offset, expectedHead)
	}
	continuationOffset := offset
	var continuation strings.Builder
	for {
		page, err := guard.ReadSpill(filepath.Base(path), offset, len(full))
		if err != nil {
			t.Fatal(err)
		}
		continuation.Write(page.Data)
		if page.EOF {
			break
		}
		offset = page.NextOffset
	}
	if continuation.String() != full[continuationOffset:] {
		t.Fatal("structured continuation changed bytes")
	}
}

func TestToolOutputGuardMasksOversizedAndSpillsAcrossAllRuntimes(t *testing.T) {
	t.Parallel()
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
	t.Parallel()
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

func TestToolOutputGuardMultiKeyStructuredBudgetAndDeterministicSpill(t *testing.T) {
	t.Parallel()
	workspace := t.TempDir()
	spec := provider.OperationSpec{
		Provider:         "claude",
		WorkingDirectory: workspace,
		ExecutionRunRef:  "run_multikey_structured",
	}
	guard := newToolOutputGuard(spec, t.TempDir())
	defer guard.Close()

	// Eight structured keys each 15 KiB (< 16 KiB single limit, but 120 KiB total > 16 KiB).
	keys := []string{"output", "text", "stdout", "stderr", "snapshot", "tree", "html", "dom"}
	structured := map[string]any{"ok": true}
	for _, key := range keys {
		structured[key] = "HEAD_" + key + "_" + strings.Repeat("x", 15*1024) + "_TAIL_" + key
	}
	rawPayload, err := json.Marshal(map[string]any{
		"content":           []any{map[string]any{"type": "text", "text": "short summary"}},
		"structuredContent": structured,
		"isError":           false,
	})
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}

	masked := guard.MaskResult("ui_exec", rawPayload)
	if bytes.Equal(masked, rawPayload) {
		t.Fatalf("expected multi-key 120 KiB structuredContent to be masked, got unchanged payload")
	}

	var decoded struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		StructuredContent map[string]any `json:"structuredContent"`
	}
	if err := json.Unmarshal(masked, &decoded); err != nil {
		t.Fatalf("unmarshal masked payload: %v", err)
	}
	if decoded.StructuredContent["output_masked"] != true {
		t.Fatalf("expected structuredContent.output_masked=true, got %#v", decoded.StructuredContent["output_masked"])
	}
	spillPath, _ := decoded.StructuredContent["full_output_path"].(string)
	if spillPath == "" {
		t.Fatalf("expected non-empty full_output_path in structuredContent")
	}
	spilledBytes, err := os.ReadFile(spillPath)
	if err != nil {
		t.Fatalf("read spill file %q: %v", spillPath, err)
	}
	for _, key := range keys {
		if !strings.Contains(string(spilledBytes), "HEAD_"+key+"_") || !strings.Contains(string(spilledBytes), "_TAIL_"+key) {
			t.Fatalf("spill file missing untruncated structured key %q", key)
		}
	}

	// Verify kept structured text converges to total budget (16 KiB + one deterministic notice).
	totalMaskedBytes := measureStructuredTextBytes(decoded.StructuredContent)
	if totalMaskedBytes > defaultToolOutputMaxBytes+512 {
		t.Fatalf("masked structuredContent bytes = %d, exceeds budget %d + notice allowance", totalMaskedBytes, defaultToolOutputMaxBytes)
	}
	noticeCount := 0
	for _, key := range keys {
		val, _ := decoded.StructuredContent[key].(string)
		if !utf8.ValidString(val) {
			t.Fatalf("masked structured key %q is not valid UTF-8", key)
		}
		if len(val) >= len(structured[key].(string)) {
			t.Fatalf("structured key %q was not truncated (%d >= %d)", key, len(val), len(structured[key].(string)))
		}
		if strings.Contains(val, "[Output masked by Linger guard:") {
			noticeCount++
		}
	}
	if noticeCount != 1 {
		t.Fatalf("expected exactly one deterministic mask notice on structuredContent, got %d", noticeCount)
	}
	// Deterministic key ordering ensures "dom" (last in structuredTextKeyOrder among the 8 keys) receives the notice.
	if domVal, _ := decoded.StructuredContent["dom"].(string); !strings.Contains(domVal, spillPath) {
		t.Fatalf("expected last deterministic key 'dom' to carry spill path %q, got %q", spillPath, domVal)
	}
}

func TestToolOutputGuardMultiContentItemsBudgetAndShortItemPreservation(t *testing.T) {
	t.Parallel()
	workspace := t.TempDir()
	spec := provider.OperationSpec{
		Provider:         "codex",
		WorkingDirectory: workspace,
		ExecutionRunRef:  "run_multi_content",
	}
	guard := newToolOutputGuard(spec, t.TempDir())
	defer guard.Close()

	// Eight text content items each 15 KiB plus one short item (total > 120 KiB > 16 KiB).
	items := make([]any, 0, 9)
	items = append(items, map[string]any{"type": "text", "text": "SHORT_KEEP"})
	for i := range 8 {
		items = append(items, map[string]any{
			"type": "text",
			"text": "BLOCK_" + strings.Repeat(string(rune('a'+i)), 15*1024),
		})
	}
	rawPayload, err := json.Marshal(map[string]any{
		"content": items,
		"isError": false,
	})
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}

	masked := guard.MaskResult("browser_snapshot", rawPayload)
	var decoded struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if err := json.Unmarshal(masked, &decoded); err != nil {
		t.Fatalf("unmarshal masked: %v", err)
	}
	if len(decoded.Content) != 9 {
		t.Fatalf("content length = %d, want 9", len(decoded.Content))
	}
	if decoded.Content[0].Text != "SHORT_KEEP" {
		t.Fatalf("short content item should stay intact, got %q", decoded.Content[0].Text)
	}
	totalKept := 0
	for i, item := range decoded.Content {
		if !utf8.ValidString(item.Text) {
			t.Fatalf("content[%d] is not valid UTF-8", i)
		}
		totalKept += len(item.Text)
	}
	if totalKept > defaultToolOutputMaxBytes+512 {
		t.Fatalf("masked multi-item content bytes = %d, exceeds budget %d + notice allowance", totalKept, defaultToolOutputMaxBytes)
	}
	lastText := decoded.Content[len(decoded.Content)-1].Text
	if !strings.Contains(lastText, "[Output masked by Linger guard:") || !strings.Contains(lastText, "Full output saved to:") {
		t.Fatalf("expected final text block to carry mask notice and spill path, got %q", lastText)
	}
}

func TestToolOutputGuardCleansUpOrphanSpillOnFallbackPaths(t *testing.T) {
	t.Parallel()
	t.Run("marshal_error_removes_spill_file", func(t *testing.T) {
		workspace := t.TempDir()
		spec := provider.OperationSpec{
			Provider:         "claude",
			WorkingDirectory: workspace,
			ExecutionRunRef:  "run_marshal_fail",
		}
		guard := newToolOutputGuard(spec, t.TempDir())
		defer guard.Close()
		guard.marshalFn = func(any) ([]byte, error) {
			return nil, errors.New("simulated marshal failure")
		}

		rawPayload, _ := json.Marshal(map[string]any{
			"content": []any{map[string]any{"type": "text", "text": strings.Repeat("m", 24*1024)}},
		})
		got := guard.MaskResult("ui_exec", rawPayload)
		if !bytes.Equal(got, rawPayload) {
			t.Fatalf("expected original payload returned on marshal failure")
		}
		entries, err := os.ReadDir(guard.spillDir)
		if err != nil && !os.IsNotExist(err) {
			t.Fatalf("readdir spillDir: %v", err)
		}
		if len(entries) != 0 {
			t.Fatalf("expected zero orphan spill files after marshal failure, found %d", len(entries))
		}
	})

	t.Run("unmodified_fallback_removes_spill_file", func(t *testing.T) {
		workspace := t.TempDir()
		spec := provider.OperationSpec{
			Provider:         "codex",
			WorkingDirectory: workspace,
			ExecutionRunRef:  "run_unmodified_spill",
		}
		guard := newToolOutputGuard(spec, t.TempDir())
		defer guard.Close()

		// Directly verify discardSpillFile removes a newly created spill file when unused.
		spillPath := guard.writeSpillFile("ui_exec", "unused spill body")
		if spillPath == "" {
			t.Fatalf("expected spill file to be created")
		}
		if _, err := os.Stat(spillPath); err != nil {
			t.Fatalf("expected spill file to exist before cleanup: %v", err)
		}
		discardSpillFile(spillPath)
		if _, err := os.Stat(spillPath); !os.IsNotExist(err) {
			t.Fatalf("expected discardSpillFile to remove orphan file %q, stat err=%v", spillPath, err)
		}

		// Also confirm structuredContent with only non-string values never creates spill files.
		nonStringPayload, _ := json.Marshal(map[string]any{
			"structuredContent": map[string]any{"result": map[string]any{"blob": strings.Repeat("x", 32*1024)}},
		})
		got := guard.MaskResult("ui_exec", nonStringPayload)
		if !bytes.Equal(got, nonStringPayload) {
			t.Fatalf("expected non-string structuredContent to pass unchanged")
		}
		entries, err := os.ReadDir(guard.spillDir)
		if err != nil && !os.IsNotExist(err) {
			t.Fatalf("readdir spillDir: %v", err)
		}
		if len(entries) != 0 {
			t.Fatalf("expected zero spill files, found %d", len(entries))
		}
	})
}
