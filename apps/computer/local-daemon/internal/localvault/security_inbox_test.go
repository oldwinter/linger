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
			if isCaseInsensitiveHostOS() {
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
