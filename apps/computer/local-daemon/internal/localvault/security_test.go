package localvault

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func assertVaultErrCode(t *testing.T, err error, wantCodes ...string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected error with code in %v, got nil", wantCodes)
	}
	var ve *VaultError
	if !errors.As(err, &ve) {
		t.Fatalf("expected *VaultError, got %T: %v", err, err)
	}
	for _, want := range wantCodes {
		if ve.Code == want {
			return
		}
	}
	t.Fatalf("got VaultError code %q (%s), want one of %v", ve.Code, ve.Message, wantCodes)
}

func TestSecurityRejectSensitiveMountRoots(t *testing.T) {
	fakeHome := t.TempDir()
	for _, sub := range []string{".ssh", ".aws", ".lingerx", "Library/Keychains"} {
		if err := os.MkdirAll(filepath.Join(fakeHome, filepath.FromSlash(sub)), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	opts := MountValidationOptions{HomeDir: fakeHome}

	blocked := []string{
		"/",
		fakeHome,
		filepath.Join(fakeHome, ".ssh"),
		filepath.Join(fakeHome, ".aws"),
		filepath.Join(fakeHome, ".lingerx"),
		filepath.Join(fakeHome, "Library", "Keychains"),
		`\\evil-host\share\vault`,
		"relative/vault",
	}
	if runtime.GOOS != "windows" {
		blocked = append(blocked, "/etc", "/usr")
	}

	for _, candidate := range blocked {
		if _, err := ValidateMountRoot(candidate, opts); err == nil {
			t.Fatalf("expected sensitive/invalid root %q to be rejected", candidate)
		}
	}

	// Symlink pointing to ~/.ssh must also be rejected after EvalSymlinks.
	if runtime.GOOS != "windows" {
		linkPath := filepath.Join(t.TempDir(), "innocent-vault-link")
		if err := os.Symlink(filepath.Join(fakeHome, ".ssh"), linkPath); err != nil {
			t.Fatal(err)
		}
		_, err := ValidateMountRoot(linkPath, opts)
		assertVaultErrCode(t, err, ErrCodeSensitivePath)
	}
}

func TestSecuritySymlinkEscapeTraversalAndReadOnlyContract(t *testing.T) {
	ctx := context.Background()
	outsideDir := t.TempDir()
	secretFile := filepath.Join(outsideDir, "host-secret.md")
	if err := os.WriteFile(secretFile, []byte("TOP_SECRET_OUTSIDE_VAULT"), 0o644); err != nil {
		t.Fatal(err)
	}

	vaultDir := createTestVault(t, true)
	if err := os.WriteFile(filepath.Join(vaultDir, "safe.md"), []byte("# Safe Note\n\nPublic content.\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vaultDir, ".env"), []byte("API_KEY=secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vaultDir, "id_rsa.md"), []byte("PRIVATE KEY"), 0o644); err != nil {
		t.Fatal(err)
	}

	if runtime.GOOS != "windows" {
		if err := os.Symlink(secretFile, filepath.Join(vaultDir, "escape-file.md")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outsideDir, filepath.Join(vaultDir, "escape-dir")); err != nil {
			t.Fatal(err)
		}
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

	// Secret outside vault must never be indexed through symlinks.
	res, err := svc.Search(ctx, SearchRequest{Query: "TOP_SECRET_OUTSIDE_VAULT"}, nil)
	if err != nil || res.TotalHits != 0 {
		t.Fatalf("symlink escape content leaked into FTS5 index: hits=%d err=%v", res.TotalHits, err)
	}

	// Path traversal, hidden files, Windows backslashes, and symlink escape reads must fail closed.
	badReadPaths := []string{
		"../host-secret.md",
		"sub/../../host-secret.md",
		"/etc/passwd",
		`..\host-secret.md`,
		"C:/Windows/win.ini",
		".obsidian/app.json",
		".env",
		"id_rsa.md",
	}
	if runtime.GOOS != "windows" {
		badReadPaths = append(badReadPaths, "escape-file.md", "escape-dir/host-secret.md")
	}
	for _, p := range badReadPaths {
		_, rerr := svc.Read(ctx, ReadRequest{Vault: st.VaultID, Path: p}, nil)
		assertVaultErrCode(t, rerr, ErrCodeInvalidPath, ErrCodeSensitivePath, ErrCodeSymlinkEscape)
		_, ferr := svc.ResolveFile(ctx, st.VaultID, p)
		assertVaultErrCode(t, ferr, ErrCodeInvalidPath, ErrCodeSensitivePath, ErrCodeSymlinkEscape)
	}

	// Default read_only mode MUST reject append_inbox writes with VAULT_READ_ONLY.
	_, werr := svc.AppendInbox(ctx, AppendInboxRequest{
		Vault:        st.VaultID,
		RelativePath: "Inbox/note.md",
		Content:      "should never write",
	}, nil)
	assertVaultErrCode(t, werr, ErrCodeReadOnly)

	// Enable controlled append_inbox scoped strictly to "Inbox".
	_, err = svc.UpdateAccess(ctx, AccessUpdateRequest{
		VaultID:         st.VaultID,
		AccessMode:      AccessAppendInbox,
		WritableSubpath: "Inbox",
	})
	if err != nil {
		t.Fatalf("UpdateAccess: %v", err)
	}

	// Valid write inside Inbox succeeds and becomes immediately searchable.
	appRes, err := svc.AppendInbox(ctx, AppendInboxRequest{
		Vault:        st.VaultID,
		RelativePath: "capture.md",
		Heading:      "Captured Insight",
		Content:      "Controlled inbox capture " + cjkBidirectional,
	}, nil)
	if err != nil {
		t.Fatalf("valid AppendInbox failed: %v", err)
	}
	if appRes.RelPath != "Inbox/capture.md" || !appRes.Created {
		t.Fatalf("unexpected AppendInbox result: %+v", appRes)
	}

	// create_only must refuse overwriting existing note.
	_, dupErr := svc.AppendInbox(ctx, AppendInboxRequest{
		Vault:        st.VaultID,
		RelativePath: "capture.md",
		Content:      "overwrite attempt",
		Mode:         "create_only",
	}, nil)
	assertVaultErrCode(t, dupErr, ErrCodeFileAlreadyExists)

	// Escaping Inbox via .., hidden path, or symlink inside Inbox must be blocked.
	badWrites := []string{
		"../outside.md",
		"Inbox/../outside.md",
		".obsidian/pwn.md",
		"/tmp/pwn.md",
		`..\outside.md`,
		"script.sh",
	}
	for _, target := range badWrites {
		_, bwErr := svc.AppendInbox(ctx, AppendInboxRequest{
			Vault:        st.VaultID,
			RelativePath: target,
			Content:      "malicious write",
		}, nil)
		assertVaultErrCode(t, bwErr, ErrCodeWriteOutsideInbox, ErrCodeInvalidPath, ErrCodeSensitivePath, ErrCodeSymlinkEscape)
	}

	if runtime.GOOS != "windows" {
		linkTarget := filepath.Join(vaultDir, "Inbox", "evil-link.md")
		if err := os.Symlink(secretFile, linkTarget); err != nil {
			t.Fatal(err)
		}
		_, symWriteErr := svc.AppendInbox(ctx, AppendInboxRequest{
			Vault:        st.VaultID,
			RelativePath: "evil-link.md",
			Content:      "symlink overwrite attempt",
		}, nil)
		assertVaultErrCode(t, symWriteErr, ErrCodeSymlinkEscape)
	}
}
