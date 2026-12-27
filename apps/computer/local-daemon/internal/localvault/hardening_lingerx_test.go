package localvault

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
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
		code2, _, raw2 := postMCP(`{"jsonrpc":"2.0","method":"notifications/initialized"}`)
		if code2 != http.StatusAccepted {
			t.Fatalf("expected 202 Accepted for omitted-id notification, got status=%d body=%s", code2, raw2)
		}
	})

	t.Run("mcp_explicit_null_id_requests_dispatched_and_cache_control_no_store", func(t *testing.T) {
		// P2-1: Explicit "id": null on regular JSON-RPC requests must dispatch normally and echo "id": null.
		respList, err := http.Post(mcpURL, "application/json", strings.NewReader(`{"jsonrpc":"2.0","id":null,"method":"tools/list"}`))
		if err != nil {
			t.Fatalf("MCP tools/list id:null failed: %v", err)
		}
		defer func() { _ = respList.Body.Close() }()
		if gotCC := respList.Header.Get("Cache-Control"); gotCC != "no-store" {
			t.Fatalf("expected Cache-Control: no-store on MCP 200, got %q", gotCC)
		}
		var listBuf bytes.Buffer
		_, _ = listBuf.ReadFrom(respList.Body)
		if respList.StatusCode != http.StatusOK || !strings.Contains(listBuf.String(), `"id":null`) || !strings.Contains(listBuf.String(), `"vault_search"`) {
			t.Fatalf("expected 200 JSON-RPC tools/list response echoing id:null, got status=%d body=%s", respList.StatusCode, listBuf.String())
		}

		// P2-1: Explicit "id": null on unknown method returns -32601 JSON-RPC error echoing "id": null.
		codeErr, parsedErr, rawErr := postMCP(`{"jsonrpc":"2.0","id":null,"method":"unknown/null-id"}`)
		errObj, _ := parsedErr["error"].(map[string]any)
		if codeErr != http.StatusOK || errObj == nil || errObj["code"] != float64(-32601) || !strings.Contains(rawErr, `"id":null`) {
			t.Fatalf("expected JSON-RPC -32601 echoing id:null, got status=%d body=%s", codeErr, rawErr)
		}

		// P3-5: Verify Cache-Control: no-store across MCP error and notification HTTP statuses (202, 400, 403, 405, 413).
		checkNoStore := func(name string, req *http.Request, wantStatus int) {
			t.Helper()
			r, rerr := http.DefaultClient.Do(req)
			if rerr != nil {
				t.Fatalf("%s request failed: %v", name, rerr)
			}
			defer func() { _ = r.Body.Close() }()
			if r.StatusCode != wantStatus {
				t.Fatalf("%s: expected status %d, got %d", name, wantStatus, r.StatusCode)
			}
			if got := r.Header.Get("Cache-Control"); got != "no-store" {
				t.Fatalf("%s: expected Cache-Control: no-store, got %q", name, got)
			}
		}
		req202, _ := http.NewRequest(http.MethodPost, mcpURL, strings.NewReader(`{"jsonrpc":"2.0","method":"notifications/initialized"}`))
		checkNoStore("202_notify", req202, http.StatusAccepted)
		req400, _ := http.NewRequest(http.MethodPost, mcpURL, strings.NewReader(`{not-json`))
		checkNoStore("400_bad_json", req400, http.StatusBadRequest)
		req403, _ := http.NewRequest(http.MethodPost, mcpURL, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
		req403.Header.Set("Origin", "https://evil.example")
		checkNoStore("403_origin", req403, http.StatusForbidden)
		req405, _ := http.NewRequest(http.MethodGet, mcpURL, nil)
		checkNoStore("405_get", req405, http.StatusMethodNotAllowed)
		req413, _ := http.NewRequest(http.MethodPost, mcpURL, strings.NewReader(`{"jsonrpc":"2.0","id":9,"method":"ping","params":{"p":"`+strings.Repeat("x", 1024*1024+32)+`"}}`))
		checkNoStore("413_too_large", req413, http.StatusRequestEntityTooLarge)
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

// Round 2 (P2-2): CommonMark section 4.5 4-space / tab fence indentation rules in both
// ParseMarkdown and Service.Read (findHeadingLineRange).
func TestCommonMarkFourSpaceFenceIndentation(t *testing.T) {
	ctx := context.Background()
	vaultDir := createTestVault(t, true)

	// Probe (a): 4-space indented closing fence inside a real fenced block must NOT close it.
	insideFence := "# Doc A\n\n```markdown\n    ```\n#fake-inside-tag [[FakeInsideLink]]\n## Target Heading\nfake-inside-body\n```\n\n## Target Heading\n\nreal-after-fence-body #real-after-tag\n"
	// Probe (b): Standalone 4-space or tab indented ``` outside any fence must NOT open a fence to EOF.
	standaloneIndented := "# Doc B\n\n    ```\n    indented code example\n\n\t```\n\n## Visible Heading\n\nVisible content #visible-tag and [[Doc A]].\n"

	if err := os.WriteFile(filepath.Join(vaultDir, "DocA.md"), []byte(insideFence), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vaultDir, "DocB.md"), []byte(standaloneIndented), 0o644); err != nil {
		t.Fatal(err)
	}

	parsedA := ParseMarkdown("DocA.md", insideFence)
	for _, tg := range parsedA.Tags {
		if tg == "fake-inside-tag" {
			t.Fatalf("4-space fence prematurely closed fenced block, leaked tag: %v", parsedA.Tags)
		}
	}
	if len(parsedA.Links) != 0 {
		t.Fatalf("4-space fence prematurely closed fenced block, leaked links: %+v", parsedA.Links)
	}

	parsedB := ParseMarkdown("DocB.md", standaloneIndented)
	hasVisible := false
	for _, tg := range parsedB.Tags {
		if tg == "visible-tag" {
			hasVisible = true
		}
	}
	if !hasVisible || len(parsedB.Links) != 1 || parsedB.Links[0].RawTarget != "Doc A" {
		t.Fatalf("standalone 4-space/tab ``` hid subsequent tags/links: tags=%v links=%+v", parsedB.Tags, parsedB.Links)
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

	// Verify findHeadingLineRange in Service.Read applies the same CommonMark 4-space rule.
	readA, err := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Path: "DocA.md", Heading: "Target Heading"}, nil)
	if err != nil {
		t.Fatalf("Read DocA heading: %v", err)
	}
	if strings.Contains(readA.Content, "fake-inside-body") || !strings.Contains(readA.Content, "real-after-fence-body") {
		t.Fatalf("findHeadingLineRange prematurely closed fence on 4-space line: %q", readA.Content)
	}

	readB, err := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Path: "DocB.md", Heading: "Visible Heading"}, nil)
	if err != nil {
		t.Fatalf("Read DocB heading: %v", err)
	}
	if !strings.Contains(readB.Content, "Visible content") || readB.StartLine == 1 {
		t.Fatalf("findHeadingLineRange hid heading after 4-space/tab ```: L%d-L%d %q", readB.StartLine, readB.EndLine, readB.Content)
	}
}

