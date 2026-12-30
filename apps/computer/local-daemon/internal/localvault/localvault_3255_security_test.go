package localvault

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func Test3255HardlinkBlockedAcrossReadReindexSearchAndInbox(t *testing.T) {
	ctx := context.Background()
	outsideDir := t.TempDir()
	outsideSecret := filepath.Join(outsideDir, "secret.md")
	const secretToken = "TopSecretVaultEscape999"
	const secretBody = "# Outside Secret\n\n" + secretToken + "\n"
	if err := os.WriteFile(outsideSecret, []byte(secretBody), 0o600); err != nil {
		t.Fatal(err)
	}

	vaultDir := createTestVault(t, true)
	if err := os.MkdirAll(filepath.Join(vaultDir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(vaultDir, "Inbox"), 0o755); err != nil {
		t.Fatal(err)
	}

	const normalToken = "NormalSingleLinkVaultNote777"
	normalNote := filepath.Join(vaultDir, "normal.md")
	if err := os.WriteFile(normalNote, []byte("# Normal Note\n\n"+normalToken+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vaultDir, "sub", "nested.md"), []byte("# Nested\n\nNestedNormalBody555\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vaultDir, "Inbox", "inbox_ok.md"), []byte("# Inbox OK\n\nInboxBody111\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	hardTop := filepath.Join(vaultDir, "hard_escape.md")
	hardNested := filepath.Join(vaultDir, "sub", "nested_hard.md")
	hardInbox := filepath.Join(vaultDir, "Inbox", "inbox_hard.md")
	for _, dst := range []string{hardTop, hardNested, hardInbox} {
		if err := os.Link(outsideSecret, dst); err != nil {
			t.Fatalf("os.Link(%s, %s): %v", outsideSecret, dst, err)
		}
	}

	// Verify singleLinkFile handle semantics directly.
	if singleLinkFile(nil) {
		t.Fatal("singleLinkFile(nil) = true, want false")
	}
	nf, err := os.Open(normalNote)
	if err != nil {
		t.Fatal(err)
	}
	if !singleLinkFile(nf) {
		_ = nf.Close()
		t.Fatal("singleLinkFile rejected normal single-link file")
	}
	if err := nf.Close(); err != nil {
		t.Fatal(err)
	}
	if singleLinkFile(nf) {
		t.Fatal("singleLinkFile accepted closed file handle")
	}
	df, err := os.Open(vaultDir)
	if err != nil {
		t.Fatal(err)
	}
	dirOK := singleLinkFile(df)
	_ = df.Close()
	if dirOK {
		t.Fatal("singleLinkFile accepted directory handle")
	}
	hf, err := os.Open(hardTop)
	if err != nil {
		t.Fatal(err)
	}
	hardOK := singleLinkFile(hf)
	_ = hf.Close()
	if hardOK {
		t.Fatal("singleLinkFile accepted hard-linked file")
	}

	canonRoot, err := ValidateMountRoot(vaultDir)
	if err != nil {
		t.Fatalf("ValidateMountRoot(%s): %v", vaultDir, err)
	}

	// Direct SafeReadFile and SafeResolveFile must reject hardlinks.
	for _, badRel := range []string{"hard_escape.md", "sub/nested_hard.md", "Inbox/inbox_hard.md"} {
		if data, _, rerr := SafeReadFile(canonRoot, badRel, 0); rerr == nil || len(data) != 0 {
			t.Fatalf("SafeReadFile(%q) unexpectedly succeeded: len=%d err=%v", badRel, len(data), rerr)
		} else {
			assertVaultErrCode(t, rerr, ErrCodeSymlinkEscape)
		}
		if _, _, serr := SafeResolveFile(canonRoot, badRel); serr == nil {
			t.Fatalf("SafeResolveFile(%q) unexpectedly succeeded", badRel)
		} else {
			assertVaultErrCode(t, serr, ErrCodeSymlinkEscape)
		}
	}

	// Normal single-link note reads cleanly via SafeReadFile.
	gotNormal, gotRel, err := SafeReadFile(canonRoot, "normal.md", 0)
	if err != nil || gotRel != "normal.md" || !strings.Contains(string(gotNormal), normalToken) {
		t.Fatalf("SafeReadFile(normal.md) failed: rel=%q data=%q err=%v", gotRel, string(gotNormal), err)
	}

	svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	st, err := svc.Mount(ctx, MountRequest{
		RootPath:        vaultDir,
		AccessMode:      AccessAppendInbox,
		WritableSubpath: "Inbox",
	})
	if err != nil {
		t.Fatalf("Mount: %v", err)
	}
	if st.NoteCount != 3 {
		t.Fatalf("expected 3 single-link notes indexed, got %d", st.NoteCount)
	}

	// Both full and incremental Reindex must continue excluding all hardlinks.
	for _, full := range []bool{true, false} {
		reRes, rerr := svc.Reindex(ctx, st.VaultID, full)
		if rerr != nil || len(reRes) != 1 || reRes[0].NoteCount != 3 {
			t.Fatalf("Reindex(full=%t) got %+v err=%v, want NoteCount=3", full, reRes, rerr)
		}
	}

	// Neither filename nor content nor all search modes may leak hard-linked files.
	for _, tc := range []struct{ mode, query string }{
		{"filename", "hard_escape"},
		{"filename", "nested_hard"},
		{"filename", "inbox_hard"},
		{"content", secretToken},
		{"all", "hard_escape"},
		{"all", secretToken},
		{"", secretToken},
	} {
		res, serr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Mode: tc.mode, Query: tc.query}, nil)
		if serr != nil || len(res.Hits) != 0 {
			t.Fatalf("Search(mode=%q query=%q) leaked hardlink: hits=%+v err=%v", tc.mode, tc.query, res.Hits, serr)
		}
	}

	// Normal single-link notes remain searchable across filename, content, and all modes.
	for _, tc := range []struct{ mode, query, wantPath string }{
		{"filename", "normal.md", "normal.md"},
		{"content", normalToken, "normal.md"},
		{"all", normalToken, "normal.md"},
		{"content", "NestedNormalBody555", "sub/nested.md"},
	} {
		res, serr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Mode: tc.mode, Query: tc.query}, nil)
		if serr != nil || len(res.Hits) != 1 || res.Hits[0].RelPath != tc.wantPath {
			t.Fatalf("Search(mode=%q query=%q) = %+v err=%v, want %q", tc.mode, tc.query, res.Hits, serr, tc.wantPath)
		}
	}

	// Service Read and ResolveFile must reject hardlinks.
	if _, rerr := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Path: "hard_escape.md"}, nil); rerr == nil {
		t.Fatal("svc.Read unexpectedly accepted hard_escape.md")
	} else {
		assertVaultErrCode(t, rerr, ErrCodeSymlinkEscape)
	}
	if _, ferr := svc.ResolveFile(ctx, st.VaultID, "hard_escape.md"); ferr == nil {
		t.Fatal("svc.ResolveFile unexpectedly accepted hard_escape.md")
	} else {
		assertVaultErrCode(t, ferr, ErrCodeSymlinkEscape)
	}

	// AppendInbox must reject hard-linked targets and leave outside secret untouched.
	if _, werr := svc.AppendInbox(ctx, AppendInboxRequest{
		Vault:        st.VaultID,
		RelativePath: "inbox_hard.md",
		Content:      "attempted-hardlink-overwrite",
	}, nil); werr == nil {
		t.Fatal("svc.AppendInbox unexpectedly wrote through hard-linked inbox file")
	} else {
		assertVaultErrCode(t, werr, ErrCodeSymlinkEscape)
	}
	afterSecret, err := os.ReadFile(outsideSecret)
	if err != nil || string(afterSecret) != secretBody {
		t.Fatalf("outside secret was modified through inbox hardlink: got %q err=%v", string(afterSecret), err)
	}

	// Normal inbox append still succeeds cleanly.
	if appRes, aerr := svc.AppendInbox(ctx, AppendInboxRequest{
		Vault:        st.VaultID,
		RelativePath: "inbox_ok.md",
		Content:      "LegitAppendLine",
	}, nil); aerr != nil || appRes.RelPath != "Inbox/inbox_ok.md" {
		t.Fatalf("normal AppendInbox failed: %+v err=%v", appRes, aerr)
	}
}

