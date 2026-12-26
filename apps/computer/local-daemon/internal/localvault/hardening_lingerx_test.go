package localvault

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
)

// Additional Unicode-escaped CJK fixtures to keep source strictly English-only.
const (
	cjkLocalModel = "\u672c\u5730\u6a21\u578b" // local model
	cjkRelease    = "\u53d1\u7248"             // release
	cjkInterface  = "\u63a5\u53e3"             // interface / API
	cjkSecurity   = "\u5b89\u5168"             // security
)

// Dimension A (F1): Pure-punctuation and symbol-only queries must return 0 hits
// instead of falling through into metadata-only search and returning unrelated notes.
func TestSearchPurePunctuationAndSpecialQueries(t *testing.T) {
	ctx := context.Background()
	vaultDir := createTestVault(t, true)
	notes := map[string]string{
		"Mixed.md": fmt.Sprintf(
			"---\ntitle: LingerX%s\ntags: [release, api]\n---\n# LingerX%s\n\n"+
				"Supports v0.14.0%s, API%s, C++ runtime, foo-bar flags, and NOT OR AND keywords.\n",
			cjkLocalModel, cjkLocalModel, cjkRelease, cjkInterface,
		),
		"Other.md": "# Other Note\n\nGeneral documentation without symbols.\n",
	}
	for rel, body := range notes {
		if err := os.WriteFile(filepath.Join(vaultDir, rel), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()
	st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir})
	if err != nil {
		t.Fatalf("Mount: %v", err)
	}

	t.Run("mixed_cjk_english_and_operators", func(t *testing.T) {
		positive := []string{
			"LingerX" + cjkLocalModel,
			"v0.14.0" + cjkRelease,
			"API" + cjkInterface,
			"C++",
			"foo-bar",
			`"NOT" OR (AND)`,
			`flags*`,
		}
		for _, q := range positive {
			res, qerr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Query: q}, nil)
			if qerr != nil {
				t.Fatalf("Search(%q) unexpected error: %v", q, qerr)
			}
			if res.TotalHits == 0 || res.Hits[0].RelPath != "Mixed.md" {
				t.Fatalf("Search(%q) want Mixed.md hit, got %+v", q, res.Hits)
			}
		}
	})

	t.Run("symbol_only_queries_return_zero_hits", func(t *testing.T) {
		symbolOnly := []string{`"""`, `***`, `+++`, `()`, `---`, `?!@#$`, "\u3010\u3011\uff0c\u3002"}
		for _, q := range symbolOnly {
			res, qerr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Query: q}, nil)
			if qerr != nil {
				t.Fatalf("Search(%q) unexpected error: %v", q, qerr)
			}
			if res.TotalHits != 0 || len(res.Hits) != 0 {
				t.Fatalf("Search(%q) must return 0 hits for symbol-only query, got %d (%+v)", q, res.TotalHits, res.Hits)
			}
			resTagged, qerr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Query: q, Tags: []string{"release"}}, nil)
			if qerr != nil {
				t.Fatalf("Search(%q + tag) unexpected error: %v", q, qerr)
			}
			if resTagged.TotalHits != 0 {
				t.Fatalf("Search(%q + tag) must return 0 hits for symbol-only query, got %d", q, resTagged.TotalHits)
			}
		}
	})
}

// Dimension A (F2): NFD combining marks (common on macOS) must not split accented words,
// and huge CJK/Latin queries must stay bounded within maxFTSTerms tokens.
func TestTokenizeNFDCombiningMarksAndBoundedLongQueries(t *testing.T) {
	ctx := context.Background()
	vaultDir := createTestVault(t, true)
	nfdNote := "# NFD Note\n\nCandidate re\u0301sume\u0301 reviewed at the cafe\u0301.\n"
	if err := os.WriteFile(filepath.Join(vaultDir, "NFD.md"), []byte(nfdNote), 0o644); err != nil {
		t.Fatal(err)
	}

	svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()
	st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir})
	if err != nil {
		t.Fatal(err)
	}

	t.Run("nfd_combining_marks_match_nfc_and_ascii", func(t *testing.T) {
		for _, q := range []string{"r\u00e9sum\u00e9", "resume", "caf\u00e9", "cafe"} {
			res, qerr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Query: q}, nil)
			if qerr != nil {
				t.Fatalf("Search(%q) error: %v", q, qerr)
			}
			if res.TotalHits != 1 || res.Hits[0].RelPath != "NFD.md" {
				t.Fatalf("Search(%q) failed to match NFD text: got %+v", q, res.Hits)
			}
		}
	})

	t.Run("bounded_long_cjk_phrase_and_rune_prefix_threshold", func(t *testing.T) {
		hugeCJK := strings.Repeat(cjkLocalModel, 500)
		fts := BuildFTSQuery(hugeCJK)
		if len(fts) == 0 {
			t.Fatal("expected non-empty FTS query for long CJK input")
		}
		if gotTokens := len(strings.Fields(fts)); gotTokens > maxFTSTerms+2 {
			t.Fatalf("BuildFTSQuery did not bound contiguous CJK phrase tokens: got %d tokens (len=%d)", gotTokens, len(fts))
		}
		if _, qerr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Query: hugeCJK}, nil); qerr != nil {
			t.Fatalf("Search(hugeCJK) failed: %v", qerr)
		}
		twoRune := BuildFTSQuery("\u00e9\u00e9")
		if strings.HasSuffix(twoRune, "*") {
			t.Fatalf("expected 2-rune Latin word not to get prefix '*', got %q", twoRune)
		}
	})
}

