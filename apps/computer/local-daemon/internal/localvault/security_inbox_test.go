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
)

func TestSafeAppendInboxRelativeSymlinkDirPrefixesFailClosed(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}
	ctx := context.Background()
	vaultDir := createTestVault(t, true)
	obsidianAppPath := filepath.Join(vaultDir, ".obsidian", "app.json")
	obsidianBefore, err := os.ReadFile(obsidianAppPath)
	if err != nil {
		t.Fatal(err)
	}

	inboxDir := filepath.Join(vaultDir, "Inbox")
	realDir := filepath.Join(inboxDir, "realdir")
	nestedDir := filepath.Join(inboxDir, "nested")
	if err := os.MkdirAll(realDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(nestedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	existingPath := filepath.Join(realDir, "existing.md")
	const existingOriginal = "ORIGINAL_REALDIR_NOTE\n"
	if err := os.WriteFile(existingPath, []byte(existingOriginal), 0o644); err != nil {
		t.Fatal(err)
	}

	// Relative intra-vault symlink directory pointing into hidden .obsidian.
	if err := os.Symlink("../.obsidian", filepath.Join(inboxDir, "linkdir-obsidian")); err != nil {
		t.Fatal(err)
	}
	// Relative intra-inbox symlink directory pointing to sibling realdir.
	if err := os.Symlink("realdir", filepath.Join(inboxDir, "linkdir-real")); err != nil {
		t.Fatal(err)
	}
	// Nested relative symlinks targeting sibling realdir and hidden .obsidian.
	if err := os.Symlink("../realdir", filepath.Join(nestedDir, "linksub")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../../.obsidian", filepath.Join(nestedDir, "linkobs")); err != nil {
		t.Fatal(err)
	}
	// Relative intra-inbox file symlink.
	if err := os.Symlink("existing.md", filepath.Join(realDir, "linkfile.md")); err != nil {
		t.Fatal(err)
	}

	svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()

	st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir, Label: "RelSymlinkVault"})
	if err != nil {
		t.Fatalf("Mount: %v", err)
	}
	if _, err := svc.UpdateAccess(ctx, AccessUpdateRequest{
		VaultID:         st.VaultID,
		AccessMode:      AccessAppendInbox,
		WritableSubpath: "Inbox",
	}); err != nil {
		t.Fatalf("UpdateAccess: %v", err)
	}

	relTargets := []string{
		"linkdir-obsidian/pwn.md",
		"Inbox/linkdir-obsidian/pwn.md",
		"linkdir-real/existing.md",
		"Inbox/linkdir-real/existing.md",
		"linkdir-real/new-via-link.md",
		"nested/linksub/existing.md",
		"nested/linkobs/pwn.md",
		"realdir/linkfile.md",
	}
	for _, mode := range []string{"append", "create_only"} {
		for _, target := range relTargets {
			_, _, _, err := SafeAppendInboxFile(vaultDir, "Inbox", target, "malicious payload", mode, "")
			assertVaultErrCode(t, err, ErrCodeSymlinkEscape)

			_, svcErr := svc.AppendInbox(ctx, AppendInboxRequest{
				Vault:        st.VaultID,
				RelativePath: target,
				Content:      "malicious payload",
				Mode:         mode,
			}, nil)
			assertVaultErrCode(t, svcErr, ErrCodeSymlinkEscape)
		}
	}

	// Also verify replacing Inbox itself with a relative symlink to .obsidian fails closed.
	vault2 := createTestVault(t, true)
	st2, err := svc.Mount(ctx, MountRequest{RootPath: vault2, Label: "InboxRootSymlinkVault"})
	if err != nil {
		t.Fatalf("Mount vault2: %v", err)
	}
	if _, err := svc.UpdateAccess(ctx, AccessUpdateRequest{
		VaultID:         st2.VaultID,
		AccessMode:      AccessAppendInbox,
		WritableSubpath: "Inbox",
	}); err != nil {
		t.Fatalf("UpdateAccess vault2: %v", err)
	}
	if err := os.Symlink(".obsidian", filepath.Join(vault2, "Inbox")); err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"append", "create_only"} {
		_, _, _, err := SafeAppendInboxFile(vault2, "Inbox", "pwn.md", "malicious payload", mode, "")
		assertVaultErrCode(t, err, ErrCodeSymlinkEscape)
		_, svcErr := svc.AppendInbox(ctx, AppendInboxRequest{
			Vault:        st2.VaultID,
			RelativePath: "Inbox/pwn.md",
			Content:      "malicious payload",
			Mode:         mode,
		}, nil)
		assertVaultErrCode(t, svcErr, ErrCodeSymlinkEscape)
	}

	// Confirm .obsidian and realdir files were never touched.
	obsidianAfter, err := os.ReadFile(obsidianAppPath)
	if err != nil || string(obsidianAfter) != string(obsidianBefore) {
		t.Fatalf(".obsidian/app.json changed: err=%v", err)
	}
	for _, untouched := range []string{
		filepath.Join(vaultDir, ".obsidian", "pwn.md"),
		filepath.Join(vault2, ".obsidian", "pwn.md"),
		filepath.Join(realDir, "new-via-link.md"),
	} {
		if _, err := os.Lstat(untouched); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected %s not to exist, lstat err=%v", untouched, err)
		}
	}
	existingAfter, err := os.ReadFile(existingPath)
	if err != nil || string(existingAfter) != existingOriginal {
		t.Fatalf("realdir/existing.md was unexpectedly modified: %q err=%v", string(existingAfter), err)
	}
}

