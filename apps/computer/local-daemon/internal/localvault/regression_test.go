package localvault

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

// P0-1 regression: 8 concurrent Search + Outline + Reindex goroutines against a
// single SQLite store with SetMaxOpenConns(2) must complete cleanly without
// connection-pool deadlock or race conditions.
func TestConcurrentSearchOutlineReindexNoPoolDeadlock(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	stateDir := t.TempDir()
	vaultDir := filepath.Join(t.TempDir(), "ConcurrentVault")
	if err := os.MkdirAll(filepath.Join(vaultDir, "Notes"), 0o755); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 40; i++ {
		body := fmt.Sprintf("---\ntitle: Note %02d\ntags: [concurrency, pool/test, group-%d]\n---\n# Note %02d\n\nLocal vault concurrency verification token-%02d.\n", i, i%5, i, i)
		if err := os.WriteFile(filepath.Join(vaultDir, "Notes", fmt.Sprintf("Note_%02d.md", i)), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	svc, err := NewService(ServiceOptions{StateDirectory: stateDir, DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()

	st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir, Label: "ConcurrentVault"})
	if err != nil {
		t.Fatalf("Mount: %v", err)
	}

	var wg sync.WaitGroup
	errCh := make(chan error, 8*15)
	for g := 0; g < 8; g++ {
		workerID := g
		wg.Add(1)
		go func() {
			defer wg.Done()
			for iter := 0; iter < 15; iter++ {
				switch (workerID + iter) % 3 {
				case 0:
					res, serr := svc.Search(ctx, SearchRequest{
						Query: "concurrency",
						Vault: st.VaultID,
						Tags:  []string{"pool"},
					}, nil)
					if serr != nil {
						errCh <- fmt.Errorf("search worker %d iter %d: %w", workerID, iter, serr)
						return
					}
					if res.TotalHits == 0 {
						errCh <- fmt.Errorf("search worker %d iter %d returned 0 hits", workerID, iter)
						return
					}
				case 1:
					out, oerr := svc.Outline(ctx, OutlineRequest{Vault: st.VaultID}, nil)
					if oerr != nil {
						errCh <- fmt.Errorf("outline worker %d iter %d: %w", workerID, iter, oerr)
						return
					}
					if out.NoteCount != 40 {
						errCh <- fmt.Errorf("outline expected 40 notes, got %d", out.NoteCount)
						return
					}
				default:
					if _, rerr := svc.Reindex(ctx, st.VaultID, false); rerr != nil {
						errCh <- fmt.Errorf("reindex worker %d iter %d: %w", workerID, iter, rerr)
						return
					}
				}
			}
		}()
	}

	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()

	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("deadlock detected: concurrent Search/Outline/Reindex exceeded 5s timeout")
	}
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
}

// P0-2 regression: Unicode case-fold byte/rune expansions (U+023A -> U+2C65 and
// Turkish U+0130 -> 'i' + U+0307) must never panic or slice mid-rune in BuildCleanSnippet.
func TestBuildCleanSnippetUnicodeCaseFoldExpansion(t *testing.T) {
	expanding := strings.Repeat("\u023a", 300) + " needle after expansion"
	snippet := BuildCleanSnippet(expanding, "needle", 120)
	if !strings.Contains(snippet, "needle") {
		t.Fatalf("expected snippet to contain needle for U+023A expansion, got %q", snippet)
	}

	turkish := strings.Repeat("\u0130", 300) + " needle after turkish dotted I"
	snippet2 := BuildCleanSnippet(turkish, "needle", 120)
	if !strings.Contains(snippet2, "needle") {
		t.Fatalf("expected snippet to contain needle for U+0130 expansion, got %q", snippet2)
	}

	// P2: BuildFTSQuery caps excessive query terms cleanly.
	manyWords := strings.Repeat("alpha ", 120)
	fts := BuildFTSQuery(manyWords)
	if got := strings.Count(fts, " AND ") + 1; got > maxFTSTerms {
		t.Fatalf("expected BuildFTSQuery to cap at %d terms, got %d", maxFTSTerms, got)
	}
}

// P0-3 regression: Concurrent UpdateAccess mutations alongside Search, Read,
// Outline, Reindex, ResolveFile, List, and Status must be race-free under -race.
func TestConcurrentUpdateAccessWithReadsNoDataRace(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	stateDir := t.TempDir()
	vaultDir := filepath.Join(t.TempDir(), "RaceVault")
	if err := os.MkdirAll(filepath.Join(vaultDir, "Inbox"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vaultDir, "Alpha.md"), []byte("# Alpha\n\nRace safety verification note.\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	svc, err := NewService(ServiceOptions{StateDirectory: stateDir, DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()

	st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir, Label: "RaceVault"})
	if err != nil {
		t.Fatalf("Mount: %v", err)
	}

	var wg sync.WaitGroup
	errCh := make(chan error, 64)

	// Writer goroutine toggling access mode and label.
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 20; i++ {
			mode := AccessReadOnly
			sub := ""
			if i%2 == 1 {
				mode = AccessAppendInbox
				sub = "Inbox"
			}
			if _, uerr := svc.UpdateAccess(ctx, AccessUpdateRequest{
				VaultID:         st.VaultID,
				AccessMode:      mode,
				WritableSubpath: sub,
				Label:           fmt.Sprintf("RaceVault-%d", i),
			}); uerr != nil {
				errCh <- fmt.Errorf("UpdateAccess %d: %w", i, uerr)
				return
			}
		}
	}()

	// Concurrent reader goroutines.
	for r := 0; r < 4; r++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 20; i++ {
				if _, serr := svc.Search(ctx, SearchRequest{Query: "verification", Vault: st.VaultID}, nil); serr != nil {
					errCh <- serr
					return
				}
				if _, rerr := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Path: "Alpha.md"}, nil); rerr != nil {
					errCh <- rerr
					return
				}
				if _, oerr := svc.Outline(ctx, OutlineRequest{Vault: st.VaultID}, nil); oerr != nil {
					errCh <- oerr
					return
				}
				if _, ferr := svc.ResolveFile(ctx, st.VaultID, "Alpha.md"); ferr != nil {
					errCh <- ferr
					return
				}
				_ = svc.List(ctx, false)
			}
		}()
	}

	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
}

