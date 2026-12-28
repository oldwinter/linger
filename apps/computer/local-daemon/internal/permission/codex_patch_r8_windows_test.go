//go:build windows

package permission

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func TestCodexPatchAllowed_R8WindowsHardlinkAndFailClosedHandleInspection(t *testing.T) {
	outer := t.TempDir()
	ws := filepath.Join(outer, "ws")
	outside := filepath.Join(outer, "outside")
	if err := os.MkdirAll(ws, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o700); err != nil {
		t.Fatal(err)
	}

	outsideFile := filepath.Join(outside, "pwn.txt")
	if err := os.WriteFile(outsideFile, []byte("secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	hardLinkFile := filepath.Join(ws, "hardlink.txt")
	if err := os.Link(outsideFile, hardLinkFile); err != nil {
		t.Fatalf("os.Link: %v", err)
	}

	ordinary := filepath.Join(ws, "ordinary.txt")
	if err := os.WriteFile(ordinary, []byte("hello\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	patchFor := func(header, target string) string {
		return "*** Begin Patch\n" + header + target + "\n+x\n*** End Patch\n"
	}

	if CodexPatchAllowed(patchFor("*** Update File: ", "hardlink.txt"), ws, ws) {
		t.Fatalf("CodexPatchAllowed allowed Windows NTFS hardlink target")
	}
	if CodexPatchAllowed(patchFor("*** Update File: ", hardLinkFile), ws, ws) {
		t.Fatalf("CodexPatchAllowed allowed absolute Windows NTFS hardlink target")
	}
	if CodexPatchAllowed(patchFor("*** Update File: ", ws+`\.git\..\safe.txt`), ws, ws) {
		t.Fatalf("CodexPatchAllowed allowed Windows absolute pre-clean .git traversal")
	}
	if CodexPatchAllowed(patchFor("*** Update File: ", ws+`\nul\..\safe.txt`), ws, ws) {
		t.Fatalf("CodexPatchAllowed allowed Windows absolute pre-clean nul traversal")
	}
	if !CodexPatchAllowed(patchFor("*** Update File: ", "ordinary.txt"), ws, ws) {
		t.Fatalf("CodexPatchAllowed rejected single-link ordinary Windows file")
	}
	if !CodexPatchAllowed(patchFor("*** Add File: ", "brand_new.txt"), ws, ws) {
		t.Fatalf("CodexPatchAllowed rejected new Windows file")
	}

	orig := codexPatchGetFileInfoByHandle
	t.Cleanup(func() { codexPatchGetFileInfoByHandle = orig })
	codexPatchGetFileInfoByHandle = func(windows.Handle, *windows.ByHandleFileInformation) error {
		return windows.ERROR_ACCESS_DENIED
	}
	if CodexPatchAllowed(patchFor("*** Update File: ", "ordinary.txt"), ws, ws) {
		t.Fatalf("CodexPatchAllowed did not fail closed when GetFileInformationByHandle returned error")
	}
}
