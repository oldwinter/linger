//go:build windows

package localvault

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func createWindowsJunction(t *testing.T, linkPath, targetPath string) {
	t.Helper()
	out, err := exec.Command("cmd.exe", "/c", "mklink", "/J", linkPath, targetPath).CombinedOutput()
	if err != nil {
		t.Fatalf("mklink /J %s -> %s failed: %v (%s)", linkPath, targetPath, err, strings.TrimSpace(string(out)))
	}
	t.Cleanup(func() {
		_ = os.Remove(linkPath)
	})
}

func Test3255WindowsHardlinkBlockedAcrossReadReindexSearchAndInbox(t *testing.T) {
	ctx := context.Background()
	outsideDir := t.TempDir()
	outsideSecret := filepath.Join(outsideDir, "secret.md")
	const secretToken = "Win32TopSecretVaultEscape999"
	const secretBody = "# Win32 Outside Secret\n\n" + secretToken + "\n"
	if err := os.WriteFile(outsideSecret, []byte(secretBody), 0o600); err != nil {
		t.Fatal(err)
	}

	vaultDir := createTestVault(t, true)
	if err := os.MkdirAll(filepath.Join(vaultDir, "Inbox"), 0o755); err != nil {
		t.Fatal(err)
	}
	const normalToken = "Win32NormalSingleLinkNote321"
	if err := os.WriteFile(filepath.Join(vaultDir, "normal.md"), []byte("# Normal\n\n"+normalToken+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	hardEscape := filepath.Join(vaultDir, "hard_escape.md")
	if err := os.Link(outsideSecret, hardEscape); err != nil {
		t.Fatalf("os.Link(%s, %s): %v", outsideSecret, hardEscape, err)
	}
	hardInbox := filepath.Join(vaultDir, "Inbox", "inbox_hard.md")
	if err := os.Link(outsideSecret, hardInbox); err != nil {
		t.Fatalf("os.Link(%s, %s): %v", outsideSecret, hardInbox, err)
	}

	canonRoot, err := ValidateMountRoot(vaultDir)
	if err != nil {
		t.Fatalf("ValidateMountRoot(%s): %v", vaultDir, err)
	}
	if _, _, rerr := SafeReadFile(canonRoot, "hard_escape.md", 0); rerr == nil {
		t.Fatal("SafeReadFile unexpectedly accepted NTFS hardlink")
	} else {
		assertVaultErrCode(t, rerr, ErrCodeSymlinkEscape)
	}
	if _, _, serr := SafeResolveFile(canonRoot, "hard_escape.md"); serr == nil {
		t.Fatal("SafeResolveFile unexpectedly accepted NTFS hardlink")
	} else {
		assertVaultErrCode(t, serr, ErrCodeSymlinkEscape)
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
	if st.NoteCount != 1 {
		t.Fatalf("expected 1 single-link note indexed on Windows, got %d", st.NoteCount)
	}

	for _, full := range []bool{true, false} {
		reRes, rerr := svc.Reindex(ctx, st.VaultID, full)
		if rerr != nil || len(reRes) != 1 || reRes[0].NoteCount != 1 {
			t.Fatalf("Windows Reindex(full=%t) = %+v err=%v, want NoteCount=1", full, reRes, rerr)
		}
	}

	for _, tc := range []struct{ mode, query string }{
		{"filename", "hard_escape"},
		{"filename", "inbox_hard"},
		{"content", secretToken},
		{"all", secretToken},
	} {
		res, serr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Mode: tc.mode, Query: tc.query}, nil)
		if serr != nil || len(res.Hits) != 0 {
			t.Fatalf("Windows Search(mode=%q query=%q) leaked NTFS hardlink: hits=%+v err=%v", tc.mode, tc.query, res.Hits, serr)
		}
	}

	okRes, err := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Mode: "content", Query: normalToken}, nil)
	if err != nil || len(okRes.Hits) != 1 || okRes.Hits[0].RelPath != "normal.md" {
		t.Fatalf("Windows normal note search failed: %+v err=%v", okRes, err)
	}

	if _, werr := svc.AppendInbox(ctx, AppendInboxRequest{
		Vault:        st.VaultID,
		RelativePath: "inbox_hard.md",
		Content:      "windows-hardlink-append",
	}, nil); werr == nil {
		t.Fatal("Windows AppendInbox unexpectedly wrote through NTFS hardlink")
	} else {
		assertVaultErrCode(t, werr, ErrCodeSymlinkEscape)
	}
	gotSecret, err := os.ReadFile(outsideSecret)
	if err != nil || string(gotSecret) != secretBody {
		t.Fatalf("outside secret modified on Windows: %q err=%v", string(gotSecret), err)
	}

	// Hardlinking an existing indexed note must hide it before Reindex and evict it on incremental Reindex.
	externalAlias := filepath.Join(outsideDir, "win_external_alias.md")
	if err := os.Link(filepath.Join(vaultDir, "normal.md"), externalAlias); err != nil {
		t.Fatalf("os.Link normal -> externalAlias: %v", err)
	}
	for _, mode := range []string{"filename", "content", "all"} {
		res, serr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Mode: mode, Query: "normal"}, nil)
		if serr != nil || len(res.Hits) != 0 {
			t.Fatalf("pre-reindex Windows Search(mode=%q) leaked newly hard-linked note: %+v err=%v", mode, res.Hits, serr)
		}
	}
	evicted, err := svc.Reindex(ctx, st.VaultID, false)
	if err != nil || len(evicted) != 1 || evicted[0].FilesRemoved != 1 || evicted[0].NoteCount != 0 {
		t.Fatalf("Windows incremental Reindex failed to evict hard-linked note: %+v err=%v", evicted, err)
	}
}