// P1-2 regression: A 60-note vault where the oldest note (#55) holds the target
// tag, path_prefix, and frontmatter must still be found without post-LIMIT starvation.
func TestSearchSQLPushdownTagsPathPrefixFrontmatterNoStarvation(t *testing.T) {
	ctx := context.Background()
	stateDir := t.TempDir()
	vaultDir := filepath.Join(t.TempDir(), "FilterVault")
	if err := os.MkdirAll(filepath.Join(vaultDir, "Archive", "Deep"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(vaultDir, "Daily"), 0o755); err != nil {
		t.Fatal(err)
	}

	baseTime := time.Now().Add(-2 * time.Hour)
	for i := 0; i < 60; i++ {
		var rel, body string
		if i == 55 {
			rel = filepath.Join("Archive", "Deep", "Needle55.md")
			body = "---\ntitle: Deep Needle 55\npriority: p0\ntags: [deep-needle, domain/security]\n---\n# Deep Needle 55\n\nCommon architecture discussion and unique-starvation-proof.\n"
		} else {
			rel = filepath.Join("Daily", fmt.Sprintf("Daily_%02d.md", i))
			body = fmt.Sprintf("---\ntitle: Daily %02d\npriority: p3\ntags: [daily]\n---\n# Daily %02d\n\nCommon architecture discussion note %02d.\n", i, i, i)
		}
		full := filepath.Join(vaultDir, rel)
		if err := os.WriteFile(full, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		// Give note #55 the oldest mtime so newest-first ordering places it after row 32.
		ts := baseTime.Add(time.Duration(i+10) * time.Second)
		if i == 55 {
			ts = baseTime
		}
		if err := os.Chtimes(full, ts, ts); err != nil {
			t.Fatal(err)
		}
	}

	svc, err := NewService(ServiceOptions{StateDirectory: stateDir, DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()
	st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Metadata-only tag filter (exact + hierarchical prefix)
	tagRes, err := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Tags: []string{"deep-needle", "domain"}}, nil)
	if err != nil || tagRes.TotalHits != 1 || tagRes.Hits[0].RelPath != "Archive/Deep/Needle55.md" {
		t.Fatalf("expected tag filter to find Needle55.md, got %+v err=%v", tagRes, err)
	}

	// 2. Metadata-only path_prefix filter
	prefixRes, err := svc.Search(ctx, SearchRequest{Vault: st.VaultID, PathPrefix: "Archive/Deep"}, nil)
	if err != nil || prefixRes.TotalHits != 1 || prefixRes.Hits[0].RelPath != "Archive/Deep/Needle55.md" {
		t.Fatalf("expected path_prefix filter to find Needle55.md, got %+v err=%v", prefixRes, err)
	}

	// 3. Metadata-only frontmatter filter
	fmRes, err := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Frontmatter: map[string]string{"priority": "p0"}}, nil)
	if err != nil || fmRes.TotalHits != 1 || fmRes.Hits[0].RelPath != "Archive/Deep/Needle55.md" {
		t.Fatalf("expected frontmatter filter to find Needle55.md, got %+v err=%v", fmRes, err)
	}

	// 4. Combined FTS query + frontmatter + tag + path_prefix
	comboRes, err := svc.Search(ctx, SearchRequest{
		Vault:       st.VaultID,
		Query:       "architecture",
		PathPrefix:  "Archive",
		Tags:        []string{"deep-needle"},
		Frontmatter: map[string]string{"priority": "p0"},
	}, nil)
	if err != nil || comboRes.TotalHits != 1 || comboRes.Hits[0].RelPath != "Archive/Deep/Needle55.md" {
		t.Fatalf("expected combined filter to find Needle55.md, got %+v err=%v", comboRes, err)
	}
}