func TestConcurrentAppendInboxNeverExceedsMaxNoteFileBytes(t *testing.T) {
	ctx := context.Background()
	vaultDir := createTestVault(t, true)
	realDir := filepath.Join(vaultDir, "Inbox", "realdir")
	if err := os.MkdirAll(realDir, 0o755); err != nil {
		t.Fatal(err)
	}
	hasSymlinks := runtime.GOOS != "windows"
	var symlinkVaultDir string
	if hasSymlinks {
		if err := os.Symlink("realdir", filepath.Join(vaultDir, "Inbox", "linkdir")); err != nil {
			t.Fatal(err)
		}
		symlinkVaultDir = filepath.Join(t.TempDir(), "vault-alias")
		if err := os.Symlink(vaultDir, symlinkVaultDir); err != nil {
			t.Fatal(err)
		}
	}

	svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()

	st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir, Label: "MaxBytesRaceVault"})
	if err != nil {
		t.Fatalf("Mount: %v", err)
	}
	if _, err := svc.UpdateAccess(ctx, AccessUpdateRequest{
		VaultID:         st.VaultID,
		AccessMode:      AccessAppendInbox,
		WritableSubpath: "Inbox",
	}); err != nil {
		t.Fatalf("UpdateAccess: %v", err)
	}

	// Pre-populate each round's note to MaxNoteFileBytes - 200 KiB and race
	// concurrent 128 KiB writers across canonical paths, vault-root aliases,
	// and relative symlink aliases. At most one writer fits; size must never
	// exceed MaxNoteFileBytes.
	caseInsensitiveFS := probeCaseInsensitiveFS(t)
	seedData := strings.Repeat("a", MaxNoteFileBytes-200*1024) + "\n"
	chunkPayload := strings.Repeat("b", 128*1024)

	const rounds = 20
	const serviceRounds = 4
	for round := 0; round < rounds; round++ {
		noteName := fmt.Sprintf("bounded-%d.md", round)
		notePath := filepath.Join(realDir, noteName)
		if err := os.WriteFile(notePath, []byte(seedData), 0o644); err != nil {
			t.Fatal(err)
		}

		includeService := round < serviceRounds
		start := make(chan struct{})
		var wg sync.WaitGroup
		type outcome struct {
			viaSymlink bool
			err        error
		}
		var outcomes []outcome
		var mu sync.Mutex
		runWorker := func(viaSymlink bool, fn func() error) {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				err := fn()
				mu.Lock()
				outcomes = append(outcomes, outcome{viaSymlink: viaSymlink, err: err})
				mu.Unlock()
			}()
		}

		// Valid canonical writers via different path spellings + vault-root alias.
		runWorker(false, func() error {
			_, _, _, err := SafeAppendInboxFile(vaultDir, "Inbox", "realdir/"+noteName, chunkPayload, "append", "")
			return err
		})
		runWorker(false, func() error {
			_, _, _, err := SafeAppendInboxFile(vaultDir, "Inbox", "Inbox/realdir/"+noteName, chunkPayload, "append", "")
			return err
		})
		runWorker(false, func() error {
			target := "realdir/" + noteName
			if caseInsensitiveFS {
				target = "RealDir/" + strings.ToUpper(noteName)
			}
			_, _, _, err := SafeAppendInboxFile(vaultDir, "Inbox", target, chunkPayload, "append", "")
			return err
		})
		runWorker(false, func() error {
			root := vaultDir
			if hasSymlinks {
				root = symlinkVaultDir
			}
			_, _, _, err := SafeAppendInboxFile(root, "Inbox", "realdir/"+noteName, chunkPayload, "append", "")
			return err
		})
		if includeService {
			runWorker(false, func() error {
				_, err := svc.AppendInbox(ctx, AppendInboxRequest{
					Vault:        st.VaultID,
					RelativePath: "realdir/" + noteName,
					Content:      chunkPayload,
					Mode:         "append",
				}, nil)
				return err
			})
			runWorker(false, func() error {
				_, err := svc.AppendInbox(ctx, AppendInboxRequest{
					Vault:        st.VaultID,
					RelativePath: "Inbox/realdir/" + noteName,
					Content:      chunkPayload,
					Mode:         "append",
				}, nil)
				return err
			})
		}

		if hasSymlinks {
			runWorker(true, func() error {
				_, _, _, err := SafeAppendInboxFile(vaultDir, "Inbox", "linkdir/"+noteName, chunkPayload, "append", "")
				return err
			})
			runWorker(true, func() error {
				_, _, _, err := SafeAppendInboxFile(vaultDir, "Inbox", "Inbox/linkdir/"+noteName, chunkPayload, "append", "")
				return err
			})
			if includeService {
				runWorker(true, func() error {
					_, err := svc.AppendInbox(ctx, AppendInboxRequest{
						Vault:        st.VaultID,
						RelativePath: "linkdir/" + noteName,
						Content:      chunkPayload,
						Mode:         "append",
					}, nil)
					return err
				})
				runWorker(true, func() error {
					_, err := svc.AppendInbox(ctx, AppendInboxRequest{
						Vault:        st.VaultID,
						RelativePath: "Inbox/linkdir/" + noteName,
						Content:      chunkPayload,
						Mode:         "append",
					}, nil)
					return err
				})
			}
		}

		close(start)
		wg.Wait()

		succeeded := 0
		for _, out := range outcomes {
			if out.viaSymlink {
				assertVaultErrCode(t, out.err, ErrCodeSymlinkEscape)
				continue
			}
			if out.err == nil {
				succeeded++
				continue
			}
			assertVaultErrCode(t, out.err, ErrCodeFileTooLarge)
		}
		if succeeded != 1 {
			t.Fatalf("round %d expected exactly 1 bounded append winner, got %d", round, succeeded)
		}
		info, err := os.Stat(notePath)
		if err != nil {
			t.Fatalf("round %d stat %s: %v", round, notePath, err)
		}
		if info.Size() > MaxNoteFileBytes {
			t.Fatalf("round %d note size %d exceeded MaxNoteFileBytes (%d)", round, info.Size(), MaxNoteFileBytes)
		}
	}
}