// Round 2 (P2-3): UpdateAccess must roll back in-memory state and return a sanitized VaultError
// with zero host path leakage when registry persistence fails, and exported Service methods
// must sanitize raw OS/SQLite errors.
func TestUpdateAccessRollbackAndServiceErrorSanitization(t *testing.T) {
	ctx := context.Background()
	vaultDir := createTestVault(t, true)
	if err := os.MkdirAll(filepath.Join(vaultDir, "Inbox"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vaultDir, "Note.md"), []byte("# Note\n\nBody.\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	secretStateParent := filepath.Join(t.TempDir(), "HostSecretStateDir77")
	svc, err := NewService(ServiceOptions{StateDirectory: secretStateParent, DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()

	st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir, Label: "OriginalLabel"})
	if err != nil {
		t.Fatal(err)
	}

	// Invalid label must NOT partially mutate AccessMode or WritableSubpath.
	if _, err := svc.UpdateAccess(ctx, AccessUpdateRequest{
		VaultID:         st.VaultID,
		AccessMode:      AccessAppendInbox,
		WritableSubpath: "Inbox",
		Label:           "bad\nlabel",
	}); err == nil {
		t.Fatal("expected invalid label to fail")
	}
	afterBadLabel, err := svc.Status(ctx, st.VaultID, false)
	if err != nil {
		t.Fatal(err)
	}
	if afterBadLabel.AccessMode != AccessReadOnly || afterBadLabel.WritableSubpath != "" || afterBadLabel.Label != "OriginalLabel" {
		t.Fatalf("failed UpdateAccess label validation mutated in-memory state: %+v", afterBadLabel)
	}

	// On non-root POSIX hosts, make stateDir/local-vaults read-only (0500) so saveRegistryLocked fails.
	if runtime.GOOS != "windows" && os.Geteuid() != 0 {
		regDir := filepath.Join(secretStateParent, "local-vaults")
		if err := os.Chmod(regDir, 0o500); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.Chmod(regDir, 0o700) }()

		var logBuf bytes.Buffer
		prevLogger := slog.Default()
		slog.SetDefault(slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug})))
		defer slog.SetDefault(prevLogger)

		_, uerr := svc.UpdateAccess(ctx, AccessUpdateRequest{
			VaultID:         st.VaultID,
			AccessMode:      AccessAppendInbox,
			WritableSubpath: "Inbox",
			Label:           "ShouldRollback",
		})
		assertVaultErrCode(t, uerr, ErrCodeInternal)
		if strings.Contains(uerr.Error(), secretStateParent) || strings.Contains(uerr.Error(), "HostSecretStateDir77") || strings.Contains(uerr.Error(), "registry.json") {
			t.Fatalf("UpdateAccess error leaked host state directory path: %q", uerr.Error())
		}
		// P3-4: Emitted slog.Warn records must also never leak host state directory paths.
		logText := logBuf.String()
		if !strings.Contains(logText, "localvault.save_registry_failed") {
			t.Fatalf("expected save_registry_failed warning log, got %q", logText)
		}
		if strings.Contains(logText, secretStateParent) || strings.Contains(logText, "HostSecretStateDir77") || strings.Contains(logText, "registry.json") {
			t.Fatalf("slog.Warn leaked host state directory path: %q", logText)
		}

		// In-memory record must be rolled back completely to read_only / OriginalLabel.
		rolledBack, serr := svc.Status(ctx, st.VaultID, false)
		if serr != nil {
			t.Fatal(serr)
		}
		if rolledBack.AccessMode != AccessReadOnly || rolledBack.WritableSubpath != "" || rolledBack.Label != "OriginalLabel" {
			t.Fatalf("UpdateAccess did not roll back in-memory state on persistence failure: %+v", rolledBack)
		}
	}

	// Exported Service methods (Search/Outline/Backlinks) must return sanitized VaultError on closed store.
	svc.mu.RLock()
	mv := svc.vaults[st.VaultID]
	svc.mu.RUnlock()
	_ = mv.store.Close()

	if _, serr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Query: "Body"}, nil); serr == nil {
		t.Fatal("expected Search on closed store to fail")
	} else {
		assertVaultErrCode(t, serr, ErrCodeInternal)
	}
	if _, oerr := svc.Outline(ctx, OutlineRequest{Vault: st.VaultID}, nil); oerr == nil {
		t.Fatal("expected Outline on closed store to fail")
	} else {
		assertVaultErrCode(t, oerr, ErrCodeInternal)
	}
	if _, berr := svc.Backlinks(ctx, BacklinksRequest{Vault: st.VaultID, Path: "Note.md"}, nil); berr == nil {
		t.Fatal("expected Backlinks on closed store to fail")
	} else {
		assertVaultErrCode(t, berr, ErrCodeInternal)
	}
}