func Test3255ExistingNoteReplacedByHardlinkEvictedAndNotLeaked(t *testing.T) {
	ctx := context.Background()
	outsideDir := t.TempDir()
	vaultDir := createTestVault(t, true)

	const mutableToken = "MutableSingleLinkToken888"
	const swappedToken = "SwappedOutsideSecretToken444"
	mutablePath := filepath.Join(vaultDir, "mutable.md")
	swappedPath := filepath.Join(vaultDir, "swapped.md")
	keeperPath := filepath.Join(vaultDir, "keeper.md")

	if err := os.WriteFile(mutablePath, []byte("# Mutable\n\n"+mutableToken+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Make swapped.md and outsideSwapped identical byte length so mtime+size match after swap.
	initialSwapped := "# Initial\n\nInitialVaultSafeToken444\n"
	outsideSwappedBody := "# Secrets\n\n" + swappedToken + "\n"
	if len(initialSwapped) != len(outsideSwappedBody) {
		outsideSwappedBody = "# Secret!\n\n" + swappedToken + "\n"
	}
	if err := os.WriteFile(swappedPath, []byte(initialSwapped), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keeperPath, []byte("# Keeper\n\nLink to [[mutable]] and [[swapped]].\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	origInfo, err := os.Stat(swappedPath)
	if err != nil {
		t.Fatal(err)
	}
	outsideSwapped := filepath.Join(outsideDir, "outside_swapped.md")
	if err := os.WriteFile(outsideSwapped, []byte(outsideSwappedBody), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(outsideSwapped, origInfo.ModTime(), origInfo.ModTime()); err != nil {
		t.Fatal(err)
	}

	svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir})
	if err != nil {
		t.Fatalf("Mount: %v", err)
	}
	if st.NoteCount != 3 {
		t.Fatalf("initial NoteCount = %d, want 3", st.NoteCount)
	}

	// Case A: Add an external hardlink to an already-indexed note (same inode, same size & mtime).
	externalAlias := filepath.Join(outsideDir, "external_alias.md")
	if err := os.Link(mutablePath, externalAlias); err != nil {
		t.Fatalf("os.Link mutable -> external: %v", err)
	}

	// Case B: Replace an already-indexed note with a hardlink to an outside file (same mtime).
	if err := os.Remove(swappedPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(outsideSwapped, swappedPath); err != nil {
		t.Fatalf("os.Link outside -> swapped: %v", err)
	}

	// BEFORE Reindex (stale rows still in SQLite): Search, Read, Backlinks, and Outline must NOT leak either file.
	for _, tc := range []struct{ mode, query string }{
		{"content", mutableToken},
		{"filename", "mutable.md"},
		{"all", "mutable.md"},
		{"all", mutableToken},
		{"content", "InitialVaultSafeToken444"},
		{"content", swappedToken},
		{"filename", "swapped.md"},
		{"all", "swapped.md"},
		{"all", swappedToken},
	} {
		res, serr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Mode: tc.mode, Query: tc.query}, nil)
		if serr != nil || len(res.Hits) != 0 {
			t.Fatalf("stale pre-reindex Search(mode=%q query=%q) leaked hardlink: hits=%+v err=%v", tc.mode, tc.query, res.Hits, serr)
		}
	}
	for _, q := range []string{"mutable", "swapped"} {
		res, serr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Mode: "all", Query: q}, nil)
		if serr != nil {
			t.Fatalf("stale pre-reindex Search(mode=all query=%q): %v", q, serr)
		}
		for _, hit := range res.Hits {
			if hit.RelPath == "mutable.md" || hit.RelPath == "swapped.md" {
				t.Fatalf("stale pre-reindex Search(mode=all query=%q) leaked hard-linked note: %+v", q, hit)
			}
		}
	}
	for _, req := range []ReadRequest{
		{Vault: st.VaultID, Path: "mutable.md"},
		{Vault: st.VaultID, Wikilink: "[[mutable]]"},
		{Vault: st.VaultID, Path: "swapped.md"},
		{Vault: st.VaultID, Wikilink: "[[swapped]]"},
	} {
		if _, rerr := svc.Read(ctx, req, nil); rerr == nil {
			t.Fatalf("stale pre-reindex Read(%+v) unexpectedly succeeded", req)
		} else {
			assertVaultErrCode(t, rerr, ErrCodeSymlinkEscape, ErrCodeFileNotFound)
		}
	}
	if _, berr := svc.Backlinks(ctx, BacklinksRequest{Vault: st.VaultID, Path: "mutable.md"}, nil); berr == nil {
		t.Fatal("stale pre-reindex Backlinks(mutable.md) unexpectedly succeeded")
	} else {
		assertVaultErrCode(t, berr, ErrCodeSymlinkEscape, ErrCodeFileNotFound)
	}
	keeperLinks, err := svc.Backlinks(ctx, BacklinksRequest{Vault: st.VaultID, Path: "keeper.md", IncludeOutgoing: true}, nil)
	if err != nil {
		t.Fatalf("Backlinks(keeper.md): %v", err)
	}
	for _, out := range keeperLinks.Outgoing {
		if out.TargetRelPath == "mutable.md" || out.TargetRelPath == "swapped.md" {
			t.Fatalf("keeper outgoing backlinks leaked hard-linked target: %+v", out)
		}
	}
	outline, err := svc.Outline(ctx, OutlineRequest{Vault: st.VaultID}, nil)
	if err != nil {
		t.Fatalf("Outline: %v", err)
	}
	if outline.NoteCount != 1 {
		t.Fatalf("pre-reindex Outline NoteCount = %d, want 1 (only keeper.md); recent=%+v", outline.NoteCount, outline.RecentNotes)
	}

	// Incremental Reindex (full=false) MUST evict both hard-linked notes even with matching size/mtime.
	reRes, err := svc.Reindex(ctx, st.VaultID, false)
	if err != nil || len(reRes) != 1 {
		t.Fatalf("incremental Reindex failed: %+v err=%v", reRes, err)
	}
	if reRes[0].FilesRemoved != 2 || reRes[0].NoteCount != 1 {
		t.Fatalf("incremental Reindex = %+v, want FilesRemoved=2 NoteCount=1", reRes[0])
	}

	// Removing externalAlias restores NumberOfLinks == 1 so mutable.md re-indexes and searches cleanly.
	if err := os.Remove(externalAlias); err != nil {
		t.Fatal(err)
	}
	reRes2, err := svc.Reindex(ctx, st.VaultID, false)
	if err != nil || len(reRes2) != 1 || reRes2[0].NoteCount != 2 {
		t.Fatalf("post-unlink Reindex = %+v err=%v, want NoteCount=2", reRes2, err)
	}
	restoredHits, err := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Mode: "content", Query: mutableToken}, nil)
	if err != nil || len(restoredHits.Hits) != 1 || restoredHits.Hits[0].RelPath != "mutable.md" {
		t.Fatalf("restored single-link note not searchable: hits=%+v err=%v", restoredHits.Hits, err)
	}
}