func TestVerifyInboxPathPrefixesCanonicalLockKey(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}
	vaultDir := createTestVault(t, true)
	realDir := filepath.Join(vaultDir, "Inbox", "realdir")
	if err := os.MkdirAll(realDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("realdir", filepath.Join(vaultDir, "Inbox", "linkdir")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../.obsidian", filepath.Join(vaultDir, "Inbox", "obsdir")); err != nil {
		t.Fatal(err)
	}
	vaultAlias := filepath.Join(t.TempDir(), "vault-link")
	if err := os.Symlink(vaultDir, vaultAlias); err != nil {
		t.Fatal(err)
	}

	canonA, err := resolveCanonicalVaultRoot(vaultDir)
	if err != nil {
		t.Fatalf("resolveCanonicalVaultRoot(vaultDir): %v", err)
	}
	canonB, err := resolveCanonicalVaultRoot(vaultAlias)
	if err != nil {
		t.Fatalf("resolveCanonicalVaultRoot(vaultAlias): %v", err)
	}
	keyA, err := verifyInboxPathPrefixesAndResolveLockKey(canonA, "Inbox", "Inbox/realdir/note.md")
	if err != nil {
		t.Fatalf("verify realdir A: %v", err)
	}
	keyB, err := verifyInboxPathPrefixesAndResolveLockKey(canonB, "Inbox", "Inbox/realdir/note.md")
	if err != nil {
		t.Fatalf("verify realdir B: %v", err)
	}
	if keyA != keyB {
		t.Fatalf("expected identical canonical lock keys, got %q vs %q", keyA, keyB)
	}

	for _, badRel := range []string{"Inbox/linkdir/note.md", "Inbox/obsdir/pwn.md"} {
		_, err := verifyInboxPathPrefixesAndResolveLockKey(canonA, "Inbox", badRel)
		assertVaultErrCode(t, err, ErrCodeSymlinkEscape)
	}
}

func probeCaseInsensitiveFS(t *testing.T) bool {
	t.Helper()
	dir := t.TempDir()
	lowerPath := filepath.Join(dir, "case-probe.md")
	upperPath := filepath.Join(dir, "CASE-PROBE.MD")
	if err := os.WriteFile(lowerPath, []byte("probe"), 0o644); err != nil {
		t.Fatalf("write case probe: %v", err)
	}
	lowerInfo, err := os.Stat(lowerPath)
	if err != nil {
		t.Fatalf("stat lower case probe: %v", err)
	}
	upperInfo, err := os.Stat(upperPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false
		}
		t.Fatalf("stat upper case probe: %v", err)
	}
	return os.SameFile(lowerInfo, upperInfo)
}

func probeUnicodeNormalizedFS(t *testing.T) bool {
	t.Helper()
	dir := t.TempDir()
	nfcPath := filepath.Join(dir, "Caf\u00e9-probe.md")
	nfdPath := filepath.Join(dir, "Cafe\u0301-probe.md")
	if err := os.WriteFile(nfcPath, []byte("probe"), 0o644); err != nil {
		t.Fatalf("write unicode probe: %v", err)
	}
	nfcInfo, err := os.Stat(nfcPath)
	if err != nil {
		t.Fatalf("stat NFC probe: %v", err)
	}
	nfdInfo, err := os.Stat(nfdPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false
		}
		t.Fatalf("stat NFD probe: %v", err)
	}
	return os.SameFile(nfcInfo, nfdInfo)
}