// Dimension A (F3): Frontmatter parsing preserves non-YAML horizontal-rule bodies,
// ignores indented '---' in YAML block scalars, preserves ISO dates for filtering,
// and preserves multi-word scalar aliases.
func TestParseFrontmatterHorizontalRuleBlockScalarDateAndMultiWordAlias(t *testing.T) {
	ctx := context.Background()
	vaultDir := createTestVault(t, true)

	t.Run("horizontal_rule_does_not_drop_body", func(t *testing.T) {
		hrDoc := "---\r\n# Horizontal Rule Heading\r\n\r\nUnique body token hr-sentinel and [[TargetNote]] #hr-tag\r\n---\r\nFooter\r\n"
		parsedHR := ParseMarkdown("HR.md", hrDoc)
		if parsedHR.Title != "Horizontal Rule Heading" {
			t.Fatalf("horizontal-rule doc lost H1 title: got %q", parsedHR.Title)
		}
		if len(parsedHR.Links) != 1 || parsedHR.Links[0].RawTarget != "TargetNote" {
			t.Fatalf("horizontal-rule doc lost wikilink: got %+v", parsedHR.Links)
		}
		if len(parsedHR.Tags) != 1 || parsedHR.Tags[0] != "hr-tag" {
			t.Fatalf("horizontal-rule doc lost tag: got %+v", parsedHR.Tags)
		}
		foundBody := false
		for _, c := range parsedHR.Chunks {
			if strings.Contains(c.RawText, "hr-sentinel") {
				foundBody = true
			}
		}
		if !foundBody {
			t.Fatalf("horizontal-rule doc body between --- lines was dropped: chunks=%+v", parsedHR.Chunks)
		}
	})

	fmDoc := strings.ReplaceAll(`---
title: "API: Release Plan"
date: 2026-12-26
alias: Local Knowledge Base, Second Brain
notes: |
  First section
  ---
  Second section
tags:
  - release/v1
  - ops
url: https://example.com:8443/docs
---
# Body

Body content with details.
`, "\n", "\r\n")

	if err := os.WriteFile(filepath.Join(vaultDir, "Plan.md"), []byte(fmDoc), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vaultDir, "Ref.md"), []byte("# Ref\n\nLinks to [[Local Knowledge Base]].\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()
	st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir})
	if err != nil {
		t.Fatal(err)
	}

	t.Run("iso_date_frontmatter_filter", func(t *testing.T) {
		dateRes, serr := svc.Search(ctx, SearchRequest{
			Vault:       st.VaultID,
			Frontmatter: map[string]string{"date": "2026-12-26"},
		}, nil)
		if serr != nil || dateRes.TotalHits != 1 || dateRes.Hits[0].RelPath != "Plan.md" {
			t.Fatalf("ISO date frontmatter filter failed: hits=%+v err=%v", dateRes.Hits, serr)
		}
	})

	t.Run("indented_dashes_in_yaml_block_scalar", func(t *testing.T) {
		tagRes, serr := svc.Search(ctx, SearchRequest{
			Vault: st.VaultID,
			Tags:  []string{"release/v1", "ops"},
		}, nil)
		if serr != nil || tagRes.TotalHits != 1 || tagRes.Hits[0].RelPath != "Plan.md" {
			t.Fatalf("tags after indented '---' in YAML block scalar were lost: hits=%+v err=%v", tagRes.Hits, serr)
		}
	})

	t.Run("multi_word_scalar_alias_preserved", func(t *testing.T) {
		readRes, rerr := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Wikilink: "[[Local Knowledge Base]]"}, nil)
		if rerr != nil || readRes.RelPath != "Plan.md" {
			t.Fatalf("multi-word scalar alias failed to resolve: res=%+v err=%v", readRes, rerr)
		}
		if readRes.Frontmatter["date"] != "2026-12-26" {
			t.Fatalf("expected clean ISO date string in ReadResponse.Frontmatter, got %#v", readRes.Frontmatter["date"])
		}
	})
}