func Test3255WindowsJunctionMountRootRejectedNoRegistryPersist(t *testing.T) {
	ctx := context.Background()
	fakeHome := t.TempDir()
	sshDir := filepath.Join(fakeHome, ".ssh")
	if err := os.MkdirAll(sshDir, 0o700); err != nil {
		t.Fatal(err)
	}
	realVault := filepath.Join(fakeHome, "RealVault")
	if err := os.MkdirAll(filepath.Join(realVault, "SubDir"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(realVault, "note.md"), []byte("# Real\n\nWin32RealVaultToken\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	sysRoot := os.Getenv("SystemRoot")
	if sysRoot == "" {
		sysRoot = `C:\Windows`
	}

	juncBase := t.TempDir()
	juncSSH := filepath.Join(juncBase, "junc_ssh")
	juncWin := filepath.Join(juncBase, "junc_win")
	juncBenign := filepath.Join(juncBase, "junc_benign")
	createWindowsJunction(t, juncSSH, sshDir)
	createWindowsJunction(t, juncWin, sysRoot)
	createWindowsJunction(t, juncBenign, realVault)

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

	for _, tc := range []struct {
		name string
		path string
	}{
		{"junction_to_ssh", juncSSH},
		{"junction_to_ssh_trailing_slash", juncSSH + `\`},
		{"junction_to_windows", juncWin},
		{"junction_to_benign_vault", juncBenign},
		{"subdir_behind_junction_ancestor", filepath.Join(juncBenign, "SubDir")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got, verr := ValidateMountRoot(tc.path, opts); verr == nil {
				t.Fatalf("ValidateMountRoot(%q) unexpectedly accepted junction: %q", tc.path, got)
			} else {
				assertVaultErrCode(t, verr, ErrCodeSensitivePath)
			}
			if _, merr := svc.Mount(ctx, MountRequest{RootPath: tc.path}); merr == nil {
				t.Fatalf("svc.Mount(%q) unexpectedly accepted junction", tc.path)
			} else {
				assertVaultErrCode(t, merr, ErrCodeSensitivePath)
			}
		})
	}

	// Zero persistence into registry.json after rejected junction mounts.
	if listed := svc.List(ctx, true); len(listed) != 0 {
		t.Fatalf("expected 0 mounted vaults after rejected junctions, got %+v", listed)
	}
	registryPath := filepath.Join(stateDir, "local-vaults", "registry.json")
	if raw, rerr := os.ReadFile(registryPath); rerr == nil {
		var reg persistedRegistry
		if uerr := json.Unmarshal(raw, &reg); uerr != nil {
			t.Fatalf("invalid registry.json: %v", uerr)
		}
		if len(reg.Vaults) != 0 {
			t.Fatalf("rejected junction leaked into registry.json: %+v", reg.Vaults)
		}
	} else if !errors.Is(rerr, os.ErrNotExist) {
		t.Fatalf("unexpected error reading registry.json: %v", rerr)
	}

	// Real NTFS directory mount still succeeds cleanly.
	resolved, err := ValidateMountRoot(realVault, opts)
	if err != nil || resolved == "" {
		t.Fatalf("ValidateMountRoot(realVault) failed: %q err=%v", resolved, err)
	}
	mounted, err := svc.Mount(ctx, MountRequest{RootPath: realVault})
	if err != nil || mounted.NoteCount != 1 {
		t.Fatalf("svc.Mount(realVault) failed: %+v err=%v", mounted, err)
	}
}

func Test3255WindowsHandleLinkQueryErrorMatrix(t *testing.T) {
	if _, err := inspectWindowsHandleLinkState(0, defaultWindowsFileLinkQuery); !errors.Is(err, windows.ERROR_INVALID_HANDLE) {
		t.Fatalf("handle 0 err = %v, want ERROR_INVALID_HANDLE", err)
	}
	if _, err := inspectWindowsHandleLinkState(windows.InvalidHandle, defaultWindowsFileLinkQuery); !errors.Is(err, windows.ERROR_INVALID_HANDLE) {
		t.Fatalf("InvalidHandle err = %v, want ERROR_INVALID_HANDLE", err)
	}

	validHandle := windows.Handle(42)
	typeErr := errors.New("GetFileType boom")
	if _, err := inspectWindowsHandleLinkState(validHandle, windowsFileLinkQuery{
		getFileType: func(windows.Handle) (uint32, error) { return 0, typeErr },
		getFileInfo: func(windows.Handle, *windows.ByHandleFileInformation) error { return nil },
	}); !errors.Is(err, typeErr) {
		t.Fatalf("getFileType error = %v, want %v", err, typeErr)
	}

	infoErr := errors.New("GetFileInformationByHandle boom")
	if _, err := inspectWindowsHandleLinkState(validHandle, windowsFileLinkQuery{
		getFileType: func(windows.Handle) (uint32, error) { return windows.FILE_TYPE_DISK, nil },
		getFileInfo: func(windows.Handle, *windows.ByHandleFileInformation) error { return infoErr },
	}); !errors.Is(err, infoErr) {
		t.Fatalf("getFileInfo error = %v, want %v", err, infoErr)
	}

	state, err := inspectWindowsHandleLinkState(validHandle, windowsFileLinkQuery{
		getFileType: func(windows.Handle) (uint32, error) { return windows.FILE_TYPE_DISK, nil },
		getFileInfo: func(_ windows.Handle, info *windows.ByHandleFileInformation) error {
			info.FileAttributes = windows.FILE_ATTRIBUTE_ARCHIVE
			info.NumberOfLinks = 1
			return nil
		},
	})
	if err != nil || !isSingleLinkFileState(state, err) {
		t.Fatalf("valid single-link handle state = %+v err=%v, want accepted", state, err)
	}

	for _, tc := range []struct {
		name     string
		fileType uint32
		attrs    uint32
		links    uint32
	}{
		{"hardlink", windows.FILE_TYPE_DISK, windows.FILE_ATTRIBUTE_ARCHIVE, 2},
		{"reparse", windows.FILE_TYPE_DISK, windows.FILE_ATTRIBUTE_REPARSE_POINT, 1},
		{"directory", windows.FILE_TYPE_DISK, windows.FILE_ATTRIBUTE_DIRECTORY, 1},
		{"device", windows.FILE_TYPE_DISK, windows.FILE_ATTRIBUTE_DEVICE, 1},
		{"pipe", windows.FILE_TYPE_PIPE, windows.FILE_ATTRIBUTE_NORMAL, 1},
	} {
		st, qerr := inspectWindowsHandleLinkState(validHandle, windowsFileLinkQuery{
			getFileType: func(windows.Handle) (uint32, error) { return tc.fileType, nil },
			getFileInfo: func(_ windows.Handle, info *windows.ByHandleFileInformation) error {
				info.FileAttributes = tc.attrs
				info.NumberOfLinks = tc.links
				return nil
			},
		})
		if qerr != nil || isSingleLinkFileState(st, qerr) {
			t.Fatalf("%s unexpectedly accepted: state=%+v err=%v", tc.name, st, qerr)
		}
	}
}

func Test3255WindowsRootReplacementJunctionAndFileIndexSwapFailClosed(t *testing.T) {
	ctx := context.Background()

	t.Run("mounted_root_replaced_with_ntfs_junction_fails_closed", func(t *testing.T) {
		vaultDir := createTestVault(t, true)
		if err := os.MkdirAll(filepath.Join(vaultDir, "Inbox"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(vaultDir, "note.md"), []byte("# WinOriginal\n\nWinOrigToken101\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(vaultDir, "Inbox", "inbox.md"), []byte("# WinInbox\n\nWinOrigInbox101\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		outsideDir := filepath.Join(t.TempDir(), "WinOutsideVault")
		if err := os.MkdirAll(filepath.Join(outsideDir, "Inbox"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(outsideDir, "note.md"), []byte("# WinOutside\n\nWinOutsideSecret999\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		const outsideInboxOrig = "# WinOutsideInbox\n\nWinUntouchedInbox999\n"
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

		backupDir := st.RootPath + "-win-backup"
		if err := os.Rename(st.RootPath, backupDir); err != nil {
			t.Fatal(err)
		}
		createWindowsJunction(t, st.RootPath, outsideDir)

		if readRes, rerr := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Path: "note.md"}, nil); rerr == nil || readRes.Content != "" {
			t.Fatalf("Windows Service.Read succeeded after junction root replacement: %+v", readRes)
		} else {
			assertVaultErrCode(t, rerr, ErrCodeSymlinkEscape)
		}
		if _, ferr := svc.ResolveFile(ctx, st.VaultID, "note.md"); ferr == nil {
			t.Fatal("Windows Service.ResolveFile succeeded after junction root replacement")
		} else {
			assertVaultErrCode(t, ferr, ErrCodeSymlinkEscape)
		}
		if _, aerr := svc.AppendInbox(ctx, AppendInboxRequest{Vault: st.VaultID, RelativePath: "inbox.md", Content: "injected"}, nil); aerr == nil {
			t.Fatal("Windows Service.AppendInbox succeeded after junction root replacement")
		} else {
			assertVaultErrCode(t, aerr, ErrCodeSymlinkEscape)
		}
		for _, mode := range []string{"filename", "content", "all"} {
			if _, serr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Mode: mode, Query: "note"}, nil); serr == nil {
				t.Fatalf("Windows Service.Search(mode=%q) succeeded after junction root replacement", mode)
			}
		}
		if _, rerr := svc.Reindex(ctx, st.VaultID, false); rerr == nil {
			t.Fatal("Windows Service.Reindex succeeded after junction root replacement")
		}
		if data, _, rerr := SafeReadFile(st.RootPath, "note.md", 0); rerr == nil || len(data) != 0 {
			t.Fatalf("Windows SafeReadFile succeeded on junction root: len=%d err=%v", len(data), rerr)
		} else {
			assertVaultErrCode(t, rerr, ErrCodeSymlinkEscape)
		}
		if _, _, ferr := SafeResolveFile(st.RootPath, "note.md"); ferr == nil {
			t.Fatal("Windows SafeResolveFile succeeded on junction root")
		} else {
			assertVaultErrCode(t, ferr, ErrCodeSymlinkEscape)
		}
		if _, _, _, aerr := SafeAppendInboxFile(st.RootPath, "Inbox", "inbox.md", "injected", "append", ""); aerr == nil {
			t.Fatal("Windows SafeAppendInboxFile succeeded on junction root")
		} else {
			assertVaultErrCode(t, aerr, ErrCodeSymlinkEscape)
		}
		if gotOutside, err := os.ReadFile(outsideInboxPath); err != nil || string(gotOutside) != outsideInboxOrig {
			t.Fatalf("Windows outside inbox mutated through junction root: %q err=%v", string(gotOutside), err)
		}
	})

	t.Run("mounted_root_swapped_with_new_ntfs_dir_file_index_fails_closed", func(t *testing.T) {
		vaultDir := createTestVault(t, true)
		if err := os.MkdirAll(filepath.Join(vaultDir, "Inbox"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(vaultDir, "note.md"), []byte("# WinOrig\n\nWinOrigIndex202\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(vaultDir, "Inbox", "inbox.md"), []byte("# WinInbox\n\nWinOrigInbox202\n"), 0o600); err != nil {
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

		backupDir := st.RootPath + "-win-index-backup"
		if err := os.Rename(st.RootPath, backupDir); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(st.RootPath, "Inbox"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(st.RootPath, "note.md"), []byte("# Swapped\n\nWinSwappedSecret888\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		const swappedInboxOrig = "# WinSwappedInbox\n\nWinUntouchedSwapped888\n"
		swappedInboxPath := filepath.Join(st.RootPath, "Inbox", "inbox.md")
		if err := os.WriteFile(swappedInboxPath, []byte(swappedInboxOrig), 0o600); err != nil {
			t.Fatal(err)
		}

		if readRes, rerr := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Path: "note.md"}, nil); rerr == nil || readRes.Content != "" {
			t.Fatalf("Windows Service.Read succeeded after file-index swap: %+v", readRes)
		} else {
			assertVaultErrCode(t, rerr, ErrCodeSymlinkEscape)
		}
		if _, ferr := svc.ResolveFile(ctx, st.VaultID, "note.md"); ferr == nil {
			t.Fatal("Windows Service.ResolveFile succeeded after file-index swap")
		} else {
			assertVaultErrCode(t, ferr, ErrCodeSymlinkEscape)
		}
		if _, aerr := svc.AppendInbox(ctx, AppendInboxRequest{Vault: st.VaultID, RelativePath: "inbox.md", Content: "injected"}, nil); aerr == nil {
			t.Fatal("Windows Service.AppendInbox succeeded after file-index swap")
		} else {
			assertVaultErrCode(t, aerr, ErrCodeSymlinkEscape)
		}
		if _, serr := svc.Search(ctx, SearchRequest{Vault: st.VaultID, Mode: "all", Query: "note"}, nil); serr == nil {
			t.Fatal("Windows Service.Search succeeded after file-index swap")
		}
		if curStatus, serr := svc.Status(ctx, st.VaultID, false); serr != nil || curStatus.Status != "missing" {
			t.Fatalf("Windows Service.Status after file-index swap = %+v err=%v, want missing", curStatus, serr)
		}
		if gotSwapped, err := os.ReadFile(swappedInboxPath); err != nil || string(gotSwapped) != swappedInboxOrig {
			t.Fatalf("Windows swapped inbox mutated: %q err=%v", string(gotSwapped), err)
		}
	})
}