// Round 2 (P2-4): Inline tag extraction excludes Markdown link destinations [Jump](#section),
// URL fragments https://a/#frag, HTML entities &#x1f600;, punctuation-only #- / #/,
// and supports fullwidth CJK closing/exclamation/question/quote punctuation boundaries.
func TestInlineTagLinkDestinationPunctuationAndFullwidthBoundaries(t *testing.T) {
	doc := strings.Join([]string{
		"# Tag Edge Cases",
		"Link anchor [Jump](#section) and nested [Doc](https://example.com/a_(b)#nested-frag) #after-link",
		"Bare URL https://a/#frag and entity &#x1f600; and escaped \\#not-escaped",
		"Punctuation-only #- and #/ and #--- and #/// must be ignored.",
		"\u5b8c\u6210\uff01#tag-bang \uff08\u8bf4\u660e\uff09#tag-paren \u300c\u6807\u9898\u300d#tag-quote \u300a\u4e66\u300b#tag-book \u7591\u95ee\uff1f#tag-q",
	}, "\n")

	parsed := ParseMarkdown("Tags.md", doc)
	gotSet := map[string]bool{}
	for _, tg := range parsed.Tags {
		gotSet[tg] = true
	}

	wantTags := []string{"after-link", "tag-bang", "tag-paren", "tag-quote", "tag-book", "tag-q"}
	for _, want := range wantTags {
		if !gotSet[want] {
			t.Fatalf("expected tag %q in parsed tags %v", want, parsed.Tags)
		}
	}
	forbiddenTags := []string{"section", "nested-frag", "frag", "x1f600", "not-escaped", "-", "/", "---", "///"}
	for _, bad := range forbiddenTags {
		if gotSet[bad] {
			t.Fatalf("forbidden false tag %q extracted into %v", bad, parsed.Tags)
		}
	}
}

