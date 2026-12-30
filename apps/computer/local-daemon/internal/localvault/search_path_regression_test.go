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

func TestPathSecurityRejectsWindowsReservedDeviceNames(t *testing.T) {
	vaultDir := createTestVault(t, false)
	if err := os.MkdirAll(filepath.Join(vaultDir, "Inbox"), 0o755); err != nil {
		t.Fatal(err)
	}

	reservedPaths := []string{
		"CON",
		"CON.md",
		"con.tar.md",
		"NUL.md",
		"AUX.md",
		"PRN.md",
		"COM0.md",
		"COM1.md",
		"COM9.md",
		"LPT0.md",
		"LPT1.md",
		"LPT9.md",
		"COM\u00b9.md",
		"LPT\u00b2.md",
		"LPT\u00b3.md",
		"CONIN",
		"CONOUT",
		"CONIN.md",
		"CONOUT.md",
		"CONIN/note.md",
		"CONOUT.txt/note.md",
		"CONIN$.md",
		"CONOUT$.md",
		"CON/note.md",
		"NUL.bak/note.md",
		"Docs/COM1.txt/note.md",
	}

	for _, bad := range reservedPaths {
		t.Run("reject/"+bad, func(t *testing.T) {
			if norm, err := ValidateRelativePath(bad); err == nil {
				t.Errorf("ValidateRelativePath(%q) unexpectedly succeeded with norm=%q", bad, norm)
			} else {
				assertVaultErrCode(t, err, ErrCodeInvalidPath)
			}
			if IsMarkdownFile(bad) {
				t.Errorf("IsMarkdownFile(%q) = true, want false", bad)
			}
			if _, norm, err := SafeReadFile(vaultDir, bad, MaxNoteFileBytes); err == nil {
				t.Errorf("SafeReadFile(%q) unexpectedly succeeded with norm=%q", bad, norm)
			} else {
				assertVaultErrCode(t, err, ErrCodeInvalidPath)
			}
			if norm, realPath, err := SafeResolveFile(vaultDir, bad); err == nil {
				t.Errorf("SafeResolveFile(%q) unexpectedly succeeded with norm=%q real=%q", bad, norm, realPath)
			} else {
				assertVaultErrCode(t, err, ErrCodeInvalidPath)
			}
			if rel, _, _, err := SafeAppendInboxFile(vaultDir, "Inbox", bad, "payload", "append", ""); err == nil {
				t.Errorf("SafeAppendInboxFile(%q) unexpectedly succeeded with rel=%q", bad, rel)
			} else {
				assertVaultErrCode(t, err, ErrCodeWriteOutsideInbox, ErrCodeInvalidPath)
			}
		})
	}

	// Legitimate filenames sharing prefixes with reserved names remain allowed.
	allowedNames := []string{
		"config.md",
		"console.md",
		"null.md",
		"auxiliary.md",
		"com10.md",
		"My Note v1.2.md",
	}
	for _, name := range allowedNames {
		t.Run("allow/"+name, func(t *testing.T) {
			if isWindowsReservedDeviceName(name) {
				t.Fatalf("isWindowsReservedDeviceName(%q) = true, want false", name)
			}
			if !IsMarkdownFile(name) {
				t.Fatalf("IsMarkdownFile(%q) = false, want true", name)
			}
			if norm, err := ValidateRelativePath(name); err != nil || norm != name {
				t.Fatalf("ValidateRelativePath(%q) got norm=%q err=%v", name, norm, err)
			}
			full := filepath.Join(vaultDir, name)
			if err := os.WriteFile(full, []byte("# Allowed\n\nBody.\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			data, norm, err := SafeReadFile(vaultDir, name, MaxNoteFileBytes)
			if err != nil || norm != name || !strings.Contains(string(data), "Body.") {
				t.Fatalf("SafeReadFile(%q) got norm=%q err=%v", name, norm, err)
			}
			rel, _, created, err := SafeAppendInboxFile(vaultDir, "Inbox", name, "inbox note", "create_only", "")
			if err != nil || rel != "Inbox/"+name || !created {
				t.Fatalf("SafeAppendInboxFile(%q) got rel=%q created=%v err=%v", name, rel, created, err)
			}
		})
	}

	// Dotfiles are not classified as Windows reserved device names; they remain blocked
	// by the existing hidden-dotfile policy.
	if isWindowsReservedDeviceName(".hidden.md") {
		t.Fatal("isWindowsReservedDeviceName(.hidden.md) = true, want false")
	}
	if _, err := ValidateRelativePath(".hidden.md"); err == nil {
		t.Fatal("ValidateRelativePath(.hidden.md) unexpectedly succeeded")
	} else {
		assertVaultErrCode(t, err, ErrCodeSensitivePath)
	}
}

func TestHardlinkReadAndAppendInboxFailClosedWithoutMutatingOutsideInode(t *testing.T) {
	ctx := context.Background()
	outsideDir := t.TempDir()
	const outsideSentinel = "OUTSIDE_SECRET_DO_NOT_READ_OR_MUTATE\n"
	outsideFile := filepath.Join(outsideDir, "secret-outside.md")
	if err := os.WriteFile(outsideFile, []byte(outsideSentinel), 0o600); err != nil {
		t.Fatal(err)
	}

	vaultDir := createTestVault(t, false)
	inboxDir := filepath.Join(vaultDir, "Inbox")
	if err := os.MkdirAll(inboxDir, 0o755); err != nil {
		t.Fatal(err)
	}
	normalRead := filepath.Join(vaultDir, "normal.md")
	if err := os.WriteFile(normalRead, []byte("# Normal\n\nSingle-link content.\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	normalInbox := filepath.Join(inboxDir, "normal-append.md")
	if err := os.WriteFile(normalInbox, []byte("initial line\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	readLink := filepath.Join(vaultDir, "hardlink-read.md")
	if err := os.Link(outsideFile, readLink); err != nil {
		t.Fatalf("os.Link(readLink): %v", err)
	}
	writeLink := filepath.Join(inboxDir, "hardlink-write.md")
	if err := os.Link(outsideFile, writeLink); err != nil {
		t.Fatalf("os.Link(writeLink): %v", err)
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

	// Single-link baseline read and append continue to work normally.
	data, norm, err := SafeReadFile(vaultDir, "normal.md", MaxNoteFileBytes)
	if err != nil || norm != "normal.md" || !strings.Contains(string(data), "Single-link content.") {
		t.Fatalf("SafeReadFile(normal.md) failed: norm=%q err=%v", norm, err)
	}
	if _, _, _, err := SafeAppendInboxFile(vaultDir, "Inbox", "normal-append.md", "appended line", "append", ""); err != nil {
		t.Fatalf("SafeAppendInboxFile(normal-append.md) failed: %v", err)
	}

	// Hardlink read/resolve must fail closed and never leak outside bytes.
	if _, _, err := SafeResolveFile(vaultDir, "hardlink-read.md"); err == nil {
		t.Fatal("SafeResolveFile unexpectedly accepted hardlink")
	} else {
		assertVaultErrCode(t, err, ErrCodeSymlinkEscape)
	}
	if got, _, err := SafeReadFile(vaultDir, "hardlink-read.md", MaxNoteFileBytes); err == nil || len(got) != 0 {
		t.Fatalf("SafeReadFile unexpectedly accepted hardlink: len=%d err=%v", len(got), err)
	} else {
		assertVaultErrCode(t, err, ErrCodeSymlinkEscape)
	}
	if _, err := svc.ResolveFile(ctx, st.VaultID, "hardlink-read.md"); err == nil {
		t.Fatal("Service.ResolveFile unexpectedly accepted hardlink")
	} else {
		assertVaultErrCode(t, err, ErrCodeSymlinkEscape)
	}
	if _, err := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Path: "hardlink-read.md"}, nil); err == nil {
		t.Fatal("Service.Read unexpectedly accepted hardlink")
	} else {
		assertVaultErrCode(t, err, ErrCodeSymlinkEscape)
	}

	// Hardlink append/create_only must fail closed without mutating the outside inode.
	for _, mode := range []string{"append", "create_only"} {
		if _, _, _, err := SafeAppendInboxFile(vaultDir, "Inbox", "hardlink-write.md", "MUTATION_ATTEMPT", mode, "Injected"); err == nil {
			t.Fatalf("SafeAppendInboxFile(mode=%s) unexpectedly accepted hardlink", mode)
		} else {
			assertVaultErrCode(t, err, ErrCodeSymlinkEscape)
		}
		if _, err := svc.AppendInbox(ctx, AppendInboxRequest{
			Vault:        st.VaultID,
			RelativePath: "hardlink-write.md",
			Content:      "MUTATION_ATTEMPT",
			Mode:         mode,
		}, nil); err == nil {
			t.Fatalf("Service.AppendInbox(mode=%s) unexpectedly accepted hardlink", mode)
		} else {
			assertVaultErrCode(t, err, ErrCodeSymlinkEscape)
		}
	}

	// Verify the outside inode is 100% byte-for-byte unmutated.
	outsideAfter, err := os.ReadFile(outsideFile)
	if err != nil {
		t.Fatalf("os.ReadFile(outsideFile): %v", err)
	}
	if string(outsideAfter) != outsideSentinel {
		t.Fatalf("outside hard-link target inode was mutated: got=%q want=%q", string(outsideAfter), outsideSentinel)
	}
}