// Dimension A (F4 & F10): Obsidian table escaped-pipe wikilinks, CommonMark fence state machine,
// multi-backtick inline code, CJK-punctuated inline tags, [[#Heading]] exclusion,
// ReadRequest.Wikilink #Heading anchor, and deterministic link resolution.
func TestObsidianMarkdownSyntaxEdgeCases(t *testing.T) {
	ctx := context.Background()
	vaultDir := createTestVault(t, true)

	targetBody := "# Target Note\n\nIntro line.\n\n## Alpha Section\n\nAlpha body.\n\n## Beta Section\n\nBeta body.\n"
	if err := os.MkdirAll(filepath.Join(vaultDir, "Folder"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vaultDir, "Folder", "Target.md"), []byte(targetBody), 0o644); err != nil {
		t.Fatal(err)
	}

	sourceBody := fmt.Sprintf("# Source Note\n\n"+
		"| Column | Link |\n| --- | --- |\n"+
		"| Table | [[Folder/Target\\|Custom Table Alias]] |\n\n"+
		"Inline triple backtick:\n"+
		"```inline``` followed by #after-inline and [[Folder/Target#Beta Section|Beta]]\n\n"+
		"Double-backtick code span: ``#fake-double [[FakeDouble]]`` and unmatched ` then #after-unmatched\n\n"+
		"CJK punctuation tags: %s\uff0c#%s/%s \uff08#%s\uff09 and self-heading [[#Local Section]].\n\n"+
		"````markdown\n```go\n#not-a-tag-in-nested-fence\n[[NotALinkInNestedFence]]\n```\n````\n\n"+
		"```sh\n```not-a-closing-fence\n#shell-comment-not-tag\n[[NotALinkInShell]]\n```\n\n"+
		"## Local Section\n\nDone.\n",
		cjkLocalModel, cjkTagArchitecture, cjkSecurity, cjkRelease,
	)

	if err := os.WriteFile(filepath.Join(vaultDir, "Source.md"), []byte(sourceBody), 0o644); err != nil {
		t.Fatal(err)
	}

	parsed := ParseMarkdown("Source.md", sourceBody)
	hasTag := func(want string) bool {
		for _, tg := range parsed.Tags {
			if tg == want {
				return true
			}
		}
		return false
	}

	t.Run("inline_code_fences_cjk_tags_and_self_heading_exclusion", func(t *testing.T) {
		for _, want := range []string{
			"after-inline",
			"after-unmatched",
			cjkTagArchitecture + "/" + cjkSecurity,
			cjkRelease,
		} {
			if !hasTag(want) {
				t.Fatalf("expected tag %q in parsed tags %v", want, parsed.Tags)
			}
		}
		for _, forbidden := range []string{
			"fake-double",
			"not-a-tag-in-nested-fence",
			"shell-comment-not-tag",
			"local",
		} {
			if hasTag(forbidden) {
				t.Fatalf("forbidden tag %q leaked into parsed tags %v", forbidden, parsed.Tags)
			}
		}
	})

	svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()
	st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir})
	if err != nil {
		t.Fatal(err)
	}

	t.Run("escaped_pipe_table_wikilink_backlinks", func(t *testing.T) {
		bl, berr := svc.Backlinks(ctx, BacklinksRequest{Vault: st.VaultID, Path: "Folder/Target.md"}, nil)
		if berr != nil {
			t.Fatalf("Backlinks: %v", berr)
		}
		if len(bl.Incoming) != 2 {
			t.Fatalf("expected 2 incoming backlinks (table escaped-pipe + post-inline-code link), got %d: %+v", len(bl.Incoming), bl.Incoming)
		}
		if bl.Incoming[0].Alias != "Custom Table Alias" || bl.Incoming[0].TargetRaw != "Folder/Target" {
			t.Fatalf("escaped-pipe table link parsed wrongly: %+v", bl.Incoming[0])
		}
	})

	t.Run("read_wikilink_heading_anchor", func(t *testing.T) {
		readSec, rerr := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Wikilink: "[[Folder/Target#Beta Section]]"}, nil)
		if rerr != nil {
			t.Fatalf("Read with wikilink heading anchor: %v", rerr)
		}
		if !strings.Contains(readSec.Content, "Beta body.") || strings.Contains(readSec.Content, "Alpha body.") {
			t.Fatalf("expected Read to slice Beta Section only, got L%d-L%d: %q", readSec.StartLine, readSec.EndLine, readSec.Content)
		}
		// Heading lookup must not mistake an inner fence info line (```go) for a closing fence
		// and match commented lines inside code blocks as headings.
		fenceReadNote := "# Top\n\n```sh\n```not-closing\n## Local Section\nfake-code-body\n```\n\n## Local Section\n\nReal section body.\n"
		if err := os.WriteFile(filepath.Join(vaultDir, "FenceRead.md"), []byte(fenceReadNote), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.Reindex(ctx, st.VaultID, false); err != nil {
			t.Fatal(err)
		}
		got, ferr := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Path: "FenceRead.md", Heading: "Local Section"}, nil)
		if ferr != nil {
			t.Fatalf("Read FenceRead heading: %v", ferr)
		}
		if strings.Contains(got.Content, "fake-code-body") || !strings.Contains(got.Content, "Real section body.") {
			t.Fatalf("findHeadingLineRange matched heading inside code fence: %q", got.Content)
		}
	})

	t.Run("deterministic_ambiguous_basename_resolution", func(t *testing.T) {
		for _, rel := range []string{"ZFolder/Shared.md", "AFolder/Shared.md"} {
			full := filepath.Join(vaultDir, filepath.FromSlash(rel))
			if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(full, []byte("# "+rel+"\n"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := svc.Reindex(ctx, st.VaultID, true); err != nil {
			t.Fatal(err)
		}
		readRes, rerr := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Wikilink: "[[Shared]]"}, nil)
		if rerr != nil {
			t.Fatalf("Read [[Shared]]: %v", rerr)
		}
		if readRes.RelPath != "AFolder/Shared.md" {
			t.Fatalf("expected lexicographically first AFolder/Shared.md, got %q", readRes.RelPath)
		}
	})
}