// P1-3 regression: Vault sensitivity filter must allow normal Obsidian note
// titles/folders (Key Takeaways.md, Author Notes.md, Token Economics.md, Vault/,
// Sessions/) while still blocking dotfiles, SSH keys, certs, and DB files.
func TestVaultSensitiveFilterAllowsOrdinaryNotesAndBlocksSecrets(t *testing.T) {
	ctx := context.Background()
	stateDir := t.TempDir()
	vaultDir := filepath.Join(t.TempDir(), "NormalObsidian")
	allowedFiles := []string{
		"Key Takeaways.md",
		"Keyboard Shortcuts.md",
		"Author Notes.md",
		"OAuth Architecture.md",
		"Token Economics.md",
		"Vault/Index.md",
		"Sessions/Session Notes.md",
	}
	for _, rel := range allowedFiles {
		full := filepath.Join(vaultDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte("# "+rel+"\n\nOrdinary Obsidian note content.\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	blockedFiles := []string{
		".env",
		".env.local",
		"id_rsa",
		"cert.pem",
		"private.key",
		"secrets.sqlite",
		"data.db",
		".ssh/config",
	}
	for _, rel := range blockedFiles {
		full := filepath.Join(vaultDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte("SECRET_VALUE=1\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	svc, err := NewService(ServiceOptions{StateDirectory: stateDir, DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()
	st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir})
	if err != nil {
		t.Fatal(err)
	}
	if st.NoteCount != len(allowedFiles) {
		t.Fatalf("expected %d ordinary notes indexed, got %d", len(allowedFiles), st.NoteCount)
	}
	for _, rel := range allowedFiles {
		if _, err := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Path: rel}, nil); err != nil {
			t.Fatalf("expected ordinary note %q to be readable, got %v", rel, err)
		}
	}
	for _, rel := range blockedFiles {
		if _, err := ValidateRelativePath(rel); err == nil {
			t.Fatalf("expected sensitive path %q to be blocked", rel)
		}
	}
}

// P1-4 regression: Missing/inaccessible vaults must not leak host absolute paths
// in LastError when includeRootPath is false.
func TestMissingVaultSanitizesLastErrorWhenRootHidden(t *testing.T) {
	ctx := context.Background()
	stateDir := t.TempDir()
	vaultDir := filepath.Join(t.TempDir(), "EphemeralSecretPathVault")
	if err := os.MkdirAll(vaultDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vaultDir, "Note.md"), []byte("# Note\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	svc, err := NewService(ServiceOptions{StateDirectory: stateDir, DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()
	st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(vaultDir); err != nil {
		t.Fatal(err)
	}

	publicStatus, err := svc.Status(ctx, st.VaultID, false)
	if err != nil {
		t.Fatal(err)
	}
	if publicStatus.Status != "missing" {
		t.Fatalf("expected missing status, got %q", publicStatus.Status)
	}
	if publicStatus.RootPath != "" {
		t.Fatalf("expected empty RootPath, got %q", publicStatus.RootPath)
	}
	if strings.Contains(publicStatus.LastError, "EphemeralSecretPathVault") || strings.Contains(publicStatus.LastError, vaultDir) {
		t.Fatalf("LastError leaked host absolute path: %q", publicStatus.LastError)
	}

	localStatus, err := svc.Status(ctx, st.VaultID, true)
	if err != nil {
		t.Fatal(err)
	}
	if localStatus.RootPath == "" {
		t.Fatal("expected local status to preserve RootPath")
	}
}

// P1-7 regression: UTF-8 BOM prefix must not break YAML frontmatter or line-1 H1 headings.
func TestParseAndReadUTF8BOMFrontmatterAndH1(t *testing.T) {
	ctx := context.Background()
	bomFM := "\ufeff---\ntitle: BOM Frontmatter Title\ntags:\n  - bom-tag\n---\n# Body Heading\n\nBody text.\n"
	parsed := ParseMarkdown("BOM.md", bomFM)
	if parsed.Title != "BOM Frontmatter Title" {
		t.Fatalf("expected BOM frontmatter title, got %q", parsed.Title)
	}
	if len(parsed.Tags) != 1 || parsed.Tags[0] != "bom-tag" {
		t.Fatalf("expected bom-tag parsed from BOM frontmatter, got %v", parsed.Tags)
	}

	bomH1 := "\ufeff# BOM First Line Heading\n\nSection body.\n"
	parsedH1 := ParseMarkdown("BOMH1.md", bomH1)
	if parsedH1.Title != "BOM First Line Heading" {
		t.Fatalf("expected BOM H1 title, got %q", parsedH1.Title)
	}

	// Verify Service.Read also strips BOM when resolving headings.
	stateDir := t.TempDir()
	vaultDir := filepath.Join(t.TempDir(), "BOMVault")
	if err := os.MkdirAll(vaultDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vaultDir, "BOMH1.md"), []byte(bomH1), 0o644); err != nil {
		t.Fatal(err)
	}
	svc, err := NewService(ServiceOptions{StateDirectory: stateDir, DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()
	st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir})
	if err != nil {
		t.Fatal(err)
	}
	readRes, err := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Path: "BOMH1.md", Heading: "BOM First Line Heading"}, nil)
	if err != nil {
		t.Fatalf("Read BOM heading failed: %v", err)
	}
	if strings.HasPrefix(readRes.Content, "\ufeff") || !strings.Contains(readRes.Content, "Section body.") {
		t.Fatalf("unexpected BOM read content: %q", readRes.Content)
	}
}

