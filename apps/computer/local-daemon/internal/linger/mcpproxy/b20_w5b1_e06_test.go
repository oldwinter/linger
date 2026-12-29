package mcpproxy

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestE06SharedDynamicBudgetAndSpillContinuation(t *testing.T) {
	small := newProxyOutputGuardForContext(t.TempDir(), 8*1024, "small-scope")
	largeDir := t.TempDir()
	large := newProxyOutputGuardForContext(largeDir, 128*1024, "large-scope")
	defer small.close()
	defer large.close()
	if small.maxBytes >= large.maxBytes || large.maxBytes > proxyToolOutputSpillMaxBytes {
		t.Fatalf("budgets small=%d large=%d exceed expected monotonic bounds", small.maxBytes, large.maxBytes)
	}
	original := strings.Repeat("0123456789abcdef", 7680)
	body, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 1,
		"result": map[string]any{"content": []any{map[string]any{"type": "text", "text": original}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, guard := range []*proxyOutputGuard{small, large} {
		masked, changed := guard.maskRPCResponse("e06", body)
		if !changed || len(masked) >= len(body) {
			t.Fatalf("guard budget %d did not spill oversized output", guard.maxBytes)
		}
		entries, err := os.ReadDir(guard.spillDir)
		if err != nil || len(entries) != 1 {
			t.Fatalf("spill entries for budget %d: %d %v", guard.maxBytes, len(entries), err)
		}
		spillID := entries[0].Name()
		var joined bytes.Buffer
		offset := 0
		for {
			page, err := guard.ReadSpill(spillID, offset, guard.maxBytes*2)
			if err != nil {
				t.Fatalf("continuation budget %d at %d: %v", guard.maxBytes, offset, err)
			}
			joined.Write(page.Data)
			offset = page.NextOffset
			if page.EOF {
				if page.TotalBytes != len(original) || !bytes.Equal(joined.Bytes(), []byte(original)) {
					t.Fatalf("continuation mismatch budget %d total=%d got=%d", guard.maxBytes, page.TotalBytes, joined.Len())
				}
				break
			}
		}
		if _, err := guard.ReadSpill("../etc/passwd", 0, 10); err == nil {
			t.Fatal("path traversal spill ID was accepted")
		}
		if _, err := guard.ReadSpill(filepath.Join("/tmp", spillID), 0, 10); err == nil {
			t.Fatal("absolute spill ID was accepted")
		}
		if _, err := guard.ReadSpill("bad\x00.txt", 0, 10); err == nil {
			t.Fatal("control-character spill ID was accepted")
		}
		other := newProxyOutputGuardForContext(guard.spillDir, 8*1024, "other-scope")
		if _, err := other.ReadSpill(spillID, 0, 10); err == nil {
			t.Fatal("cross-scope spill read was accepted")
		}
	}
}

func TestE06SpillSymlinkAndHardCeilingFailClosed(t *testing.T) {
	dir := t.TempDir()
	guard := newProxyOutputGuardForContext(dir, 128*1024, "scope")
	defer guard.close()
	outside := filepath.Join(t.TempDir(), "outside.txt")
	if err := os.WriteFile(outside, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "mcp-001-link.txt")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	RegisterSpillOwner(link, "scope")
	if _, err := guard.ReadSpill(filepath.Base(link), 0, 10); err == nil {
		t.Fatal("symlink spill escaped the operation directory")
	}
	tooLarge := strings.Repeat("x", proxyToolOutputSpillMaxBytes+1024)
	path := guard.writeSpill("large", tooLarge)
	if path == "" {
		t.Fatal("expected bounded spill artifact")
	}
	info, err := os.Stat(path)
	if err != nil || info.Size() != proxyToolOutputSpillMaxBytes {
		t.Fatalf("spill ceiling size=%d err=%v want=%d", info.Size(), err, proxyToolOutputSpillMaxBytes)
	}
}

func TestE06UTF8ContinuationPagesAndCloseOwnerCleanup(t *testing.T) {
	dir := t.TempDir()
	guard := newProxyOutputGuardForContext(dir, 8*1024, "scope")
	original := strings.Repeat("\u4e2d\u6587\u6d4b\u8bd5\U0001f680", 200)
	path := guard.writeSpill("utf8", original)
	if path == "" {
		t.Fatal("expected UTF-8 spill")
	}
	spillID := filepath.Base(path)
	var joined bytes.Buffer
	for offset := 0; ; {
		page, err := guard.ReadSpill(spillID, offset, 5)
		if err != nil {
			t.Fatal(err)
		}
		if !utf8.Valid(page.Data) {
			t.Fatalf("page at %d is not valid UTF-8", offset)
		}
		joined.Write(page.Data)
		if page.EOF {
			break
		}
		offset = page.NextOffset
	}
	if joined.String() != original {
		t.Fatal("UTF-8 continuation changed bytes")
	}
	guard.close()
	if _, err := guard.ReadSpill(spillID, 0, 5); err == nil {
		t.Fatal("closed guard retained spill ownership")
	}
}
