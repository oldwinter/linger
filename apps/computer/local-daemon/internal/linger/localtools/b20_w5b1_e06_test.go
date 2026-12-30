package localtools

import (
	"bytes"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestE06LocalToolsUsesSharedBudgetAndContinuation(t *testing.T) {
	spec := provider.OperationSpec{ContextWindow: 8 * 1024, ExecutionRunRef: "e06-run"}
	guard := newToolOutputGuardWithScope(spec, t.TempDir(), "local-scope")
	defer guard.Close()
	if guard.maxBytes != 8*1024 {
		t.Fatalf("small context budget=%d want=%d", guard.maxBytes, 8*1024)
	}
	original := strings.Repeat("local-tool-output-", 8*1024)
	raw, err := json.Marshal(map[string]any{
		"content": []any{map[string]any{"type": "text", "text": original}},
		"isError": false,
	})
	if err != nil {
		t.Fatal(err)
	}
	masked := guard.MaskResult("browser_snapshot", raw)
	if bytes.Equal(masked, raw) {
		t.Fatal("localtools did not mask oversized output")
	}
	entries, err := os.ReadDir(guard.spillDir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("spill entries=%d err=%v", len(entries), err)
	}
	var joined bytes.Buffer
	offset := 0
	for {
		page, err := guard.ReadSpill(entries[0].Name(), offset, guard.maxBytes*2)
		if err != nil {
			t.Fatalf("read continuation at %d: %v", offset, err)
		}
		joined.Write(page.Data)
		offset = page.NextOffset
		if page.EOF {
			if page.TotalBytes != len(original) || !bytes.Equal(joined.Bytes(), []byte(original)) {
				t.Fatalf("continuation mismatch total=%d got=%d", page.TotalBytes, joined.Len())
			}
			break
		}
	}
	if _, err := guard.ReadSpill("../etc/passwd", 0, 1); err == nil {
		t.Fatal("localtools accepted traversal spill ID")
	}
}