func TestVerifyInboxPathPrefixesDarwinUnicodeLockKeyEquivalence(t *testing.T) {
	// Direct helper checks run deterministically on all operating systems.
	nfcKey := normalizeInboxPathForOS("/vault/Inbox/Caf\u00e9.md", "darwin")
	nfdKey := normalizeInboxPathForOS("/vault/Inbox/Cafe\u0301.md", "darwin")
	upperNFCKey := normalizeInboxPathForOS("/vault/INBOX/CAF\u00c9.MD", "darwin")
	upperNFDKey := normalizeInboxPathForOS("/vault/inbox/CAFE\u0301.MD", "darwin")
	if nfcKey != nfdKey || nfcKey != upperNFCKey || nfcKey != upperNFDKey {
		t.Fatalf("darwin lock keys diverged: nfc=%q nfd=%q upperNFC=%q upperNFD=%q", nfcKey, nfdKey, upperNFCKey, upperNFDKey)
	}
	nestedNFC := normalizeInboxPathForOS("/vault/Inbox/R\u00e9sum\u00e9/Caf\u00e9.md", "darwin")
	nestedNFD := normalizeInboxPathForOS("/vault/Inbox/Re\u0301sume\u0301/Cafe\u0301.md", "darwin")
	nestedUpperNFD := normalizeInboxPathForOS("/vault/Inbox/RE\u0301SUME\u0301/CAFE\u0301.MD", "darwin")
	if nestedNFC != nestedNFD || nestedNFC != nestedUpperNFD {
		t.Fatalf("darwin nested lock keys diverged: nfc=%q nfd=%q upperNFD=%q", nestedNFC, nestedNFD, nestedUpperNFD)
	}
	for _, pair := range [][2]string{
		{"/vault/Inbox/Caf\u00e9.md", "/vault/Inbox/Cafe\u0301.md"},
		{"/vault/Inbox/R\u00e9sum\u00e9/Caf\u00e9.md", "/vault/Inbox/RE\u0301SUME\u0301/CAFE\u0301.MD"},
		{"/vault/Inbox/\u03c3.md", "/vault/Inbox/\u03c2.md"},
		{"/vault/Inbox/Stra\u00dfe.md", "/vault/Inbox/STRASSE.md"},
		{"/vault/Inbox/\u017f.md", "/vault/Inbox/s.md"},
		{"/vault/Inbox/\u00b5.md", "/vault/Inbox/\u03bc.md"},
	} {
		left := normalizeInboxPathForOS(pair[0], "darwin")
		right := normalizeInboxPathForOS(pair[1], "darwin")
		if left != right {
			t.Fatalf("darwin Unicode fold mismatch for %q vs %q: %q != %q", pair[0], pair[1], left, right)
		}
	}
	plainKey := normalizeInboxPathForOS("/vault/Inbox/Cafe.md", "darwin")
	if nfcKey == plainKey {
		t.Fatalf("distinct filenames must not collide: %q vs %q", nfcKey, plainKey)
	}
	if normalizeInboxPathForOS("/vault/Inbox/Caf\u00e9.md", "linux") == normalizeInboxPathForOS("/vault/Inbox/Cafe\u0301.md", "linux") {
		t.Fatal("linux lock keys should preserve exact NFC/NFD bytes")
	}

	vaultDir := createTestVault(t, true)
	inboxDir := filepath.Join(vaultDir, "Inbox")
	if err := os.MkdirAll(inboxDir, 0o755); err != nil {
		t.Fatal(err)
	}
	canonRoot, err := resolveCanonicalVaultRoot(vaultDir)
	if err != nil {
		t.Fatalf("resolveCanonicalVaultRoot: %v", err)
	}

	// Non-existent direct and nested targets must share identical Darwin lock keys.
	nonExistentVariants := []string{
		"Inbox/Caf\u00e9.md",
		"Inbox/Cafe\u0301.md",
		"Inbox/CAF\u00c9.MD",
		"Inbox/CAFE\u0301.MD",
	}
	wantNonExistentKey, err := verifyInboxPathPrefixesAndResolveLockKeyForOS(canonRoot, "Inbox", nonExistentVariants[0], "darwin")
	if err != nil {
		t.Fatalf("verify non-existent NFC: %v", err)
	}
	for _, rel := range nonExistentVariants[1:] {
		got, err := verifyInboxPathPrefixesAndResolveLockKeyForOS(canonRoot, "Inbox", rel, "darwin")
		if err != nil {
			t.Fatalf("verify non-existent %q: %v", rel, err)
		}
		if got != wantNonExistentKey {
			t.Fatalf("non-existent Darwin lock key mismatch for %q: got %q, want %q", rel, got, wantNonExistentKey)
		}
	}

	for _, pair := range [][2]string{
		{"Inbox/R\u00e9sum\u00e9/Caf\u00e9.md", "Inbox/Re\u0301sume\u0301/Cafe\u0301.md"},
		{"Inbox/R\u00e9sum\u00e9/Caf\u00e9.md", "Inbox/RE\u0301SUME\u0301/CAFE\u0301.MD"},
		{"Inbox/\u03c3.md", "Inbox/\u03c2.md"},
		{"Inbox/Stra\u00dfe.md", "Inbox/STRASSE.md"},
		{"Inbox/\u017f.md", "Inbox/s.md"},
		{"Inbox/\u00b5.md", "Inbox/\u03bc.md"},
	} {
		left, err := verifyInboxPathPrefixesAndResolveLockKeyForOS(canonRoot, "Inbox", pair[0], "darwin")
		if err != nil {
			t.Fatalf("verify non-existent %q: %v", pair[0], err)
		}
		right, err := verifyInboxPathPrefixesAndResolveLockKeyForOS(canonRoot, "Inbox", pair[1], "darwin")
		if err != nil {
			t.Fatalf("verify non-existent %q: %v", pair[1], err)
		}
		if left != right {
			t.Fatalf("non-existent Darwin lock keys diverged for %q vs %q: %q != %q", pair[0], pair[1], left, right)
		}
	}

	// Existing NFC file vs NFD spelling must produce the exact same Darwin lock key.
	nfcFile := filepath.Join(inboxDir, "Caf\u00e9.md")
	if err := os.WriteFile(nfcFile, []byte("seed\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	existingNFCKey, err := verifyInboxPathPrefixesAndResolveLockKeyForOS(canonRoot, "Inbox", "Inbox/Caf\u00e9.md", "darwin")
	if err != nil {
		t.Fatalf("verify existing NFC: %v", err)
	}
	existingNFDKey, err := verifyInboxPathPrefixesAndResolveLockKeyForOS(canonRoot, "Inbox", "Inbox/Cafe\u0301.md", "darwin")
	if err != nil {
		t.Fatalf("verify NFD against existing NFC: %v", err)
	}
	if existingNFCKey != existingNFDKey || existingNFCKey != wantNonExistentKey {
		t.Fatalf("existing/non-existing Darwin lock keys diverged: nfc=%q nfd=%q before=%q", existingNFCKey, existingNFDKey, wantNonExistentKey)
	}

	// On filesystems where NFC and NFD are distinct files (for example Linux ext4),
	// create both files so both code paths hit the existing-file branch.
	if !probeUnicodeNormalizedFS(t) {
		nfdFile := filepath.Join(inboxDir, "Cafe\u0301.md")
		if err := os.WriteFile(nfdFile, []byte("seed-nfd\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		bothExistingNFDKey, err := verifyInboxPathPrefixesAndResolveLockKeyForOS(canonRoot, "Inbox", "Inbox/Cafe\u0301.md", "darwin")
		if err != nil {
			t.Fatalf("verify existing NFD: %v", err)
		}
		if bothExistingNFDKey != existingNFCKey {
			t.Fatalf("both-existing Darwin lock keys diverged: %q vs %q", bothExistingNFDKey, existingNFCKey)
		}
	}

	// Existing accented intermediate directory with both existing and missing leaf notes.
	accentedDir := filepath.Join(inboxDir, "Caf\u00e9")
	if err := os.MkdirAll(accentedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(accentedDir, "note.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, pair := range [][2]string{
		{"Inbox/Caf\u00e9/note.md", "Inbox/Cafe\u0301/note.md"},
		{"Inbox/Caf\u00e9/new.md", "Inbox/Cafe\u0301/new.md"},
	} {
		k1, err := verifyInboxPathPrefixesAndResolveLockKeyForOS(canonRoot, "Inbox", pair[0], "darwin")
		if err != nil {
			t.Fatalf("verify %q: %v", pair[0], err)
		}
		k2, err := verifyInboxPathPrefixesAndResolveLockKeyForOS(canonRoot, "Inbox", pair[1], "darwin")
		if err != nil {
			t.Fatalf("verify %q: %v", pair[1], err)
		}
		if k1 != k2 {
			t.Fatalf("accented directory Darwin lock keys diverged for %q vs %q: %q != %q", pair[0], pair[1], k1, k2)
		}
	}

	// Existing files whose names fold identically on APFS must share one Darwin lock key.
	for _, pair := range [][2]string{
		{"\u03c3.md", "\u03c2.md"},
		{"Stra\u00dfe.md", "STRASSE.md"},
	} {
		if err := os.WriteFile(filepath.Join(inboxDir, pair[0]), []byte("seed\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		k1, err := verifyInboxPathPrefixesAndResolveLockKeyForOS(canonRoot, "Inbox", "Inbox/"+pair[0], "darwin")
		if err != nil {
			t.Fatalf("verify existing %q: %v", pair[0], err)
		}
		k2, err := verifyInboxPathPrefixesAndResolveLockKeyForOS(canonRoot, "Inbox", "Inbox/"+pair[1], "darwin")
		if err != nil {
			t.Fatalf("verify folded variant %q: %v", pair[1], err)
		}
		if k1 != k2 {
			t.Fatalf("existing Unicode-folded Darwin lock keys diverged for %q vs %q: %q != %q", pair[0], pair[1], k1, k2)
		}
	}
}

func TestConcurrentAppendInboxUnicodeEquivalenceOnDarwin(t *testing.T) {
	if runtime.GOOS != "darwin" || !probeUnicodeNormalizedFS(t) {
		t.Skip("host filesystem does not equate NFC and NFD filenames on Darwin")
	}
	vaultDir := createTestVault(t, true)
	if err := os.MkdirAll(filepath.Join(vaultDir, "Inbox"), 0o755); err != nil {
		t.Fatal(err)
	}

	t.Run("append_new_file", func(t *testing.T) {
		const workers = 8
		start := make(chan struct{})
		var wg sync.WaitGroup
		type result struct {
			worker  int
			created bool
			err     error
		}
		results := make([]result, workers)
		for w := 0; w < workers; w++ {
			workerID := w
			target := "Caf\u00e9-new.md"
			if workerID%2 == 1 {
				target = "Cafe\u0301-new.md"
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				payload := fmt.Sprintf("unicode-append-worker-%02d", workerID)
				_, _, created, err := SafeAppendInboxFile(vaultDir, "Inbox", target, payload, "append", "")
				results[workerID] = result{worker: workerID, created: created, err: err}
			}()
		}
		close(start)
		wg.Wait()

		createdCount := 0
		for _, r := range results {
			if r.err != nil {
				t.Fatalf("worker %d failed: %v", r.worker, r.err)
			}
			if r.created {
				createdCount++
			}
		}
		if createdCount != 1 {
			t.Fatalf("expected strictly 1 creator across NFC/NFD append race, got %d", createdCount)
		}
		raw, err := os.ReadFile(filepath.Join(vaultDir, "Inbox", "Caf\u00e9-new.md"))
		if err != nil {
			t.Fatalf("read NFC/NFD note: %v", err)
		}
		body := string(raw)
		for w := 0; w < workers; w++ {
			needle := fmt.Sprintf("unicode-append-worker-%02d", w)
			if !strings.Contains(body, needle) {
				t.Fatalf("missing payload %q in final body", needle)
			}
		}
	})

	t.Run("create_only_new_file", func(t *testing.T) {
		const workers = 8
		start := make(chan struct{})
		var wg sync.WaitGroup
		errs := make([]error, workers)
		createdFlags := make([]bool, workers)
		for w := 0; w < workers; w++ {
			workerID := w
			target := "Caf\u00e9-create.md"
			if workerID%2 == 1 {
				target = "Cafe\u0301-create.md"
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				_, _, created, err := SafeAppendInboxFile(vaultDir, "Inbox", target, fmt.Sprintf("winner-%02d", workerID), "create_only", "")
				errs[workerID] = err
				createdFlags[workerID] = created
			}()
		}
		close(start)
		wg.Wait()

		winners := 0
		for w := 0; w < workers; w++ {
			if errs[w] == nil {
				if !createdFlags[w] {
					t.Fatalf("worker %d succeeded in create_only without created=true", w)
				}
				winners++
				continue
			}
			assertVaultErrCode(t, errs[w], ErrCodeFileAlreadyExists)
		}
		if winners != 1 {
			t.Fatalf("expected strictly 1 winner in NFC/NFD create_only race, got %d", winners)
		}
	})

	t.Run("bounded_max_bytes", func(t *testing.T) {
		caseInsensitiveFS := probeCaseInsensitiveFS(t)
		seedData := strings.Repeat("a", MaxNoteFileBytes-200*1024) + "\n"
		chunkPayload := strings.Repeat("b", 128*1024)
		for round := 0; round < 10; round++ {
			nfcName := fmt.Sprintf("Caf\u00e9-bounded-%d.md", round)
			nfdName := fmt.Sprintf("Cafe\u0301-bounded-%d.md", round)
			notePath := filepath.Join(vaultDir, "Inbox", nfcName)
			if err := os.WriteFile(notePath, []byte(seedData), 0o644); err != nil {
				t.Fatal(err)
			}
			targets := []string{nfcName, nfdName, "Inbox/" + nfcName, "Inbox/" + nfdName}
			if caseInsensitiveFS {
				targets = append(targets, fmt.Sprintf("CAFE\u0301-BOUNDED-%d.MD", round))
			}

			start := make(chan struct{})
			var wg sync.WaitGroup
			errs := make([]error, len(targets))
			for idx, target := range targets {
				i := idx
				rel := target
				wg.Add(1)
				go func() {
					defer wg.Done()
					<-start
					_, _, _, errs[i] = SafeAppendInboxFile(vaultDir, "Inbox", rel, chunkPayload, "append", "")
				}()
			}
			close(start)
			wg.Wait()

			winners := 0
			for _, err := range errs {
				if err == nil {
					winners++
					continue
				}
				assertVaultErrCode(t, err, ErrCodeFileTooLarge)
			}
			if winners != 1 {
				t.Fatalf("round %d expected strictly 1 bounded winner across NFC/NFD writers, got %d", round, winners)
			}
			info, err := os.Stat(notePath)
			if err != nil {
				t.Fatalf("round %d stat %s: %v", round, notePath, err)
			}
			if info.Size() > MaxNoteFileBytes {
				t.Fatalf("round %d size %d exceeded MaxNoteFileBytes (%d)", round, info.Size(), MaxNoteFileBytes)
			}
		}
	})
}

func TestConcurrentAppendInboxCaseVariantContention(t *testing.T) {
	if !probeCaseInsensitiveFS(t) {
		t.Skip("mounted test filesystem is case-sensitive")
	}
	vaultDir := createTestVault(t, true)
	if err := os.MkdirAll(filepath.Join(vaultDir, "Inbox"), 0o755); err != nil {
		t.Fatal(err)
	}

	t.Run("create_only_case_variants", func(t *testing.T) {
		targets := []string{"Daily.md", "daily.md", "DAILY.MD", "Inbox/Daily.md", "Inbox/daily.md"}
		start := make(chan struct{})
		var wg sync.WaitGroup
		errs := make([]error, len(targets))
		createdFlags := make([]bool, len(targets))
		for idx, target := range targets {
			i := idx
			rel := target
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				_, _, created, err := SafeAppendInboxFile(vaultDir, "Inbox", rel, fmt.Sprintf("winner-%02d", i), "create_only", "")
				errs[i] = err
				createdFlags[i] = created
			}()
		}
		close(start)
		wg.Wait()

		winners := 0
		for i, err := range errs {
			if err == nil {
				if !createdFlags[i] {
					t.Fatalf("worker %d succeeded without created=true", i)
				}
				winners++
				continue
			}
			assertVaultErrCode(t, err, ErrCodeFileAlreadyExists)
		}
		if winners != 1 {
			t.Fatalf("expected strictly 1 winner across Daily.md/daily.md race, got %d", winners)
		}
	})

	t.Run("bounded_max_bytes_case_variants", func(t *testing.T) {
		seedData := strings.Repeat("a", MaxNoteFileBytes-200*1024) + "\n"
		chunkPayload := strings.Repeat("b", 128*1024)
		for round := 0; round < 10; round++ {
			baseName := fmt.Sprintf("Daily-%d.md", round)
			notePath := filepath.Join(vaultDir, "Inbox", baseName)
			if err := os.WriteFile(notePath, []byte(seedData), 0o644); err != nil {
				t.Fatal(err)
			}
			targets := []string{baseName, strings.ToLower(baseName), strings.ToUpper(baseName)}
			start := make(chan struct{})
			var wg sync.WaitGroup
			errs := make([]error, len(targets))
			for idx, target := range targets {
				i := idx
				rel := target
				wg.Add(1)
				go func() {
					defer wg.Done()
					<-start
					_, _, _, errs[i] = SafeAppendInboxFile(vaultDir, "Inbox", rel, chunkPayload, "append", "")
				}()
			}
			close(start)
			wg.Wait()

			winners := 0
			for _, err := range errs {
				if err == nil {
					winners++
					continue
				}
				assertVaultErrCode(t, err, ErrCodeFileTooLarge)
			}
			if winners != 1 {
				t.Fatalf("round %d expected strictly 1 bounded winner across case variants, got %d", round, winners)
			}
			info, err := os.Stat(notePath)
			if err != nil {
				t.Fatalf("round %d stat %s: %v", round, notePath, err)
			}
			if info.Size() > MaxNoteFileBytes {
				t.Fatalf("round %d size %d exceeded MaxNoteFileBytes (%d)", round, info.Size(), MaxNoteFileBytes)
			}
		}
	})
}

func TestNestedWritableSubpathExistingParentCombinations(t *testing.T) {
	ctx := context.Background()
	const nestedSubpath = "Notes/Inbox"
	existingStates := []struct {
		name string
		rel  string
	}{
		{name: "none", rel: ""},
		{name: "parent_only", rel: "Notes"},
		{name: "full_subpath", rel: "Notes/Inbox"},
	}
	entries := []string{"SafeAppendInboxFile", "Service.AppendInbox"}
	modes := []string{"append", "create_only"}

	for _, existing := range existingStates {
		for _, entry := range entries {
			for _, mode := range modes {
				caseName := fmt.Sprintf("existing=%s/entry=%s/mode=%s", existing.name, entry, mode)
				t.Run(caseName, func(t *testing.T) {
					vaultDir := createTestVault(t, true)
					if existing.rel != "" {
						if err := os.MkdirAll(filepath.Join(vaultDir, filepath.FromSlash(existing.rel)), 0o755); err != nil {
							t.Fatal(err)
						}
					}

					const firstPayload = "first nested inbox entry"
					const secondPayload = "second nested inbox entry"
					var gotRel string
					var gotBytes int
					var gotCreated bool

					if entry == "SafeAppendInboxFile" {
						var err error
						gotRel, gotBytes, gotCreated, err = SafeAppendInboxFile(
							vaultDir, nestedSubpath, "entry.md", firstPayload, mode, "Nested Heading",
						)
						if err != nil {
							t.Fatalf("SafeAppendInboxFile(%s): %v", caseName, err)
						}
					} else {
						svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
						if err != nil {
							t.Fatal(err)
						}
						defer func() { _ = svc.Close() }()

						st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir, Label: "NestedVault"})
						if err != nil {
							t.Fatalf("Mount: %v", err)
						}
						if _, err := svc.UpdateAccess(ctx, AccessUpdateRequest{
							VaultID:         st.VaultID,
							AccessMode:      AccessAppendInbox,
							WritableSubpath: nestedSubpath,
						}); err != nil {
							t.Fatalf("UpdateAccess: %v", err)
						}
						resp, err := svc.AppendInbox(ctx, AppendInboxRequest{
							Vault:        st.VaultID,
							RelativePath: "entry.md",
							Heading:      "Nested Heading",
							Content:      firstPayload,
							Mode:         mode,
						}, nil)
						if err != nil {
							t.Fatalf("Service.AppendInbox(%s): %v", caseName, err)
						}
						gotRel = resp.RelPath
						gotBytes = resp.BytesWritten
						gotCreated = resp.Created

						if mode == "append" {
							resp2, err2 := svc.AppendInbox(ctx, AppendInboxRequest{
								Vault:        st.VaultID,
								RelativePath: "Notes/Inbox/entry.md",
								Content:      secondPayload,
								Mode:         "append",
							}, nil)
							if err2 != nil {
								t.Fatalf("second Service.AppendInbox: %v", err2)
							}
							if resp2.Created || resp2.RelPath != "Notes/Inbox/entry.md" {
								t.Fatalf("unexpected second append response: %+v", resp2)
							}
							readResp, err := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Path: "Notes/Inbox/entry.md"}, nil)
							if err != nil {
								t.Fatalf("Service.Read: %v", err)
							}
							if !strings.Contains(readResp.Content, firstPayload) || !strings.Contains(readResp.Content, secondPayload) {
								t.Fatalf("Service.Read missing expected entries: %q", readResp.Content)
							}
						} else {
							_, dupErr := svc.AppendInbox(ctx, AppendInboxRequest{
								Vault:        st.VaultID,
								RelativePath: "entry.md",
								Content:      secondPayload,
								Mode:         "create_only",
							}, nil)
							assertVaultErrCode(t, dupErr, ErrCodeFileAlreadyExists)
						}
					}

					if gotRel != "Notes/Inbox/entry.md" || !gotCreated || gotBytes <= 0 {
						t.Fatalf("unexpected first write result: rel=%q created=%v bytes=%d", gotRel, gotCreated, gotBytes)
					}

					if entry == "SafeAppendInboxFile" {
						if mode == "append" {
							rel2, _, created2, err2 := SafeAppendInboxFile(
								vaultDir, nestedSubpath, "Notes/Inbox/entry.md", secondPayload, "append", "",
							)
							if err2 != nil {
								t.Fatalf("second SafeAppendInboxFile: %v", err2)
							}
							if created2 || rel2 != "Notes/Inbox/entry.md" {
								t.Fatalf("unexpected second SafeAppendInboxFile result: rel=%q created=%v", rel2, created2)
							}
						} else {
							_, _, _, dupErr := SafeAppendInboxFile(
								vaultDir, nestedSubpath, "entry.md", secondPayload, "create_only", "",
							)
							assertVaultErrCode(t, dupErr, ErrCodeFileAlreadyExists)
						}
					}

					raw, err := os.ReadFile(filepath.Join(vaultDir, "Notes", "Inbox", "entry.md"))
					if err != nil {
						t.Fatalf("read created nested inbox note: %v", err)
					}
					body := string(raw)
					if !strings.Contains(body, firstPayload) {
						t.Fatalf("nested note missing first payload: %q", body)
					}
					if mode == "append" && !strings.Contains(body, secondPayload) {
						t.Fatalf("nested note missing second payload: %q", body)
					}
				})
			}
		}
	}
}

func TestNestedWritableSubpathSymlinkPrefixesFailClosed(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}
	ctx := context.Background()
	const nestedSubpath = "Notes/Inbox"

	cases := []struct {
		name      string
		plantLink func(t *testing.T, vaultDir, outsideDir, realDir string)
	}{
		{
			name: "parent_symlink_outside",
			plantLink: func(t *testing.T, vaultDir, outsideDir, _ string) {
				t.Helper()
				if err := os.Symlink(outsideDir, filepath.Join(vaultDir, "Notes")); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "leaf_inbox_symlink_to_realdir",
			plantLink: func(t *testing.T, vaultDir, _, _ string) {
				t.Helper()
				if err := os.MkdirAll(filepath.Join(vaultDir, "Notes"), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink("../realdir", filepath.Join(vaultDir, "Notes", "Inbox")); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "leaf_inbox_symlink_to_obsidian",
			plantLink: func(t *testing.T, vaultDir, _, _ string) {
				t.Helper()
				if err := os.MkdirAll(filepath.Join(vaultDir, "Notes"), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink("../.obsidian", filepath.Join(vaultDir, "Notes", "Inbox")); err != nil {
					t.Fatal(err)
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			vaultDir := createTestVault(t, true)
			outsideDir := t.TempDir()
			realDir := filepath.Join(vaultDir, "realdir")
			if err := os.MkdirAll(realDir, 0o755); err != nil {
				t.Fatal(err)
			}

			// Mount and authorize Notes/Inbox before planting the symlink so we
			// also cover TOCTOU symlink substitution after UpdateAccess.
			svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = svc.Close() }()

			st, err := svc.Mount(ctx, MountRequest{RootPath: vaultDir, Label: "NestedSymlinkVault"})
			if err != nil {
				t.Fatalf("Mount: %v", err)
			}
			if _, err := svc.UpdateAccess(ctx, AccessUpdateRequest{
				VaultID:         st.VaultID,
				AccessMode:      AccessAppendInbox,
				WritableSubpath: nestedSubpath,
			}); err != nil {
				t.Fatalf("UpdateAccess: %v", err)
			}

			tc.plantLink(t, vaultDir, outsideDir, realDir)

			canonRoot, err := resolveCanonicalVaultRoot(vaultDir)
			if err != nil {
				t.Fatalf("resolveCanonicalVaultRoot: %v", err)
			}
			_, err = ValidateWritableSubpath(canonRoot, nestedSubpath)
			assertVaultErrCode(t, err, ErrCodeSymlinkEscape)

			_, err = verifyInboxPathPrefixesAndResolveLockKey(canonRoot, nestedSubpath, "Notes/Inbox/pwn.md")
			assertVaultErrCode(t, err, ErrCodeSymlinkEscape)

			for _, mode := range []string{"append", "create_only"} {
				_, _, _, err := SafeAppendInboxFile(vaultDir, nestedSubpath, "pwn.md", "malicious payload", mode, "")
				assertVaultErrCode(t, err, ErrCodeSymlinkEscape)

				_, svcErr := svc.AppendInbox(ctx, AppendInboxRequest{
					Vault:        st.VaultID,
					RelativePath: "pwn.md",
					Content:      "malicious payload",
					Mode:         mode,
				}, nil)
				assertVaultErrCode(t, svcErr, ErrCodeSymlinkEscape)
			}

			for _, untouched := range []string{
				filepath.Join(outsideDir, "Inbox", "pwn.md"),
				filepath.Join(outsideDir, "pwn.md"),
				filepath.Join(realDir, "pwn.md"),
				filepath.Join(vaultDir, ".obsidian", "pwn.md"),
			} {
				if _, err := os.Lstat(untouched); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("expected %s not to exist, lstat err=%v", untouched, err)
				}
			}
		})
	}
}
