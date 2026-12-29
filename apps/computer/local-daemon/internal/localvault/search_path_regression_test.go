package localvault

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func createTaggedNotesWithDescendingMtime(t *testing.T, root string, count int, subdir, tag, bodySuffix string) []string {
	t.Helper()
	baseTime := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	rels := make([]string, 0, count)
	for i := 1; i <= count; i++ {
		name := fmt.Sprintf("note_%02d.md", i)
		rel := name
		if subdir != "" {
			rel = subdir + "/" + name
		}
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		content := fmt.Sprintf("---\nstatus: active\n---\n# Note %02d\n\n#%s %s\n", i, tag, bodySuffix)
		if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		// Make note_01 newest and note_N oldest so SQL ORDER BY mtime_ns DESC, rel_path ASC is deterministic.
		ts := baseTime.Add(-time.Duration(i) * time.Second)
		if err := os.Chtimes(full, ts, ts); err != nil {
			t.Fatal(err)
		}
		rels = append(rels, rel)
	}
	return rels
}

func TestMetadataSearchPaginationNotStarvedByExcludedOrSymlinkedRows(t *testing.T) {
	ctx := context.Background()

	t.Run("excluded_top_rows_6_notes_limit_3", func(t *testing.T) {
		vaultDir := createTestVault(t, false)
		rels := createTaggedNotesWithDescendingMtime(t, vaultDir, 6, "", "work", "project update")

		svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = svc.Close() }()

		st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir})
		if err != nil {
			t.Fatalf("Mount: %v", err)
		}
		mv := svc.vaults[st.VaultID]
		// Exclude the top 3 indexed notes without re-syncing.
		mv.store.exclude = []string{rels[0], rels[1], rels[2]}

		res := mv.store.search(ctx, mv.record, SearchRequest{Mode: "content", Tags: []string{"work"}}, 3)
		if res.err != nil {
			t.Fatalf("store.search error: %v", res.err)
		}
		got := make([]string, 0, len(res.hits))
		for _, h := range res.hits {
			got = append(got, h.RelPath)
		}
		want := []string{rels[3], rels[4], rels[5]}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("metadata search starved by excluded rows: got=%v want=%v", got, want)
		}
	})

	t.Run("symlink_replaced_top_rows_6_notes_limit_3", func(t *testing.T) {
		vaultDir := createTestVault(t, false)
		rels := createTaggedNotesWithDescendingMtime(t, vaultDir, 6, "", "work", "project update")
		outsideTarget := filepath.Join(t.TempDir(), "outside.md")
		if err := os.WriteFile(outsideTarget, []byte("# Outside\n\n#work\n"), 0o600); err != nil {
			t.Fatal(err)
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
		mv := svc.vaults[st.VaultID]

		// Replace the top 3 notes on disk with symlinks without re-syncing.
		for i := 0; i < 3; i++ {
			target := filepath.Join(vaultDir, filepath.FromSlash(rels[i]))
			if err := os.Remove(target); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(outsideTarget, target); err != nil {
				if runtime.GOOS == "windows" {
					t.Skipf("symlink creation unavailable on Windows: %v", err)
				}
				t.Fatalf("os.Symlink(%s): %v", target, err)
			}
		}

		res := mv.store.search(ctx, mv.record, SearchRequest{Mode: "content", Tags: []string{"work"}}, 3)
		if res.err != nil {
			t.Fatalf("store.search error: %v", res.err)
		}
		got := make([]string, 0, len(res.hits))
		for _, h := range res.hits {
			got = append(got, h.RelPath)
		}
		want := []string{rels[3], rels[4], rels[5]}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("metadata search starved by symlinked rows: got=%v want=%v", got, want)
		}
	})

	t.Run("many_leading_excluded_rows_25_notes_limit_5", func(t *testing.T) {
		vaultDir := createTestVault(t, false)
		rels := createTaggedNotesWithDescendingMtime(t, vaultDir, 25, "notes", "work", "deep pagination")

		svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = svc.Close() }()

		st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir})
		if err != nil {
			t.Fatalf("Mount: %v", err)
		}
		mv := svc.vaults[st.VaultID]
		// Exclude the top 20 rows (exceeds any small fixed multiplier) without re-syncing.
		mv.store.exclude = slices.Clone(rels[:20])

		for _, req := range []SearchRequest{
			{Mode: "content", Tags: []string{"work"}},
			{Mode: "all", Tags: []string{"work"}},
			{Mode: "content", PathPrefix: "notes"},
			{Mode: "content", Tags: []string{"work"}, Frontmatter: map[string]string{"status": "active"}},
		} {
			res := mv.store.search(ctx, mv.record, req, 5)
			if res.err != nil {
				t.Fatalf("req=%+v error: %v", req, res.err)
			}
			got := make([]string, 0, len(res.hits))
			for _, h := range res.hits {
				got = append(got, h.RelPath)
			}
			want := rels[20:25]
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("req=%+v starved with 20 excluded rows: got=%v want=%v", req, got, want)
			}
		}
	})

	t.Run("fts_search_not_starved_by_excluded_rows", func(t *testing.T) {
		vaultDir := createTestVault(t, false)
		rels := createTaggedNotesWithDescendingMtime(t, vaultDir, 15, "", "work", "phoenix quarterly report")

		svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = svc.Close() }()

		st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir})
		if err != nil {
			t.Fatalf("Mount: %v", err)
		}
		mv := svc.vaults[st.VaultID]
		mv.store.exclude = slices.Clone(rels[:12])

		for _, mode := range []string{"content", "all"} {
			res := mv.store.search(ctx, mv.record, SearchRequest{Mode: mode, Query: "phoenix"}, 3)
			if res.err != nil {
				t.Fatalf("mode=%q error: %v", mode, res.err)
			}
			if len(res.hits) != 3 {
				t.Fatalf("mode=%q expected 3 hits after 12 excluded rows, got %d: %+v", mode, len(res.hits), res.hits)
			}
			for _, h := range res.hits {
				if slices.Contains(rels[:12], h.RelPath) {
					t.Fatalf("mode=%q returned excluded note %q", mode, h.RelPath)
				}
			}
		}
	})
}