// Dimension B (F5, F6 + Watcher/Atomic-Save/Folder/Unreadable verification):
func TestIncrementalSyncEvictsStaleBinaryAndHandlesAtomicSaveAndWatcherLifecycle(t *testing.T) {
	ctx := context.Background()
	vaultDir := createTestVault(t, true)
	if err := os.MkdirAll(filepath.Join(vaultDir, "Inbox"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(vaultDir, "Projects"), 0o755); err != nil {
		t.Fatal(err)
	}
	ghostPath := filepath.Join(vaultDir, "Ghost.md")
	if err := os.WriteFile(ghostPath, []byte("# Ghost\n\nunique-ghost-sentinel-12345\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	siblingPath := filepath.Join(vaultDir, "Projects", "Active.md")
	if err := os.WriteFile(siblingPath, []byte("# Active\n\ninitial-active-token\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vaultDir, "Huge.md"), bytes.Repeat([]byte("x"), MaxNoteFileBytes+1024), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vaultDir, "BadUTF8.md"), []byte{0xff, 0xfe, 0x00, 0x01}, 0o644); err != nil {
		t.Fatal(err)
	}

	nowMu := sync.Mutex{}
	nowVal := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return nowVal
	}
	advanceClock := func(d time.Duration) {
		nowMu.Lock()
		nowVal = nowVal.Add(d)
		nowMu.Unlock()
	}

	svc, err := NewService(ServiceOptions{
		StateDirectory: t.TempDir(),
		Now:            clock,
		DisableWatcher: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()

	st, err := svc.Mount(ctx, MountRequest{
		RootPath:        vaultDir,
		AccessMode:      AccessAppendInbox,
		WritableSubpath: "Inbox",
	})
	if err != nil {
		t.Fatal(err)
	}
	if st.NoteCount != 2 {
		t.Fatalf("expected 2 valid notes (skipping oversized & binary), got %d", st.NoteCount)
	}

	t.Run("evict_stale_fts_when_note_becomes_binary_or_unreadable", func(t *testing.T) {
		if err := os.WriteFile(ghostPath, []byte{0x00, 0xff, 0xfe, 0x42}, 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.Reindex(ctx, st.VaultID, false); err != nil {
			t.Fatalf("Reindex after Ghost.md turned binary: %v", err)
		}
		ghostRes, serr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Query: "unique-ghost-sentinel-12345"}, nil)
		if serr != nil {
			t.Fatalf("Search ghost sentinel: %v", serr)
		}
		if ghostRes.TotalHits != 0 {
			t.Fatalf("stale FTS5 ghost hit persisted after file became binary: %+v", ghostRes.Hits)
		}

		// On non-root POSIX hosts, making an indexed note unreadable (0000) must not
		// interrupt sibling indexing and must evict stale tokens once mtime/size changes.
		if runtime.GOOS != "windows" && os.Geteuid() != 0 {
			lockedPath := filepath.Join(vaultDir, "Locked.md")
			if err := os.WriteFile(lockedPath, []byte("# Locked\n\nlocked-stale-token-777\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			if _, err := svc.Reindex(ctx, st.VaultID, false); err != nil {
				t.Fatal(err)
			}
			future := time.Now().Add(2 * time.Second)
			if err := os.Chtimes(lockedPath, future, future); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(lockedPath, 0o000); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = os.Chmod(lockedPath, 0o644) }()
			if _, err := svc.Reindex(ctx, st.VaultID, false); err != nil {
				t.Fatalf("Reindex must tolerate unreadable note without aborting: %v", err)
			}
			lockedRes, lerr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Query: "locked-stale-token-777"}, nil)
			if lerr != nil || lockedRes.TotalHits != 0 {
				t.Fatalf("stale hit persisted after note became unreadable: hits=%+v err=%v", lockedRes.Hits, lerr)
			}
		}
	})

	t.Run("append_inbox_does_not_mask_external_atomic_save", func(t *testing.T) {
		advanceClock(5 * time.Second)
		tmpFile := filepath.Join(vaultDir, "Projects", ".Active.md.tmp")
		if err := os.WriteFile(tmpFile, []byte("# Active\n\natomic-saved-token-98765\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(tmpFile, siblingPath); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.AppendInbox(ctx, AppendInboxRequest{
			Vault:        st.VaultID,
			RelativePath: "note.md",
			Content:      "inbox-entry-token",
		}, nil); err != nil {
			t.Fatalf("AppendInbox: %v", err)
		}
		atomicRes, serr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Query: "atomic-saved-token-98765"}, nil)
		if serr != nil {
			t.Fatalf("Search atomic-saved token: %v", serr)
		}
		if atomicRes.TotalHits != 1 || atomicRes.Hits[0].RelPath != "Projects/Active.md" {
			t.Fatalf("AppendInbox masked external atomic save: got %+v", atomicRes.Hits)
		}
		oldRes, serr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Query: "initial-active-token"}, nil)
		if serr != nil || oldRes.TotalHits != 0 {
			t.Fatalf("stale token remained after atomic save: hits=%+v err=%v", oldRes.Hits, serr)
		}
	})

	t.Run("folder_rename_delete_and_watcher_lifecycle", func(t *testing.T) {
		if err := os.Rename(filepath.Join(vaultDir, "Projects"), filepath.Join(vaultDir, "Workspaces")); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.Reindex(ctx, st.VaultID, false); err != nil {
			t.Fatal(err)
		}
		renamedRes, serr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Query: "atomic-saved-token-98765"}, nil)
		if serr != nil || renamedRes.TotalHits != 1 || renamedRes.Hits[0].RelPath != "Workspaces/Active.md" {
			t.Fatalf("folder rename did not update path: hits=%+v err=%v", renamedRes.Hits, serr)
		}
		if err := os.RemoveAll(filepath.Join(vaultDir, "Workspaces")); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.Reindex(ctx, st.VaultID, false); err != nil {
			t.Fatal(err)
		}
		deletedRes, serr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Query: "atomic-saved-token-98765"}, nil)
		if serr != nil || deletedRes.TotalHits != 0 {
			t.Fatalf("folder delete left stale hits: hits=%+v err=%v", deletedRes.Hits, serr)
		}

		var syncCalls atomic.Int32
		w := newDebouncedWatcher(func(_ context.Context) {
			syncCalls.Add(1)
		}, nil)
		var wg sync.WaitGroup
		for i := 0; i < 4; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for j := 0; j < 20; j++ {
					w.MarkActive()
					w.NotifyChanged()
				}
			}()
		}
		wg.Wait()
		deadline := time.Now().Add(2 * time.Second)
		for syncCalls.Load() == 0 && time.Now().Before(deadline) {
			time.Sleep(25 * time.Millisecond)
		}
		w.Stop()
		w.Stop()
		w.NotifyChanged()
		if syncCalls.Load() == 0 {
			t.Fatal("expected debouncedWatcher to fire at least one sync")
		}
	})
}