// Round 2 (P3-1 & P3-2): Frontmatter sub-second RFC3339Nano timestamps, recursive nested map
// sanitization, deterministic case-variant key iteration, and deduplicated aliases.
func TestFrontmatterSubSecondNestedMapAndDeterministicKeys(t *testing.T) {
	doc := `---
Title: Upper Title
title: Lower Title
updated: 2026-12-26T10:20:30.789Z
alias: Shared Name, Second Name
aliases:
  - shared name
  - Third Name
meta:
  created: 2026-12-26
  modified: 2026-12-26T10:20:30.789Z
  Author: Alice
---
# Body Heading

Text.
`
	first := ParseMarkdown("Det.md", doc)
	if first.Frontmatter["updated"] != "2026-12-26T10:20:30.789Z" {
		t.Fatalf("expected RFC3339Nano sub-second precision, got %#v", first.Frontmatter["updated"])
	}
	meta, ok := first.Frontmatter["meta"].(map[string]any)
	if !ok {
		t.Fatalf("expected nested map in frontmatter[meta], got %T (%#v)", first.Frontmatter["meta"], first.Frontmatter["meta"])
	}
	if meta["created"] != "2026-12-26" || meta["modified"] != "2026-12-26T10:20:30.789Z" || meta["author"] != "Alice" {
		t.Fatalf("nested map was not recursively sanitized: %#v", meta)
	}
	if len(first.Aliases) != 3 || first.Aliases[0] != "Shared Name" || first.Aliases[1] != "Second Name" || first.Aliases[2] != "Third Name" {
		t.Fatalf("expected deterministic deduplicated aliases, got %#v", first.Aliases)
	}

	// Repeat 20 times to confirm deterministic key iteration regardless of Go map randomization.
	for i := 0; i < 20; i++ {
		next := ParseMarkdown("Det.md", doc)
		if next.Title != first.Title || strings.Join(next.Aliases, "|") != strings.Join(first.Aliases, "|") {
			t.Fatalf("non-deterministic frontmatter parse on run %d: title=%q aliases=%v vs %q %v", i, next.Title, next.Aliases, first.Title, first.Aliases)
		}
	}
}