func TestFilenameSearchBackslashAndSlashHygiene(t *testing.T) {
	ctx := context.Background()
	vaultDir := createTestVault(t, false)
	alphaPath := filepath.Join(vaultDir, "Docs", "SubDir", "AlphaNote.md")
	betaPath := filepath.Join(vaultDir, "Docs", "SubDir", "BetaNote.md")
	if err := os.MkdirAll(filepath.Dir(alphaPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(alphaPath, []byte("# Alpha Note\n\nLiteral Windows path C:\\temp\\alpha_payload inside body.\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(betaPath, []byte("# Beta Note\n\nOther body text.\n"), 0o600); err != nil {
		t.Fatal(err)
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

	filenameQueries := []string{
		`Docs\SubDir\AlphaNote`,
		"Docs/SubDir/AlphaNote",
		`docs\subdir\alphanote.md`,
		`\Docs\SubDir\AlphaNote\`,
		"/Docs/SubDir/AlphaNote/",
		`Docs\\SubDir\AlphaNote`,
	}
	for _, q := range filenameQueries {
		t.Run("filename/"+q, func(t *testing.T) {
			res, err := svc.Search(ctx, SearchRequest{Query: q, Mode: "filename"}, []string{st.VaultID})
			if err != nil {
				t.Fatalf("Search(%q): %v", q, err)
			}
			if len(res.Hits) != 1 || res.Hits[0].RelPath != "Docs/SubDir/AlphaNote.md" || res.Hits[0].MatchKind != "filename" {
				t.Fatalf("Search(mode=filename, query=%q) got hits=%+v", q, res.Hits)
			}
			if res.Hits[0].Score != exactFilenameScore {
				t.Fatalf("Search(mode=filename, query=%q) expected exact score %v, got %v", q, exactFilenameScore, res.Hits[0].Score)
			}
		})
	}

	for _, mode := range []string{"all", ""} {
		t.Run("mode_"+mode+"/backslash", func(t *testing.T) {
			res, err := svc.Search(ctx, SearchRequest{Query: `Docs\SubDir\AlphaNote`, Mode: mode}, []string{st.VaultID})
			if err != nil {
				t.Fatalf("Search(mode=%q): %v", mode, err)
			}
			if len(res.Hits) != 1 || res.Hits[0].RelPath != "Docs/SubDir/AlphaNote.md" {
				t.Fatalf("Search(mode=%q, backslash) got hits=%+v", mode, res.Hits)
			}
		})
	}

	// Literal content/FTS queries containing backslashes must continue to work cleanly.
	contentRes, err := svc.Search(ctx, SearchRequest{Query: `C:\temp\alpha_payload`, Mode: "content"}, []string{st.VaultID})
	if err != nil {
		t.Fatalf("content backslash Search: %v", err)
	}
	if len(contentRes.Hits) != 1 || contentRes.Hits[0].RelPath != "Docs/SubDir/AlphaNote.md" || contentRes.Hits[0].MatchKind != "content" {
		t.Fatalf("content backslash Search got hits=%+v", contentRes.Hits)
	}
}

func TestPathSecurityRejectsTrailingSpaceAndDotSegments(t *testing.T) {
	ctx := context.Background()
	vaultDir := createTestVault(t, false)
	alphaPath := filepath.Join(vaultDir, "Docs", "SubDir", "AlphaNote.md")
	spacedInternal := filepath.Join(vaultDir, "Docs", "My Notes", "Alpha v1.2.md")
	for _, p := range []string{alphaPath, spacedInternal} {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("# Alpha\n\nBody.\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(filepath.Join(vaultDir, "Inbox"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Baseline valid paths (including internal spaces and internal dots) still succeed.
	for _, validRel := range []string{"Docs/SubDir/AlphaNote.md", "Docs/My Notes/Alpha v1.2.md"} {
		data, norm, err := SafeReadFile(vaultDir, validRel, MaxNoteFileBytes)
		if err != nil {
			t.Fatalf("SafeReadFile(%q) unexpected error: %v", validRel, err)
		}
		if norm != validRel || !strings.Contains(string(data), "Body.") {
			t.Fatalf("SafeReadFile(%q) got norm=%q data=%q", validRel, norm, string(data))
		}
	}

	svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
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
		t.Fatalf("Mount: %v", err)
	}

	badPaths := []string{
		"Docs/SubDir/AlphaNote.md ",
		"Docs /SubDir/AlphaNote.md",
		"Docs/SubDir /AlphaNote.md",
		"Docs/SubDir/AlphaNote.md.",
		"Docs./SubDir/AlphaNote.md",
		"Docs/SubDir./AlphaNote.md",
		"Docs/SubDir/AlphaNote.md .",
		"Docs/SubDir/AlphaNote.md. ",
	}

	for _, bad := range badPaths {
		t.Run("reject/"+bad, func(t *testing.T) {
			if _, norm, err := SafeReadFile(vaultDir, bad, MaxNoteFileBytes); err == nil {
				t.Errorf("SafeReadFile(%q) unexpectedly allowed with norm=%q", bad, norm)
			} else {
				assertVaultErrCode(t, err, ErrCodeInvalidPath)
			}

			if norm, err := ValidateRelativePath(bad); err == nil {
				t.Errorf("ValidateRelativePath(%q) unexpectedly succeeded with norm=%q", bad, norm)
			} else {
				assertVaultErrCode(t, err, ErrCodeInvalidPath)
			}

			if norm, realPath, err := SafeResolveFile(vaultDir, bad); err == nil {
				t.Errorf("SafeResolveFile(%q) unexpectedly succeeded with norm=%q real=%q", bad, norm, realPath)
			} else {
				assertVaultErrCode(t, err, ErrCodeInvalidPath)
			}

			// Also verify exclusion bypass is impossible.
			if _, norm, err := SafeReadFile(vaultDir, bad, MaxNoteFileBytes, "Docs/SubDir/AlphaNote.md", "Docs"); err == nil {
				t.Errorf("SafeReadFile(%q, exclude) unexpectedly allowed with norm=%q", bad, norm)
			} else {
				assertVaultErrCode(t, err, ErrCodeInvalidPath, ErrCodeSensitivePath)
			}

			if _, err := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Path: bad}, nil); err == nil {
				t.Errorf("Service.Read(%q) unexpectedly succeeded", bad)
			} else {
				assertVaultErrCode(t, err, ErrCodeInvalidPath)
			}

			if _, err := svc.ResolveFile(ctx, st.VaultID, bad); err == nil {
				t.Errorf("Service.ResolveFile(%q) unexpectedly succeeded", bad)
			} else {
				assertVaultErrCode(t, err, ErrCodeInvalidPath)
			}
		})
	}

	badInboxTargets := []string{
		"note.md ",
		"sub /note.md",
		"note.md.",
		"sub./note.md",
	}
	for _, target := range badInboxTargets {
		t.Run("inbox_reject/"+target, func(t *testing.T) {
			if rel, _, _, err := SafeAppendInboxFile(vaultDir, "Inbox", target, "payload", "append", ""); err == nil {
				t.Fatalf("SafeAppendInboxFile(%q) unexpectedly succeeded with rel=%q", target, rel)
			} else {
				assertVaultErrCode(t, err, ErrCodeWriteOutsideInbox, ErrCodeInvalidPath)
			}
		})
	}
}