// P1-8 regression: Ancestor directories containing $HOME or protected system subtrees
// (for example /Users, /home, /var, /private) must be rejected.
func TestValidateMountRootBlocksSensitiveAncestors(t *testing.T) {
	fakeParent := t.TempDir()
	fakeHome := filepath.Join(fakeParent, "alice")
	safeSub := filepath.Join(fakeHome, "Documents", "MyVault")
	if err := os.MkdirAll(safeSub, 0o755); err != nil {
		t.Fatal(err)
	}
	opts := MountValidationOptions{HomeDir: fakeHome, TempDir: filepath.Join(fakeParent, "tmp")}

	// Ancestor containing $HOME must be rejected.
	if _, err := ValidateMountRoot(fakeParent, opts); err == nil {
		t.Fatalf("expected ancestor %q containing $HOME to be rejected", fakeParent)
	} else {
		var ve *VaultError
		if !errors.As(err, &ve) || ve.Code != ErrCodeSensitivePath {
			t.Fatalf("expected VAULT_SENSITIVE_PATH, got %v", err)
		}
	}

	if runtime.GOOS != "windows" {
		for _, ancestor := range []string{"/var", "/private"} {
			if _, statErr := os.Stat(ancestor); statErr != nil {
				continue
			}
			if _, err := ValidateMountRoot(ancestor, opts); err == nil {
				t.Fatalf("expected protected system ancestor %q to be rejected", ancestor)
			}
		}
	}

	// Ordinary user vault subdirectory inside $HOME remains allowed.
	if got, err := ValidateMountRoot(safeSub, opts); err != nil || got == "" {
		t.Fatalf("expected safe vault subdirectory to pass, got %q err=%v", got, err)
	}
}

// P2 regression: SafeAppendInboxFile bounds heading length and rejects multiline/control headings.
func TestSafeAppendInboxHeadingBounds(t *testing.T) {
	vaultDir := filepath.Join(t.TempDir(), "HeadingVault")
	if err := os.MkdirAll(filepath.Join(vaultDir, "Inbox"), 0o755); err != nil {
		t.Fatal(err)
	}
	longHeading := strings.Repeat("a", maxAppendHeadingRunes+1)
	if _, _, _, err := SafeAppendInboxFile(vaultDir, "Inbox", "note.md", "body", "append", longHeading); err == nil {
		t.Fatal("expected overlong heading to be rejected")
	}
	if _, _, _, err := SafeAppendInboxFile(vaultDir, "Inbox", "note.md", "body", "append", "line1\nline2"); err == nil {
		t.Fatal("expected multiline heading to be rejected")
	}
}