// Dimension C (F7, F8): Error sanitization (no host absolute path leakage),
// SafeResolveFile rejecting .md directories, ValidateRelativePath segment-trim parity,
// and IntersectAuthorizedVaults failing closed when caller tenant/owner is empty.
func TestSecurityErrorSanitizationDirTargetSegmentBypassAndTenantScope(t *testing.T) {
	ctx := context.Background()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	secretRootName := "HostPrivateSecretDirName99"
	vaultDir := filepath.Join(base, secretRootName)
	if err := os.MkdirAll(filepath.Join(vaultDir, "DirAsNote.md"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(vaultDir, "Inbox"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vaultDir, "Valid.md"), []byte("# Valid\n\nBody.\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	t.Run("safe_resolve_file_rejects_md_directory", func(t *testing.T) {
		if _, _, err := SafeResolveFile(vaultDir, "DirAsNote.md"); err == nil {
			t.Fatal("SafeResolveFile unexpectedly accepted a directory named DirAsNote.md")
		} else {
			assertVaultErrCode(t, err, ErrCodeInvalidPath)
		}
	})

	t.Run("validate_relative_path_blocks_whitespace_padded_sensitive_segments", func(t *testing.T) {
		bypassPaths := []string{
			"foo/ .obsidian/app.json",
			"foo/.git /config",
			"foo/.. /escape.md",
			"foo/ .env",
			"foo/id_rsa.md ",
			"foo/note.md\x00",
		}
		for _, bad := range bypassPaths {
			if _, err := ValidateRelativePath(bad); err == nil {
				t.Fatalf("ValidateRelativePath(%q) unexpectedly succeeded", bad)
			}
		}
	})

	t.Run("validate_mount_root_symlink_loop_sanitized", func(t *testing.T) {
		if runtime.GOOS != "windows" {
			loopA := filepath.Join(base, "HostLoopSecretA")
			loopB := filepath.Join(base, "HostLoopSecretB")
			if err := os.Symlink(loopB, loopA); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(loopA, loopB); err != nil {
				t.Fatal(err)
			}
			_, err := ValidateMountRoot(loopA)
			assertVaultErrCode(t, err, ErrCodeInvalidPath)
			if strings.Contains(err.Error(), base) || strings.Contains(err.Error(), "HostLoopSecret") {
				t.Fatalf("ValidateMountRoot symlink-loop error leaked host path: %q", err.Error())
			}
		}
		// Non-existent path must also never echo the raw host directory path.
		missingPath := filepath.Join(base, "MissingSecretVaultPath42")
		_, err := ValidateMountRoot(missingPath)
		assertVaultErrCode(t, err, ErrCodeInvalidPath)
		if strings.Contains(err.Error(), "MissingSecretVaultPath42") || strings.Contains(err.Error(), base) {
			t.Fatalf("ValidateMountRoot missing-dir error leaked host path: %q", err.Error())
		}
	})

	svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()

	st, err := svc.Mount(ctx, MountRequest{
		RootPath:        vaultDir,
		TenantID:        "tenant-secret",
		OwnerActorID:    "owner-secret",
		AccessMode:      AccessAppendInbox,
		WritableSubpath: "Inbox",
	})
	if err != nil {
		t.Fatal(err)
	}

	t.Run("intersect_authorized_vaults_fail_closed_on_empty_caller_identity", func(t *testing.T) {
		if got := svc.IntersectAuthorizedVaults("", "", []string{st.VaultID}); len(got) != 0 {
			t.Fatalf("empty caller tenant/owner bypassed scoped vault authorization: got %+v", got)
		}
		if got := svc.IntersectAuthorizedVaults("tenant-secret", "", []string{st.VaultID}); len(got) != 0 {
			t.Fatalf("empty caller owner bypassed scoped vault authorization: got %+v", got)
		}
		if got := svc.IntersectAuthorizedVaults("tenant-secret", "owner-secret", []string{st.VaultID}); len(got) != 1 {
			t.Fatalf("matching tenant/owner should be authorized, got %+v", got)
		}
	})

	t.Run("removed_vault_errors_never_leak_host_path", func(t *testing.T) {
		if err := os.RemoveAll(vaultDir); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.Reindex(ctx, st.VaultID, false); err == nil {
			t.Fatal("expected Reindex on removed vault to fail")
		} else if strings.Contains(err.Error(), secretRootName) || strings.Contains(err.Error(), base) {
			t.Fatalf("Reindex error leaked host absolute path: %q", err.Error())
		}
		if _, err := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Path: "Valid.md"}, nil); err == nil {
			t.Fatal("expected Read on removed vault to fail")
		} else if strings.Contains(err.Error(), secretRootName) || strings.Contains(err.Error(), base) {
			t.Fatalf("Read error leaked host absolute path: %q", err.Error())
		}
		if _, err := svc.AppendInbox(ctx, AppendInboxRequest{
			Vault:        st.VaultID,
			RelativePath: "new.md",
			Content:      "hello",
		}, nil); err == nil {
			t.Fatal("expected AppendInbox on removed vault to fail")
		} else if strings.Contains(err.Error(), secretRootName) || strings.Contains(err.Error(), base) {
			t.Fatalf("AppendInbox error leaked host absolute path: %q", err.Error())
		}
	})
}