func Test3255ValidateMountRootRejectsSymlinksAndNeverPersistsRegistry(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX symlink mount-root tests run on Unix; Windows uses real mklink /J in localvault_3255_windows_test.go")
	}

	ctx := context.Background()
	fakeHome := t.TempDir()
	sshDir := filepath.Join(fakeHome, ".ssh")
	if err := os.MkdirAll(sshDir, 0o700); err != nil {
		t.Fatal(err)
	}
	realVault := filepath.Join(fakeHome, "NotesVault")
	if err := os.MkdirAll(filepath.Join(realVault, "SubVault"), 0o755); err != nil {
		t.Fatal(err)
	}

	linkBase := t.TempDir()
	linkToSSH := filepath.Join(linkBase, "vault-link-ssh")
	if err := os.Symlink(sshDir, linkToSSH); err != nil {
		t.Fatal(err)
	}
	linkToBenign := filepath.Join(linkBase, "vault-link-benign")
	if err := os.Symlink(realVault, linkToBenign); err != nil {
		t.Fatal(err)
	}
	linkParent := filepath.Join(linkBase, "vault-link-parent")
	if err := os.Symlink(realVault, linkParent); err != nil {
		t.Fatal(err)
	}

	opts := MountValidationOptions{HomeDir: fakeHome}
	stateDir := t.TempDir()
	svc, err := NewService(ServiceOptions{
		StateDirectory: stateDir,
		Validation:     opts,
		DisableWatcher: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	rejectedRoots := []struct {
		name string
		path string
	}{
		{"direct_symlink_to_ssh", linkToSSH},
		{"direct_symlink_to_ssh_trailing_slash", linkToSSH + string(filepath.Separator)},
		{"direct_symlink_to_benign_dir", linkToBenign},
		{"direct_symlink_to_benign_trailing_slash", linkToBenign + string(filepath.Separator)},
		{"user_symlink_ancestor_dir", filepath.Join(linkParent, "SubVault")},
	}
	for _, tc := range rejectedRoots {
		t.Run(tc.name, func(t *testing.T) {
			if got, verr := ValidateMountRoot(tc.path, opts); verr == nil {
				t.Fatalf("ValidateMountRoot(%q) unexpectedly succeeded: %q", tc.path, got)
			} else {
				assertVaultErrCode(t, verr, ErrCodeSensitivePath)
			}
			if _, merr := svc.Mount(ctx, MountRequest{RootPath: tc.path}); merr == nil {
				t.Fatalf("svc.Mount(%q) unexpectedly succeeded", tc.path)
			} else {
				assertVaultErrCode(t, merr, ErrCodeSensitivePath)
			}
		})
	}

	// Verify registry.json never persisted any rejected mount.
	if listed := svc.List(ctx, true); len(listed) != 0 {
		t.Fatalf("expected 0 mounted vaults after rejected mounts, got %+v", listed)
	}
	registryPath := filepath.Join(stateDir, "local-vaults", "registry.json")
	if raw, rerr := os.ReadFile(registryPath); rerr == nil {
		var reg persistedRegistry
		if uerr := json.Unmarshal(raw, &reg); uerr != nil {
			t.Fatalf("invalid registry.json: %v", uerr)
		}
		if len(reg.Vaults) != 0 {
			t.Fatalf("rejected symlink mount leaked into registry.json: %+v", reg.Vaults)
		}
	} else if !errors.Is(rerr, os.ErrNotExist) {
		t.Fatalf("unexpected error reading registry.json: %v", rerr)
	}

	// Legitimate real directory (including under macOS /var -> /private/var temp dir) MUST still pass.
	resolved, err := ValidateMountRoot(realVault, opts)
	if err != nil || resolved == "" {
		t.Fatalf("ValidateMountRoot(realVault) failed: resolved=%q err=%v", resolved, err)
	}
	mounted, err := svc.Mount(ctx, MountRequest{RootPath: realVault})
	if err != nil || mounted.VaultID == "" {
		t.Fatalf("svc.Mount(realVault) failed: %+v err=%v", mounted, err)
	}
}

func Test3255WindowsClassificationAndFinalPathLogic(t *testing.T) {
	t.Run("handle_link_state_classifier", func(t *testing.T) {
		cases := []struct {
			name     string
			fileType uint32
			attrs    uint32
			links    uint32
			wantOK   bool
		}{
			{"single_link_regular_disk_file", winFileTypeDisk, 0x20, 1, true},
			{"hardlink_two_links", winFileTypeDisk, 0x20, 2, false},
			{"zero_links_fail_closed", winFileTypeDisk, 0x20, 0, false},
			{"reparse_point_rejected", winFileTypeDisk, winFileAttrReparsePoint, 1, false},
			{"directory_rejected", winFileTypeDisk, winFileAttrDirectory, 1, false},
			{"device_rejected", winFileTypeDisk, winFileAttrDevice, 1, false},
			{"non_disk_pipe_rejected", 3, 0x20, 1, false},
			{"non_disk_char_rejected", 2, 0x20, 1, false},
			{"non_disk_unknown_rejected", 0, 0x20, 1, false},
		}
		for _, tc := range cases {
			state := classifyWindowsHandleLinkState(tc.fileType, tc.attrs, tc.links)
			got := isSingleLinkFileState(state, nil)
			if got != tc.wantOK {
				t.Errorf("%s: got %t, want %t (state=%+v)", tc.name, got, tc.wantOK, state)
			}
		}
		valid := classifyWindowsHandleLinkState(winFileTypeDisk, 0x20, 1)
		if isSingleLinkFileState(valid, errors.New("win32 query failed")) {
			t.Fatal("isSingleLinkFileState must fail closed on non-nil error")
		}
		if checkSingleLinkFile(nil, func(*os.File) (openFileLinkState, error) { return valid, nil }) {
			t.Fatal("checkSingleLinkFile(nil, ...) must return false")
		}
	})

	t.Run("mount_attribute_reparse_classifier", func(t *testing.T) {
		cases := []struct {
			name        string
			mode        os.FileMode
			attrs       uint32
			attrErr     error
			wantReparse bool
			wantDir     bool
		}{
			{
				name:        "go127_junction_irregular_reparse",
				mode:        os.ModeIrregular,
				attrs:       winFileAttrDirectory | winFileAttrReparsePoint,
				wantReparse: true,
				wantDir:     false,
			},
			{
				name:        "windows_dir_symlink",
				mode:        os.ModeSymlink,
				attrs:       winFileAttrDirectory | winFileAttrReparsePoint,
				wantReparse: true,
				wantDir:     false,
			},
			{
				name:        "reparse_flag_even_with_mode_dir",
				mode:        os.ModeDir | 0o755,
				attrs:       winFileAttrDirectory | winFileAttrReparsePoint,
				wantReparse: true,
				wantDir:     false,
			},
			{
				name:        "attr_query_error_fails_closed",
				mode:        os.ModeDir | 0o755,
				attrs:       winFileAttrDirectory,
				attrErr:     errors.New("access denied"),
				wantReparse: true,
				wantDir:     false,
			},
			{
				name:        "normal_ntfs_directory",
				mode:        os.ModeDir | 0o755,
				attrs:       winFileAttrDirectory,
				wantReparse: false,
				wantDir:     true,
			},
			{
				name:        "regular_file_not_dir",
				mode:        0o644,
				attrs:       0x20,
				wantReparse: false,
				wantDir:     false,
			},
		}
		for _, tc := range cases {
			gotReparse, gotDir := classifyWindowsMountAttributes(tc.mode, tc.attrs, tc.attrErr)
			if gotReparse != tc.wantReparse || gotDir != tc.wantDir {
				t.Errorf("%s: got (reparse=%t, dir=%t), want (reparse=%t, dir=%t)",
					tc.name, gotReparse, gotDir, tc.wantReparse, tc.wantDir)
			}
		}
	})

	t.Run("normalize_windows_final_path", func(t *testing.T) {
		good := map[string]string{
			`\\?\C:\Windows`:              `C:\Windows`,
			`\\?\C:\Users\alice\.ssh`:     `C:\Users\alice\.ssh`,
			`\\?\UNC\filesrv\share\vault`: `\\filesrv\share\vault`,
			`D:\Vaults\Work`:              `D:\Vaults\Work`,
		}
		for raw, want := range good {
			got, err := normalizeWindowsFinalPath(raw)
			if err != nil || got != want {
				t.Errorf("normalizeWindowsFinalPath(%q) = (%q, %v), want (%q, nil)", raw, got, err, want)
			}
		}
		bad := []string{
			"",
			"\\??\\C:\\Windows",
			`\\?\Volume{1234}\Windows`,
			`\\?\C:\Users\alice\note.md:stream`,
			"\\\\?\\C:\\bad\x00path",
			`\\?\UNC\onlyserver`,
		}
		for _, raw := range bad {
			if got, err := normalizeWindowsFinalPath(raw); err == nil {
				t.Errorf("normalizeWindowsFinalPath(%q) = %q, want error", raw, got)
			}
		}
	})

	t.Run("windows_opened_root_handle_classifier", func(t *testing.T) {
		id, err := classifyWindowsOpenedRootHandle(winFileTypeDisk, winFileAttrDirectory, 0x11223344, 0x55, 0x66)
		if err != nil || !id.valid || id.volumeOrDev != 0x11223344 || id.indexHigh != 0x55 || id.indexLow != 0x66 {
			t.Fatalf("valid disk dir handle = (%+v, %v)", id, err)
		}
		badCases := []struct {
			name     string
			fileType uint32
			attrs    uint32
		}{
			{"reparse_dir", winFileTypeDisk, winFileAttrDirectory | winFileAttrReparsePoint},
			{"device_dir", winFileTypeDisk, winFileAttrDirectory | winFileAttrDevice},
			{"non_directory_file", winFileTypeDisk, 0x20},
			{"non_disk_pipe", 3, winFileAttrDirectory},
			{"non_disk_unknown", 0, winFileAttrDirectory},
		}
		for _, tc := range badCases {
			if got, err := classifyWindowsOpenedRootHandle(tc.fileType, tc.attrs, 1, 2, 3); err == nil || got.valid {
				t.Errorf("%s unexpectedly accepted: id=%+v err=%v", tc.name, got, err)
			}
		}
	})
}

func Test3255RootReplacementTOCTOUAndIdentitySwapFailClosed(t *testing.T) {
	ctx := context.Background()

	t.Run("mounted_root_replaced_with_symlink_fails_closed", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("POSIX symlink root replacement covered on Unix; Windows uses real mklink /J in localvault_3255_windows_test.go")
		}
		vaultDir := createTestVault(t, true)
		if err := os.MkdirAll(filepath.Join(vaultDir, "Inbox"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(vaultDir, "note.md"), []byte("# Original\n\nOriginalNoteBody101\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(vaultDir, "Inbox", "inbox.md"), []byte("# Inbox\n\nOriginalInbox101\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		outsideDir := filepath.Join(t.TempDir(), "OutsideVault")
		if err := os.MkdirAll(filepath.Join(outsideDir, "Inbox"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(outsideDir, "note.md"), []byte("# Outside\n\nOutsideReplacementSecret999\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		const outsideInboxOrig = "# Outside Inbox\n\nUntouchedOutsideInbox999\n"
		outsideInboxPath := filepath.Join(outsideDir, "Inbox", "inbox.md")
		if err := os.WriteFile(outsideInboxPath, []byte(outsideInboxOrig), 0o600); err != nil {
			t.Fatal(err)
		}

		svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
		if err != nil {
			t.Fatal(err)
		}
		defer svc.Close()

		st, err := svc.Mount(ctx, MountRequest{
			RootPath:        vaultDir,
			AccessMode:      AccessAppendInbox,
			WritableSubpath: "Inbox",
		})
		if err != nil {
			t.Fatalf("Mount: %v", err)
		}
		if readRes, rerr := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Path: "note.md"}, nil); rerr != nil || !strings.Contains(readRes.Content, "OriginalNoteBody101") {
			t.Fatalf("baseline Read failed: %+v err=%v", readRes, rerr)
		}

		// Replace the mounted vault root directory with a symlink to outsideDir.
		backupDir := st.RootPath + "-orig-backup"
		if err := os.Rename(st.RootPath, backupDir); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outsideDir, st.RootPath); err != nil {
			t.Fatal(err)
		}

		if readRes, rerr := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Path: "note.md"}, nil); rerr == nil || readRes.Content != "" {
			t.Fatalf("Service.Read succeeded after symlink root replacement: %+v", readRes)
		} else {
			assertVaultErrCode(t, rerr, ErrCodeSymlinkEscape)
		}
		if _, ferr := svc.ResolveFile(ctx, st.VaultID, "note.md"); ferr == nil {
			t.Fatal("Service.ResolveFile succeeded after symlink root replacement")
		} else {
			assertVaultErrCode(t, ferr, ErrCodeSymlinkEscape)
		}
		if _, aerr := svc.AppendInbox(ctx, AppendInboxRequest{Vault: st.VaultID, RelativePath: "inbox.md", Content: "injected"}, nil); aerr == nil {
			t.Fatal("Service.AppendInbox succeeded after symlink root replacement")
		} else {
			assertVaultErrCode(t, aerr, ErrCodeSymlinkEscape)
		}
		for _, mode := range []string{"filename", "content", "all"} {
			if _, serr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Mode: mode, Query: "note"}, nil); serr == nil {
				t.Fatalf("Service.Search(mode=%q) succeeded after symlink root replacement", mode)
			}
		}
		if _, rerr := svc.Reindex(ctx, st.VaultID, false); rerr == nil {
			t.Fatal("Service.Reindex succeeded after symlink root replacement")
		}
		if _, oerr := svc.Outline(ctx, OutlineRequest{Vault: st.VaultID}, nil); oerr == nil {
			t.Fatal("Service.Outline succeeded after symlink root replacement")
		}
		if _, berr := svc.Backlinks(ctx, BacklinksRequest{Vault: st.VaultID, Path: "note.md"}, nil); berr == nil {
			t.Fatal("Service.Backlinks succeeded after symlink root replacement")
		}
		if curStatus, serr := svc.Status(ctx, st.VaultID, false); serr != nil || curStatus.Status != "missing" {
			t.Fatalf("Service.Status after symlink root replacement = %+v err=%v, want missing", curStatus, serr)
		}

		// Standalone SafeReadFile, SafeResolveFile, and unlocked inbox append must also reject symlink root.
		if data, _, rerr := SafeReadFile(st.RootPath, "note.md", 0); rerr == nil || len(data) != 0 {
			t.Fatalf("SafeReadFile succeeded on symlink root: len=%d err=%v", len(data), rerr)
		} else {
			assertVaultErrCode(t, rerr, ErrCodeSymlinkEscape)
		}
		if _, _, ferr := SafeResolveFile(st.RootPath, "note.md"); ferr == nil {
			t.Fatal("SafeResolveFile succeeded on symlink root")
		} else {
			assertVaultErrCode(t, ferr, ErrCodeSymlinkEscape)
		}
		if _, _, _, uerr := safeAppendInboxUnlocked(st.RootPath, "Inbox", "inbox.md", "Inbox/inbox.md", "injected", "append", ""); uerr == nil {
			t.Fatal("safeAppendInboxUnlocked succeeded on symlink root")
		} else {
			assertVaultErrCode(t, uerr, ErrCodeSymlinkEscape)
		}
		if gotOutside, err := os.ReadFile(outsideInboxPath); err != nil || string(gotOutside) != outsideInboxOrig {
			t.Fatalf("outside inbox file was mutated through symlink root: %q err=%v", string(gotOutside), err)
		}

		// Standalone SafeAppendInboxFile targeting a symlink to a sensitive system directory must also fail closed.
		if _, statErr := os.Stat("/etc"); statErr == nil {
			etcLink := filepath.Join(t.TempDir(), "etc-link")
			if err := os.Symlink("/etc", etcLink); err != nil {
				t.Fatal(err)
			}
			if _, _, _, aerr := SafeAppendInboxFile(etcLink, "Inbox", "pwn.md", "bad", "append", ""); aerr == nil {
				t.Fatal("SafeAppendInboxFile unexpectedly accepted symlink to /etc")
			} else {
				assertVaultErrCode(t, aerr, ErrCodeSensitivePath)
			}
		}
	})

	t.Run("mounted_root_swapped_with_different_real_dir_inode_fails_closed", func(t *testing.T) {
		vaultDir := createTestVault(t, true)
		if err := os.MkdirAll(filepath.Join(vaultDir, "Inbox"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(vaultDir, "note.md"), []byte("# Original\n\nOriginalInodeBody202\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(vaultDir, "Inbox", "inbox.md"), []byte("# Inbox\n\nOriginalInodeInbox202\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
		if err != nil {
			t.Fatal(err)
		}
		defer svc.Close()

		st, err := svc.Mount(ctx, MountRequest{
			RootPath:        vaultDir,
			AccessMode:      AccessAppendInbox,
			WritableSubpath: "Inbox",
		})
		if err != nil {
			t.Fatalf("Mount: %v", err)
		}
		origRootID := svc.vaults[st.VaultID].rootID
		if !origRootID.valid {
			t.Fatal("expected valid recorded mount-time root identity")
		}

		// Rename the mounted directory aside and create a brand-new real directory at the same path.
		backupDir := st.RootPath + "-inode-backup"
		if err := os.Rename(st.RootPath, backupDir); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(st.RootPath, "Inbox"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(st.RootPath, "note.md"), []byte("# Swapped\n\nSwappedDirSecret888\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		const swappedInboxOrig = "# Swapped Inbox\n\nUntouchedSwappedInbox888\n"
		swappedInboxPath := filepath.Join(st.RootPath, "Inbox", "inbox.md")
		if err := os.WriteFile(swappedInboxPath, []byte(swappedInboxOrig), 0o600); err != nil {
			t.Fatal(err)
		}

		if readRes, rerr := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Path: "note.md"}, nil); rerr == nil || readRes.Content != "" {
			t.Fatalf("Service.Read succeeded after directory inode swap: %+v", readRes)
		} else {
			assertVaultErrCode(t, rerr, ErrCodeSymlinkEscape)
		}
		if _, ferr := svc.ResolveFile(ctx, st.VaultID, "note.md"); ferr == nil {
			t.Fatal("Service.ResolveFile succeeded after directory inode swap")
		} else {
			assertVaultErrCode(t, ferr, ErrCodeSymlinkEscape)
		}
		if _, aerr := svc.AppendInbox(ctx, AppendInboxRequest{Vault: st.VaultID, RelativePath: "inbox.md", Content: "injected"}, nil); aerr == nil {
			t.Fatal("Service.AppendInbox succeeded after directory inode swap")
		} else {
			assertVaultErrCode(t, aerr, ErrCodeSymlinkEscape)
		}
		for _, mode := range []string{"filename", "content", "all"} {
			if _, serr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Mode: mode, Query: "note"}, nil); serr == nil {
				t.Fatalf("Service.Search(mode=%q) succeeded after directory inode swap", mode)
			}
		}
		if _, rerr := svc.Reindex(ctx, st.VaultID, false); rerr == nil {
			t.Fatal("Service.Reindex succeeded after directory inode swap")
		}
		if _, oerr := svc.Outline(ctx, OutlineRequest{Vault: st.VaultID}, nil); oerr == nil {
			t.Fatal("Service.Outline succeeded after directory inode swap")
		}
		if _, berr := svc.Backlinks(ctx, BacklinksRequest{Vault: st.VaultID, Path: "note.md"}, nil); berr == nil {
			t.Fatal("Service.Backlinks succeeded after directory inode swap")
		}
		if curStatus, serr := svc.Status(ctx, st.VaultID, false); serr != nil || curStatus.Status != "missing" {
			t.Fatalf("Service.Status after directory inode swap = %+v err=%v, want missing", curStatus, serr)
		}
		if _, merr := svc.Mount(ctx, MountRequest{RootPath: st.RootPath}); merr == nil {
			t.Fatal("Service.Mount idempotent remount succeeded after directory inode swap")
		} else {
			assertVaultErrCode(t, merr, ErrCodeSymlinkEscape)
		}
		if _, _, _, uerr := safeAppendInboxUnlockedVerified(st.RootPath, origRootID, &MountValidationOptions{}, "Inbox", "inbox.md", "Inbox/inbox.md", "injected", "append", ""); uerr == nil {
			t.Fatal("safeAppendInboxUnlockedVerified succeeded with stale root identity")
		} else {
			assertVaultErrCode(t, uerr, ErrCodeSymlinkEscape)
		}
		if gotSwapped, err := os.ReadFile(swappedInboxPath); err != nil || string(gotSwapped) != swappedInboxOrig {
			t.Fatalf("swapped inbox file was mutated after identity mismatch: %q err=%v", string(gotSwapped), err)
		}
	})
}
