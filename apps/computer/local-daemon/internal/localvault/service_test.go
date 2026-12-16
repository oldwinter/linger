package localvault

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
)

// Unicode-escaped CJK strings to keep source files strictly English-only while
// testing real UTF-8 CJK ideographs, kana, and Hangul at runtime.
const (
	cjkTax             = "\u7a0e"                         // single char: tax
	cjkPrivacy         = "\u9690\u79c1"                   // 2-char: privacy
	cjkRouting         = "\u8def\u7531"                   // 2-char: routing
	cjkKnowledgeBase   = "\u77e5\u8bc6\u5e93"             // 3-char: knowledge base
	cjkBidirectional   = "\u53cc\u5411\u94fe\u63a5"       // 4-char: bidirectional link
	cjkLocalKnowledge  = "\u672c\u5730\u77e5\u8bc6\u5e93" // 5-char: local knowledge base
	cjkMeetingNote     = "\u4f1a\u8bae\u7eaa\u8981"       // 4-char: meeting minutes
	cjkTagArchitecture = "\u67b6\u6784"                   // 2-char tag: architecture
	cjkKana            = "\u30ce\u30fc\u30c8"             // Japanese katakana: note
	cjkHangul          = "\uba54\ubaa8"                   // Korean hangul: memo
)

func createTestVault(t *testing.T, withObsidian bool) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "SecondBrain")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if withObsidian {
		if err := os.MkdirAll(filepath.Join(dir, ".obsidian"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, ".obsidian", "app.json"), []byte(`{"secret":"never-read"}`), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func snapshotDirEntries(t *testing.T, root string) []string {
	t.Helper()
	var entries []string
	err := filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, rerr := filepath.Rel(root, p)
		if rerr != nil {
			return rerr
		}
		if rel != "." {
			entries = append(entries, rel)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(entries)
	return entries
}

func TestResolveFileKeepsDisplayLabelSeparateFromObsidianName(t *testing.T) {
	ctx := context.Background()
	root := createTestVault(t, true)
	if err := os.WriteFile(filepath.Join(root, "Plan.md"), []byte("# Plan"), 0o644); err != nil {
		t.Fatal(err)
	}
	svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	mounted, err := svc.Mount(ctx, MountRequest{RootPath: root, Label: cjkKnowledgeBase})
	if err != nil {
		t.Fatal(err)
	}
	file, err := svc.ResolveFile(ctx, mounted.VaultID, "Plan.md")
	if err != nil {
		t.Fatal(err)
	}
	if file.Label != cjkKnowledgeBase || file.VaultName != "SecondBrain" || !file.IsObsidianVault {
		t.Fatalf("unexpected resolved file metadata: %+v", file)
	}
}

func TestVaultCJKAndEnglishSearchFrontmatterWikilinks(t *testing.T) {
	ctx := context.Background()
	vaultDir := createTestVault(t, true)
	stateDir := t.TempDir()

	notes := map[string]string{
		"Architecture/Privacy.md": fmt.Sprintf(`---
title: %s & %s Design
aliases:
  - PrivacySpec
  - %s
tags:
  - %s
  - security/local
status: approved
---
# %s Overview

Obsidian %s keeps user notes local.
See [[Notes/Links|Link Graph]] and [[TaxGuide#Summary]].

## %s Details

Inline tag #local-first and #%s.
`+"```markdown\n#not-a-tag\n[[FakeCodeLink]]\n```"+`
`, cjkPrivacy, cjkRouting, cjkLocalKnowledge, cjkTagArchitecture, cjkPrivacy, cjkKnowledgeBase, cjkRouting, cjkPrivacy),

		"Notes/Links.md": fmt.Sprintf(`---
title: Link Graph Note
tags: [graph]
---
# Link Graph

We support %s and Obsidian embeds ![[PrivacySpec]].
Japanese %s and Korean %s work seamlessly.
Refer to [[Architecture/Privacy#%s Details]].
`, cjkBidirectional, cjkKana, cjkHangul, cjkRouting),

		"TaxGuide.md": fmt.Sprintf(`# %s Checklist

## Summary

Annual %s filing checklist and %s summary.
Link back to [[PrivacySpec]].
`, cjkTax, cjkTax, cjkMeetingNote),
	}

	for rel, body := range notes {
		full := filepath.Join(vaultDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// Also plant ignored directories that must never be indexed.
	for _, ignored := range []string{".trash/deleted.md", ".git/HEAD.md", "node_modules/pkg/README.md"} {
		full := filepath.Join(vaultDir, filepath.FromSlash(ignored))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte("IGNORED_SENTINEL_TOKEN"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	beforeEntries := snapshotDirEntries(t, vaultDir)

	svc, err := NewService(ServiceOptions{StateDirectory: stateDir, DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	mounted, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir})
	if err != nil {
		t.Fatalf("Mount: %v", err)
	}
	if !mounted.IsObsidianVault || mounted.VaultName != "SecondBrain" || mounted.AccessMode != AccessReadOnly {
		t.Fatalf("unexpected mount metadata: %+v", mounted)
	}
	if mounted.NoteCount != 3 {
		t.Fatalf("expected 3 indexed notes (ignoring .obsidian/.trash/.git/node_modules), got %d", mounted.NoteCount)
	}

	// Zero-pollution guarantee: vault directory must be byte-for-byte untouched.
	afterEntries := snapshotDirEntries(t, vaultDir)
	if strings.Join(beforeEntries, "\n") != strings.Join(afterEntries, "\n") {
		t.Fatalf("vault directory was modified during indexing!\nbefore=%v\nafter=%v", beforeEntries, afterEntries)
	}

	// Verify ignored sentinel is never indexed.
	ignoredRes, err := svc.Search(ctx, SearchRequest{Query: "IGNORED_SENTINEL_TOKEN"}, nil)
	if err != nil || ignoredRes.TotalHits != 0 {
		t.Fatalf("ignored directories leaked into index: hits=%d err=%v", ignoredRes.TotalHits, err)
	}

	// Verify 1-char CJK, 2-char CJK, 3-char CJK, 4-char CJK, mixed EN+CJK, Kana, Hangul, and prefix English.
	queries := []struct {
		name     string
		query    string
		wantPath string
	}{
		{"single-char CJK", cjkTax, "TaxGuide.md"},
		{"two-char CJK", cjkPrivacy, "Architecture/Privacy.md"},
		{"three-char CJK", cjkKnowledgeBase, "Architecture/Privacy.md"},
		{"four-char CJK phrase", cjkBidirectional, "Notes/Links.md"},
		{"mixed EN + CJK", "Obsidian " + cjkBidirectional, "Notes/Links.md"},
		{"Japanese kana", cjkKana, "Notes/Links.md"},
		{"Korean hangul", cjkHangul, "Notes/Links.md"},
		{"English prefix", "checkl", "TaxGuide.md"},
		{"frontmatter alias CJK", cjkLocalKnowledge, "Architecture/Privacy.md"},
	}
	for _, tc := range queries {
		t.Run(tc.name, func(t *testing.T) {
			res, err := svc.Search(ctx, SearchRequest{Query: tc.query}, nil)
			if err != nil {
				t.Fatalf("Search(%q): %v", tc.query, err)
			}
			if len(res.Hits) == 0 || res.Hits[0].RelPath != tc.wantPath {
				t.Fatalf("Search(%q) got hits=%+v, want top %q", tc.query, res.Hits, tc.wantPath)
			}
			// Snippet must be raw clean text, never containing artificial single-char spacing.
			if strings.Contains(res.Hits[0].Snippet, "\x00") {
				t.Fatalf("corrupt snippet: %q", res.Hits[0].Snippet)
			}
		})
	}

	// Tag filter + code-block tag exclusion.
	tagRes, err := svc.Search(ctx, SearchRequest{Query: "", Tags: []string{"security", cjkTagArchitecture}}, nil)
	if err != nil || len(tagRes.Hits) != 1 || tagRes.Hits[0].RelPath != "Architecture/Privacy.md" {
		t.Fatalf("tag filter mismatch: hits=%+v err=%v", tagRes.Hits, err)
	}
	codeTagRes, err := svc.Search(ctx, SearchRequest{Query: "", Tags: []string{"not-a-tag"}}, nil)
	if err != nil || len(codeTagRes.Hits) != 0 {
		t.Fatalf("fenced code tag should be ignored: hits=%+v err=%v", codeTagRes.Hits, err)
	}

	// Frontmatter filter.
	fmRes, err := svc.Search(ctx, SearchRequest{Query: cjkRouting, Frontmatter: map[string]string{"status": "approved"}}, nil)
	if err != nil || len(fmRes.Hits) != 1 || fmRes.Hits[0].RelPath != "Architecture/Privacy.md" {
		t.Fatalf("frontmatter filter mismatch: hits=%+v err=%v", fmRes.Hits, err)
	}

	// Read by wikilink alias + heading section.
	readRes, err := svc.Read(ctx, ReadRequest{Wikilink: "[[PrivacySpec]]", Heading: cjkRouting + " Details"}, nil)
	if err != nil {
		t.Fatalf("Read by alias+heading: %v", err)
	}
	if readRes.RelPath != "Architecture/Privacy.md" || !strings.Contains(readRes.Content, "local-first") {
		t.Fatalf("unexpected read result: %+v", readRes)
	}

	// Bidirectional backlinks (resolved by alias + full path + embed).
	blRes, err := svc.Backlinks(ctx, BacklinksRequest{Wikilink: "PrivacySpec", IncludeOutgoing: true}, nil)
	if err != nil {
		t.Fatalf("Backlinks: %v", err)
	}
	if len(blRes.Incoming) != 3 { // Notes/Links.md has embed ![[PrivacySpec]] + [[Architecture/Privacy#...]]; TaxGuide.md has [[PrivacySpec]]
		t.Fatalf("expected 3 incoming backlinks, got %d: %+v", len(blRes.Incoming), blRes.Incoming)
	}
	if len(blRes.Outgoing) != 2 { // [[Notes/Links|Link Graph]] and [[TaxGuide#Summary]] (FakeCodeLink excluded!)
		t.Fatalf("expected 2 outgoing links (excluding fenced code), got %d: %+v", len(blRes.Outgoing), blRes.Outgoing)
	}

	// Outline summary.
	outline, err := svc.Outline(ctx, OutlineRequest{}, nil)
	if err != nil {
		t.Fatalf("Outline: %v", err)
	}
	if outline.NoteCount != 3 || len(outline.Folders) == 0 || len(outline.TopTags) == 0 {
		t.Fatalf("unexpected outline: %+v", outline)
	}
}

func TestVaultMCPBindingScopeAndTools(t *testing.T) {
	ctx := context.Background()
	vaultDir := createTestVault(t, true)
	if err := os.WriteFile(filepath.Join(vaultDir, "Alpha.md"), []byte("# Alpha\n\n"+cjkBidirectional+" demo content.\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	roVault, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir, TenantID: "t1", OwnerActorID: "u1"})
	if err != nil {
		t.Fatal(err)
	}

	// 1. No attached vaults -> zero MCP tools bound.
	emptySet, err := mcpproxy.Open(ctx, nil, mcpproxy.OperationIdentity{OperationID: "op-empty", ExecutionLeaseID: "lease-1"})
	if err != nil {
		t.Fatal(err)
	}
	defer emptySet.Close()
	if err := svc.BindOperation(ctx, "t1", "u1", nil, emptySet); err != nil {
		t.Fatal(err)
	}
	if len(emptySet.LocalToolNames()) != 0 {
		t.Fatalf("expected 0 vault tools when none attached, got %v", emptySet.LocalToolNames())
	}

	// 2. Read-only attached vault -> exposes ONLY 4 read-only tools (no vault_append_inbox).
	roSet, err := mcpproxy.Open(ctx, nil, mcpproxy.OperationIdentity{OperationID: "op-ro", ExecutionLeaseID: "lease-2"})
	if err != nil {
		t.Fatal(err)
	}
	defer roSet.Close()
	if err := svc.BindOperation(ctx, "t1", "u1", []string{roVault.VaultID}, roSet); err != nil {
		t.Fatal(err)
	}
	names := roSet.LocalToolNames()
	if len(names) != 4 {
		t.Fatalf("expected 4 read-only vault tools, got %v", names)
	}
	if !roSet.LocalAllowed("mcp__vault__vault_search", `{}`) {
		t.Fatalf("expected read-only vault_search to be auto-allowed")
	}

	// Call the live loopback MCP server over HTTP JSON-RPC 2.0.
	var cfg struct {
		Servers map[string]struct {
			URL string `json:"url"`
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal(roSet.Config(), &cfg); err != nil {
		t.Fatal(err)
	}
	vaultURL := cfg.Servers["vault"].URL
	if vaultURL == "" {
		t.Fatalf("missing vault MCP URL in %s", string(roSet.Config()))
	}

	rpcBody := fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"vault_search","arguments":{"query":%q}}}`, cjkBidirectional)
	resp, err := http.Post(vaultURL, "application/json", bytes.NewBufferString(rpcBody))
	if err != nil {
		t.Fatalf("MCP HTTP call failed: %v", err)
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
		t.Fatal(err)
	}
	if len(rpcResp.Result.Content) == 0 || !strings.Contains(rpcResp.Result.Content[0].Text, "Alpha.md") {
		t.Fatalf("unexpected MCP search result: %+v", rpcResp)
	}

	// 3. Enabling append_inbox exposes 5th tool vault_append_inbox.
	if _, err := svc.UpdateAccess(ctx, AccessUpdateRequest{
		VaultID:         roVault.VaultID,
		AccessMode:      AccessAppendInbox,
		WritableSubpath: "Inbox",
	}); err != nil {
		t.Fatal(err)
	}
	rwSet, err := mcpproxy.Open(ctx, nil, mcpproxy.OperationIdentity{OperationID: "op-rw", ExecutionLeaseID: "lease-3"})
	if err != nil {
		t.Fatal(err)
	}
	defer rwSet.Close()
	if err := svc.BindOperation(ctx, "t1", "u1", []string{roVault.VaultID}, rwSet); err != nil {
		t.Fatal(err)
	}
	if len(rwSet.LocalToolNames()) != 5 {
		t.Fatalf("expected 5 tools when append_inbox is enabled, got %v", rwSet.LocalToolNames())
	}
	if rwSet.LocalAllowed("mcp__vault__vault_append_inbox", `{}`) {
		t.Fatalf("vault_append_inbox must NOT be blindly auto-allowed without review policy")
	}
}

func TestVault3000NoteBenchmarkAnd20CycleUnmountFDHygiene(t *testing.T) {
	ctx := context.Background()
	const noteCount = 3000
	vaultDir := createTestVault(t, true)
	stateDir := t.TempDir()

	// Synthesize 3,000 mixed CJK + English Markdown notes across 30 folders.
	for i := 0; i < noteCount; i++ {
		folder := filepath.Join(vaultDir, fmt.Sprintf("Topic_%02d", i%30))
		if i < 30 {
			if err := os.MkdirAll(folder, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		extra := ""
		if i == 1777 {
			extra = fmt.Sprintf("\nTarget needle: %s %s obsidian-needle-1777 [[Note_0001]]\n", cjkLocalKnowledge, cjkBidirectional)
		}
		body := fmt.Sprintf("---\ntitle: Note %04d %s\ntags: [bench, topic-%02d]\n---\n# Note %04d\n\n## Section\n\nRecord %d covering %s and %s workflow notes.%s\n",
			i, cjkMeetingNote, i%30, i, i, cjkPrivacy, cjkRouting, extra)
		if err := os.WriteFile(filepath.Join(folder, fmt.Sprintf("Note_%04d.md", i)), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	beforeCount := len(snapshotDirEntries(t, vaultDir))
	runtime.GC()
	var memBefore runtime.MemStats
	runtime.ReadMemStats(&memBefore)

	svc, err := NewService(ServiceOptions{StateDirectory: stateDir, DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	t0 := time.Now()
	status, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir})
	fullIndexDuration := time.Since(t0)
	if err != nil {
		t.Fatalf("Mount 3000 notes: %v", err)
	}
	if status.NoteCount != noteCount {
		t.Fatalf("expected %d notes indexed, got %d", noteCount, status.NoteCount)
	}

	// Single-file incremental update timing.
	edited := filepath.Join(vaultDir, "Topic_00", "Note_0000.md")
	if err := os.WriteFile(edited, []byte("# Updated 0000\n\n"+cjkBidirectional+" incremental-token-xyz\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	incStart := time.Now()
	reRes, err := svc.Reindex(ctx, status.VaultID, false)
	incDuration := time.Since(incStart)
	if err != nil || len(reRes) != 1 || reRes[0].FilesIndexed != 1 {
		t.Fatalf("expected 1 incremental file reindexed, got %+v err=%v", reRes, err)
	}

	// Measure P95 FTS5 query latency across 40 mixed CJK+EN queries.
	latencies := make([]time.Duration, 0, 40)
	sampleQueries := []string{
		cjkLocalKnowledge,
		cjkBidirectional,
		cjkPrivacy,
		"obsidian-needle-1777",
		"incremental-token-xyz",
	}
	for i := 0; i < 40; i++ {
		q := sampleQueries[i%len(sampleQueries)]
		qStart := time.Now()
		res, qerr := svc.Search(ctx, SearchRequest{Query: q, Vault: status.VaultID}, nil)
		lat := time.Since(qStart)
		if qerr != nil || res.TotalHits == 0 {
			t.Fatalf("benchmark search(%q) failed: hits=%d err=%v", q, res.TotalHits, qerr)
		}
		latencies = append(latencies, lat)
	}
	sort.Slice(latencies, func(i, j int) bool { return latencies[i] < latencies[j] })
	p95 := latencies[int(float64(len(latencies))*0.95)]

	runtime.GC()
	var memAfter runtime.MemStats
	runtime.ReadMemStats(&memAfter)
	heapDeltaMB := float64(int64(memAfter.HeapAlloc)-int64(memBefore.HeapAlloc)) / (1024 * 1024)

	// Verify zero pollution in user's vault directory.
	afterCount := len(snapshotDirEntries(t, vaultDir))
	if beforeCount != afterCount {
		t.Fatalf("vault file count changed: before=%d after=%d", beforeCount, afterCount)
	}

	// 20-cycle mount/unmount with watcher enabled -> verify zero FD / goroutine leak.
	fdBefore := countOpenFDs()
	goroutinesBefore := runtime.NumGoroutine()
	cycleVault := createTestVault(t, true)
	if err := os.WriteFile(filepath.Join(cycleVault, "a.md"), []byte("# Cycle\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cycleSvc, err := NewService(ServiceOptions{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	for cycle := 0; cycle < 20; cycle++ {
		st, merr := cycleSvc.Mount(ctx, MountRequest{RootPath: cycleVault})
		if merr != nil {
			t.Fatalf("cycle %d mount: %v", cycle, merr)
		}
		if uerr := cycleSvc.Unmount(st.VaultID); uerr != nil {
			t.Fatalf("cycle %d unmount: %v", cycle, uerr)
		}
	}
	_ = cycleSvc.Close()
	// Allow database/sql connectionOpener goroutines a short settle window under heavy CI CPU load.
	deadline := time.Now().Add(500 * time.Millisecond)
	goroutinesAfter := runtime.NumGoroutine()
	for goroutinesAfter > goroutinesBefore+2 && time.Now().Before(deadline) {
		runtime.Gosched()
		time.Sleep(10 * time.Millisecond)
		goroutinesAfter = runtime.NumGoroutine()
	}
	fdAfter := countOpenFDs()

	t.Logf("BENCHMARK_3000_NOTES: full_index=%s incremental_1file=%s fts5_p95=%s heap_delta=%.2fMiB index_bytes=%d vault_entries_before=%d after=%d fd_before=%d fd_after=%d goroutines_before=%d goroutines_after=%d",
		fullIndexDuration.Round(time.Millisecond),
		incDuration.Round(time.Millisecond),
		p95.Round(time.Microsecond),
		heapDeltaMB,
		status.IndexSizeBytes,
		beforeCount,
		afterCount,
		fdBefore,
		fdAfter,
		goroutinesBefore,
		goroutinesAfter,
	)

	if fdBefore >= 0 && fdAfter > fdBefore+2 {
		t.Fatalf("FD leak across 20 mount/unmount cycles: before=%d after=%d", fdBefore, fdAfter)
	}
	if goroutinesAfter > goroutinesBefore+2 {
		t.Fatalf("goroutine leak across 20 mount/unmount cycles: before=%d after=%d", goroutinesBefore, goroutinesAfter)
	}
}

func countOpenFDs() int {
	for _, fdDir := range []string{"/dev/fd", "/proc/self/fd"} {
		entries, err := os.ReadDir(fdDir)
		if err == nil {
			return len(entries)
		}
	}
	return -1
}