// Dimension C (F7, F9): HTTP control handler and MCP JSON-RPC contract hardening.
func TestHTTPHandlerAndMCPContractHardening(t *testing.T) {
	ctx := context.Background()
	vaultDir := createTestVault(t, true)
	if err := os.WriteFile(filepath.Join(vaultDir, "Guide.md"), []byte("# Guide\n\nMCP contract test note.\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()
	st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir, TenantID: "t1", OwnerActorID: "u1"})
	if err != nil {
		t.Fatal(err)
	}

	handler := svc.HTTPHandler()

	t.Run("http_nil_body_no_panic", func(t *testing.T) {
		defer func() {
			if r := recover(); r != nil {
				t.Fatalf("HTTPHandler panicked on nil r.Body: %v", r)
			}
		}()
		reqNil := httptest.NewRequest(http.MethodPost, "/vaults/search", nil)
		reqNil.Body = nil
		recNil := httptest.NewRecorder()
		handler.ServeHTTP(recNil, reqNil)
		if recNil.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for nil body search, got %d: %s", recNil.Code, recNil.Body.String())
		}
	})

	t.Run("http_oversized_body_returns_413", func(t *testing.T) {
		bigBody := bytes.NewBufferString(`{"query":"` + strings.Repeat("a", 70<<10) + `"}`)
		reqBig := httptest.NewRequest(http.MethodPost, "/vaults/search", bigBody)
		recBig := httptest.NewRecorder()
		handler.ServeHTTP(recBig, reqBig)
		if recBig.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("expected 413 for oversized HTTP body, got %d: %s", recBig.Code, recBig.Body.String())
		}
	})

	t.Run("http_invalid_json_and_500_sanitization", func(t *testing.T) {
		reqBad := httptest.NewRequest(http.MethodPost, "/vaults/search", strings.NewReader("{bad json"))
		recBad := httptest.NewRecorder()
		handler.ServeHTTP(recBad, reqBad)
		if recBad.Code != http.StatusBadRequest || !strings.Contains(recBad.Body.String(), ErrCodeInvalidInput) {
			t.Fatalf("expected 400 VAULT_INVALID_INPUT for bad JSON, got %d: %s", recBad.Code, recBad.Body.String())
		}

		rec500 := httptest.NewRecorder()
		writeVaultHTTPError(rec500, errors.New("sqlite error at /Users/secret/private.sqlite: disk I/O error"))
		if rec500.Code != http.StatusInternalServerError {
			t.Fatalf("expected 500, got %d", rec500.Code)
		}
		if strings.Contains(rec500.Body.String(), "/Users/secret") || strings.Contains(rec500.Body.String(), "private.sqlite") {
			t.Fatalf("HTTP 500 leaked internal path: %s", rec500.Body.String())
		}
	})

	set, err := mcpproxy.Open(ctx, nil, mcpproxy.OperationIdentity{OperationID: "op-mcp-hardening", ExecutionLeaseID: "lease-h"})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = set.Close() }()
	if err := svc.BindOperation(ctx, "t1", "u1", []string{st.VaultID}, set); err != nil {
		t.Fatal(err)
	}
	var cfg struct {
		Servers map[string]struct {
			URL string `json:"url"`
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal(set.Config(), &cfg); err != nil {
		t.Fatal(err)
	}
	mcpURL := cfg.Servers["vault"].URL

	postMCP := func(body string) (int, map[string]any, string) {
		t.Helper()
		resp, perr := http.Post(mcpURL, "application/json", strings.NewReader(body))
		if perr != nil {
			t.Fatalf("MCP POST failed: %v", perr)
		}
		defer func() { _ = resp.Body.Close() }()
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(resp.Body)
		var parsed map[string]any
		_ = json.Unmarshal(buf.Bytes(), &parsed)
		return resp.StatusCode, parsed, buf.String()
	}

	t.Run("mcp_unknown_field_rejected", func(t *testing.T) {
		code, _, raw := postMCP(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"vault_search","arguments":{"query":"Guide","tag":"secret"}}}`)
		if code != http.StatusOK || !strings.Contains(raw, `"isError":true`) || !strings.Contains(raw, ErrCodeInvalidInput) {
			t.Fatalf("expected MCP unknown field to return VAULT_INVALID_INPUT isError, got status=%d body=%s", code, raw)
		}
	})

	t.Run("mcp_empty_tool_name_invalid_input", func(t *testing.T) {
		code, _, raw := postMCP(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"","arguments":{}}}`)
		if code != http.StatusOK || !strings.Contains(raw, ErrCodeInvalidInput) {
			t.Fatalf("expected empty tool name to return VAULT_INVALID_INPUT, got status=%d body=%s", code, raw)
		}
	})

	t.Run("mcp_null_id_notification_accepted", func(t *testing.T) {
		code, _, raw := postMCP(`{"jsonrpc":"2.0","id":null,"method":"notifications/initialized"}`)
		if code != http.StatusAccepted {
			t.Fatalf("expected 202 Accepted for id:null notification, got status=%d body=%s", code, raw)
		}
	})

	t.Run("mcp_unknown_method_returns_32601", func(t *testing.T) {
		code, parsed, raw := postMCP(`{"jsonrpc":"2.0","id":3,"method":"unknown/method"}`)
		errObj, _ := parsed["error"].(map[string]any)
		if code != http.StatusOK || errObj == nil || errObj["code"] != float64(-32601) {
			t.Fatalf("expected JSON-RPC -32601 for unknown method, got status=%d body=%s", code, raw)
		}
	})

	t.Run("mcp_oversized_body_returns_413", func(t *testing.T) {
		code, _, _ := postMCP(`{"jsonrpc":"2.0","id":4,"method":"ping","params":{"pad":"` + strings.Repeat("a", 1024*1024+100) + `"}}`)
		if code != http.StatusRequestEntityTooLarge {
			t.Fatalf("expected 413 for oversized MCP body, got %d", code)
		}
	})

	t.Run("mcp_internal_error_sanitized", func(t *testing.T) {
		closedSvc, serr := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
		if serr != nil {
			t.Fatal(serr)
		}
		defer func() { _ = closedSvc.Close() }()
		vDir2 := createTestVault(t, true)
		if err := os.WriteFile(filepath.Join(vDir2, "One.md"), []byte("# One\n\nBody.\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		st2, serr := closedSvc.Mount(ctx, MountRequest{RootPath: vDir2, TenantID: "t1", OwnerActorID: "u1"})
		if serr != nil {
			t.Fatal(serr)
		}
		set2, serr := mcpproxy.Open(ctx, nil, mcpproxy.OperationIdentity{OperationID: "op-mcp-err", ExecutionLeaseID: "lease-e"})
		if serr != nil {
			t.Fatal(serr)
		}
		defer func() { _ = set2.Close() }()
		if err := closedSvc.BindOperation(ctx, "t1", "u1", []string{st2.VaultID}, set2); err != nil {
			t.Fatal(err)
		}
		closedSvc.mu.RLock()
		mv2 := closedSvc.vaults[st2.VaultID]
		closedSvc.mu.RUnlock()
		_ = mv2.store.Close()
		var cfg2 struct {
			Servers map[string]struct {
				URL string `json:"url"`
			} `json:"mcpServers"`
		}
		if err := json.Unmarshal(set2.Config(), &cfg2); err != nil {
			t.Fatal(err)
		}
		resp2, perr := http.Post(cfg2.Servers["vault"].URL, "application/json", strings.NewReader(`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"vault_search","arguments":{"query":"One"}}}`))
		if perr != nil {
			t.Fatal(perr)
		}
		defer func() { _ = resp2.Body.Close() }()
		var buf2 bytes.Buffer
		_, _ = buf2.ReadFrom(resp2.Body)
		if !strings.Contains(buf2.String(), "[INTERNAL_ERROR]") || strings.Contains(buf2.String(), "vault store is closed") {
			t.Fatalf("expected non-VaultError MCP tool error to be sanitized as [INTERNAL_ERROR], got %s", buf2.String())
		}
	})
}