// Round 2 (P3-3): BuildCleanSnippet centers window on NFD/NFC cross-form matches (and ASCII fallback).
func TestBuildCleanSnippetNFDNFCCenteredWindowing(t *testing.T) {
	prefix := strings.Repeat("filler words before match ", 25) // 650 runes
	suffix := strings.Repeat(" trailing context words", 10)

	nfdDoc := prefix + "target re\u0301sume\u0301 marker" + suffix
	nfcDoc := prefix + "target r\u00e9sum\u00e9 marker" + suffix

	// NFD note + NFC query must center on "re\u0301sume\u0301" (not offset 0).
	snip1 := BuildCleanSnippet(nfdDoc, "r\u00e9sum\u00e9", 120)
	if !strings.HasPrefix(snip1, "...") || !strings.Contains(snip1, "re\u0301sume\u0301") {
		t.Fatalf("expected centered snippet for NFD note + NFC query, got %q", snip1)
	}

	// NFC note + NFD query must center on "r\u00e9sum\u00e9" (not offset 0).
	snip2 := BuildCleanSnippet(nfcDoc, "re\u0301sume\u0301", 120)
	if !strings.HasPrefix(snip2, "...") || !strings.Contains(snip2, "r\u00e9sum\u00e9") {
		t.Fatalf("expected centered snippet for NFC note + NFD query, got %q", snip2)
	}

	// NFD note + ASCII query must also center on the match via diacritic-stripped fallback.
	snip3 := BuildCleanSnippet(nfdDoc, "resume", 120)
	if !strings.HasPrefix(snip3, "...") || !strings.Contains(snip3, "re\u0301sume\u0301") {
		t.Fatalf("expected centered snippet for NFD note + ASCII query, got %q", snip3)
	}
}

// Round 2 (P3-4): Stale FTS eviction runs on deterministic permanent content/access errors
// while preserving existing index rows across transient I/O errors (e.g. EIO, EMFILE).
func TestSyncEvictsPermanentErrorsAndPreservesTransientIOErrors(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	vaultDir := filepath.Join(base, "vault")
	if err := os.MkdirAll(vaultDir, 0o755); err != nil {
		t.Fatal(err)
	}
	transientNote := filepath.Join(vaultDir, "Transient.md")
	permanentNote := filepath.Join(vaultDir, "Permanent.md")
	if err := os.WriteFile(transientNote, []byte("# Transient\n\ntransient-keep-token\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(permanentNote, []byte("# Permanent\n\npermanent-evict-token\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	store, err := OpenVaultStore(filepath.Join(base, "index.sqlite"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	if _, err := store.Sync(ctx, "lvlt_test1234", "Test", vaultDir, true); err != nil {
		t.Fatal(err)
	}

	// Advance mtime on both notes so incremental Sync attempts to re-read both.
	future := time.Now().Add(3 * time.Second)
	for _, p := range []string{transientNote, permanentNote} {
		if err := os.Chtimes(p, future, future); err != nil {
			t.Fatal(err)
		}
	}

	// Inject transient EIO for Transient.md and permanent errNoteBinary for Permanent.md.
	store.readNoteFn = func(root *os.Root, relPath string, maxBytes int64) ([]byte, error) {
		switch relPath {
		case "Transient.md":
			return nil, &os.PathError{Op: "read", Path: relPath, Err: syscall.EIO}
		case "Permanent.md":
			return nil, errNoteBinary
		default:
			return readRegularInsideRoot(root, relPath, maxBytes)
		}
	}

	if _, err := store.Sync(ctx, "lvlt_test1234", "Test", vaultDir, false); err != nil {
		t.Fatalf("Sync with transient+permanent read errors: %v", err)
	}

	rec := VaultRecord{VaultID: "lvlt_test1234", VaultName: "Test", RootPath: vaultDir}
	keepHits, err := store.Search(ctx, rec, SearchRequest{Query: "transient-keep-token"}, 5)
	if err != nil || len(keepHits) != 1 || keepHits[0].RelPath != "Transient.md" {
		t.Fatalf("transient EIO wiped existing indexed note: hits=%+v err=%v", keepHits, err)
	}
	evictHits, err := store.Search(ctx, rec, SearchRequest{Query: "permanent-evict-token"}, 5)
	if err != nil || len(evictHits) != 0 {
		t.Fatalf("permanent binary error failed to evict stale note: hits=%+v err=%v", evictHits, err)
	}
}

// Round 2 (P3-6): Block ':' anywhere in ValidateRelativePath (NTFS ADS streams) and
// validate every canonical path component inside SafeResolveFile.
func TestSecurityColonADSAndNestedCanonicalComponents(t *testing.T) {
	for _, bad := range []string{
		"id_rsa:x.md",
		"note.md:Zone.Identifier",
		"dir/sub:stream.md",
		":leading.md",
	} {
		_, err := ValidateRelativePath(bad)
		assertVaultErrCode(t, err, ErrCodeInvalidPath)
	}

	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	vaultDir := filepath.Join(base, "VaultADS")
	nestedDirs := []string{
		"sub/.obsidian/secret.md",
		"sub/node_modules/pkg/readme.md",
		"sub/id_rsa/note.md",
		"sub/private.key/note.md",
	}
	for _, rel := range nestedDirs {
		full := filepath.Join(vaultDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte("# Secret\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		_, _, rerr := SafeResolveFile(vaultDir, rel)
		assertVaultErrCode(t, rerr, ErrCodeSensitivePath)
	}
}

// Round 3 (P2-1 & P3-1): List/blockquote container-relative 4-space and tab fences,
// plus top-level 4-space indented code blocks excluded in both ParseMarkdown and findHeadingLineRange.
func TestListContainerFencesAndIndentedCodeBlocks(t *testing.T) {
	ctx := context.Background()
	vaultDir := createTestVault(t, true)

	bulletDoc := "# Bullet Container\n\n" +
		"- item\n\n" +
		"    ```markdown\n" +
		"    #fake-list-tag [[FakeListLink]]\n" +
		"    ## Fake List Heading\n" +
		"    ```\n\n" +
		"#after-list-tag\n" +
		"[[AfterLink]]\n" +
		"## Real After Heading\n\n" +
		"Real after body.\n"

	orderedAndTabDoc := "# Ordered And Tab\n\n" +
		"1. ordered item\n\n" +
		"    ```markdown\n" +
		"    #fake-ordered-tag [[FakeOrderedLink]]\n" +
		"    ## Fake Ordered Heading\n" +
		"    ```\n\n" +
		"- tab list item\n\n" +
		"\t```markdown\n" +
		"\t#fake-tab-tag [[FakeTabLink]]\n" +
		"\t## Fake Tab Heading\n" +
		"\t```\n\n" +
		"> - quoted list item\n" +
		">\n" +
		">     ```markdown\n" +
		">     #fake-bq-tag [[FakeBQLink]]\n" +
		">     ```\n" +
		">\n" +
		"> #real-bq-tag\n\n" +
		"## Real Ordered After\n\n" +
		"#real-ordered-tag [[RealOrderedLink]]\n"

	indentedDoc := "# Top\n\n" +
		"    ## Fake Indented Heading\n" +
		"    #fake-indented-tag [[FakeIndentedLink]]\n" +
		"    fake-indented-body\n\n" +
		"## Real Heading\n\n" +
		"Real indented-after body #real-after-indented [[RealAfterIndented]].\n"

	for rel, body := range map[string]string{
		"Bullet.md":   bulletDoc,
		"Ordered.md":  orderedAndTabDoc,
		"Indented.md": indentedDoc,
	} {
		if err := os.WriteFile(filepath.Join(vaultDir, rel), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	assertTagPresence := func(name string, parsed ParsedNote, want, forbid []string) {
		t.Helper()
		set := map[string]bool{}
		for _, tg := range parsed.Tags {
			set[tg] = true
		}
		for _, w := range want {
			if !set[w] {
				t.Fatalf("%s: expected tag %q in %v", name, w, parsed.Tags)
			}
		}
		for _, f := range forbid {
			if set[f] {
				t.Fatalf("%s: forbidden tag %q leaked into %v", name, f, parsed.Tags)
			}
		}
	}
	assertLinkTargets := func(name string, parsed ParsedNote, want, forbid []string) {
		t.Helper()
		set := map[string]bool{}
		for _, lk := range parsed.Links {
			set[lk.RawTarget] = true
		}
		for _, w := range want {
			if !set[w] {
				t.Fatalf("%s: expected link %q in %+v", name, w, parsed.Links)
			}
		}
		for _, f := range forbid {
			if set[f] {
				t.Fatalf("%s: forbidden link %q leaked into %+v", name, f, parsed.Links)
			}
		}
	}

	pBullet := ParseMarkdown("Bullet.md", bulletDoc)
	assertTagPresence("Bullet.md", pBullet, []string{"after-list-tag"}, []string{"fake-list-tag"})
	assertLinkTargets("Bullet.md", pBullet, []string{"AfterLink"}, []string{"FakeListLink"})
	for _, ch := range pBullet.Chunks {
		if strings.Contains(ch.HeadingPath, "Fake List Heading") {
			t.Fatalf("Bullet.md extracted heading inside list fence: %+v", ch)
		}
	}

	pOrdered := ParseMarkdown("Ordered.md", orderedAndTabDoc)
	assertTagPresence("Ordered.md", pOrdered, []string{"real-ordered-tag", "real-bq-tag"}, []string{"fake-ordered-tag", "fake-tab-tag", "fake-bq-tag"})
	assertLinkTargets("Ordered.md", pOrdered, []string{"RealOrderedLink"}, []string{"FakeOrderedLink", "FakeTabLink", "FakeBQLink"})

	pIndented := ParseMarkdown("Indented.md", indentedDoc)
	assertTagPresence("Indented.md", pIndented, []string{"real-after-indented"}, []string{"fake-indented-tag"})
	assertLinkTargets("Indented.md", pIndented, []string{"RealAfterIndented"}, []string{"FakeIndentedLink"})
	for _, ch := range pIndented.Chunks {
		if strings.Contains(ch.HeadingPath, "Fake Indented Heading") {
			t.Fatalf("Indented.md extracted heading inside 4-space indented code block: %+v", ch)
		}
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

	// Verify findHeadingLineRange ignores headings inside list fences and 4-space indented code blocks.
	bulletLines := strings.Split(strings.TrimSuffix(bulletDoc, "\n"), "\n")
	if _, _, found := findHeadingLineRange(bulletLines, "Fake List Heading"); found {
		t.Fatal("findHeadingLineRange matched heading inside list-indented code fence")
	}
	indentedLines := strings.Split(strings.TrimSuffix(indentedDoc, "\n"), "\n")
	if _, _, found := findHeadingLineRange(indentedLines, "Fake Indented Heading"); found {
		t.Fatal("findHeadingLineRange matched heading inside 4-space indented code block")
	}

	readReal, err := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Path: "Indented.md", Heading: "Real Heading"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(readReal.Content, "fake-indented-body") || !strings.Contains(readReal.Content, "Real indented-after body") {
		t.Fatalf("Read Real Heading returned wrong section: %q", readReal.Content)
	}
}

// Round 3 (P3-2): Inline tag extraction rejects HTML attributes, quoted strings,
// and Markdown link reference definitions while preserving legitimate CJK/punctuation tags.
func TestInlineTagHTMLAttributesQuotesAndRefDefs(t *testing.T) {
	doc := strings.Join([]string{
		"# HTML Quotes And RefDefs",
		`HTML <a href="#secret-section">x</a> and <div title="a > b" data-x="#hidden-attr">ok</div>`,
		`Quoted "#quoted-tag" and '#single-quoted' and comparison x < 5 #after-lt`,
		"[Jump][jump]",
		"",
		"[ref]: #ref-tag",
		"[jump]: #def-section",
		"(#paren-tag),#comma-tag \u5b8c\u6210\uff01#cjk-bang \uff08\u8bf4\u660e\uff09#cjk-paren \u300c\u6807\u9898\u300d#cjk-quote \u300a\u4e66\u300b#cjk-book",
	}, "\n")

	parsed := ParseMarkdown("HtmlTags.md", doc)
	got := map[string]bool{}
	for _, tg := range parsed.Tags {
		got[tg] = true
	}

	for _, want := range []string{"after-lt", "paren-tag", "comma-tag", "cjk-bang", "cjk-paren", "cjk-quote", "cjk-book"} {
		if !got[want] {
			t.Fatalf("expected legitimate tag %q in %v", want, parsed.Tags)
		}
	}
	for _, bad := range []string{"secret-section", "hidden-attr", "quoted-tag", "single-quoted", "ref-tag", "def-section"} {
		if got[bad] {
			t.Fatalf("forbidden false tag %q extracted into %v", bad, parsed.Tags)
		}
	}
}

// Round 3 (P3-3): Transient directory ReadDir errors during WalkDir preserve indexed notes
// in the affected subtree, while permanent ErrNotExist/ErrPermission errors still evict.
func TestSyncWalkDirTransientSubtreePreservedPermanentEvicted(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	vaultDir := filepath.Join(base, "vault")
	for _, rel := range []string{
		"Projects/Active.md",
		"Projects/Nested/Deep.md",
		"ProjectsOther/Sibling.md",
		"LockedDir/Secret.md",
		"Deleted.md",
	} {
		full := filepath.Join(vaultDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		token := strings.NewReplacer("/", "-", ".md", "").Replace(strings.ToLower(rel))
		if err := os.WriteFile(full, []byte("# "+rel+"\n\ntoken-"+token+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	store, err := OpenVaultStore(filepath.Join(base, "index.sqlite"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	if _, err := store.Sync(ctx, "lvlt_walk1234", "WalkVault", vaultDir, true); err != nil {
		t.Fatal(err)
	}

	// Remove Deleted.md on disk; simulate transient EIO on Projects/ and permanent ErrPermission on LockedDir/.
	if err := os.Remove(filepath.Join(vaultDir, "Deleted.md")); err != nil {
		t.Fatal(err)
	}
	store.walkDirFn = func(fsys fs.FS, root string, fn fs.WalkDirFunc) error {
		return fs.WalkDir(fsys, root, func(rel string, d fs.DirEntry, werr error) error {
			if rel == "Projects" {
				if err := fn(rel, d, &os.PathError{Op: "readdirent", Path: rel, Err: syscall.EIO}); err != nil {
					return err
				}
				return fs.SkipDir
			}
			if rel == "LockedDir" {
				if err := fn(rel, d, &os.PathError{Op: "open", Path: rel, Err: os.ErrPermission}); err != nil {
					return err
				}
				return fs.SkipDir
			}
			return fn(rel, d, werr)
		})
	}

	if _, err := store.Sync(ctx, "lvlt_walk1234", "WalkVault", vaultDir, false); err != nil {
		t.Fatalf("Sync with transient+permanent WalkDir errors failed: %v", err)
	}

	rec := VaultRecord{VaultID: "lvlt_walk1234", VaultName: "WalkVault", RootPath: vaultDir}
	mustFind := func(query, wantPath string) {
		t.Helper()
		hits, serr := store.Search(ctx, rec, SearchRequest{Query: query}, 5)
		if serr != nil || len(hits) != 1 || hits[0].RelPath != wantPath {
			t.Fatalf("expected %q to match %q, got hits=%+v err=%v", query, wantPath, hits, serr)
		}
	}
	mustNotFind := func(query string) {
		t.Helper()
		hits, serr := store.Search(ctx, rec, SearchRequest{Query: query}, 5)
		if serr != nil || len(hits) != 0 {
			t.Fatalf("expected %q to be evicted (0 hits), got hits=%+v err=%v", query, hits, serr)
		}
	}

	// Transient EIO subtree notes and unaffected sibling must remain indexed.
	mustFind("token-projects-active", "Projects/Active.md")
	mustFind("token-projects-nested-deep", "Projects/Nested/Deep.md")
	mustFind("token-projectsother-sibling", "ProjectsOther/Sibling.md")
	// Permanent ErrPermission subtree and deleted file must be evicted.
	mustNotFind("token-lockeddir-secret")
	mustNotFind("token-deleted")
}
