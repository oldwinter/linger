//go:build windows

package lingercontext

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWindowsContextRejectsFilenameAliasesBeforePublication(t *testing.T) {
	store, err := OpenViewStore(filepath.Join(t.TempDir(), "state.sqlite"), filepath.Join(t.TempDir(), "views"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	reject := func(mappings []Mapping) {
		t.Helper()
		command := testView("view-invalid")
		command.Mappings = mappings
		if _, err := store.applyTestView(context.Background(), command, ""); err == nil {
			t.Fatalf("published unsafe Windows paths: %+v", mappings)
		}
	}
	for _, path := range []string{
		"notes/a:stream",
		"notes/CON.txt",
		"notes/con .txt",
		"notes/nul .txt",
		"notes/aux .txt",
		"notes/prn .txt",
		"notes/com0 .txt",
		"notes/com1 .txt",
		"notes/lpt0 .txt",
		"notes/lpt1 .txt",
		"notes/CONIN",
		"notes/CONOUT",
		"notes/CONIN$",
		"notes/CONOUT$",
		"notes/conin .txt",
		"notes/conout .txt",
		"notes/COM0",
		"notes/LPT0",
		"notes/con ",
		"notes/foo.",
		"notes/file.",
		"notes/file ",
		"notes/AUX",
		"notes/a?b",
		"notes/..",
		"notes/COM\u00b9.log",
		"notes/COM\u00b9 .txt",
		"notes/LPT\u00b2.txt",
		"notes/COM\u00b3",
		"notes/LPT\u00b3",
		"notes/LPT\u00b3 .txt",
	} {
		reject([]Mapping{{TargetPath: path, Access: "read_only"}})
	}
	for _, allowed := range []string{
		"Donn\u00e9es/normal file.md",
		"notes/console.txt",
		"notes/config.yaml",
		"notes/community.md",
		"notes/aux_notes.txt",
		"notes/normal.txt",
	} {
		if err := validatePlatformRelativePath(allowed); err != nil {
			t.Fatalf("validatePlatformRelativePath(%q) = %v, want nil", allowed, err)
		}
	}
	for _, names := range [][2]string{{"File.md", "file.md"}, {"σ.md", "ς.md"}} {
		mappings := []Mapping{{TargetPath: "docs", Files: []FileInput{{RelativePath: names[0]}, {RelativePath: names[1]}}}}
		mappings[0].Access = "read_only"
		reject(mappings)
	}
}

func TestWindowsTransientReplaceErrorMatchesSharingAndAccessDeniedOnly(t *testing.T) {
	if !isWindowsTransientReplaceError(fmt.Errorf("rename: %w", windows.ERROR_SHARING_VIOLATION)) {
		t.Fatal("expected ERROR_SHARING_VIOLATION to be retryable")
	}
	if !isWindowsTransientReplaceError(fmt.Errorf("rename: %w", windows.ERROR_ACCESS_DENIED)) {
		t.Fatal("expected ERROR_ACCESS_DENIED to be retryable")
	}
	if isWindowsTransientReplaceError(os.ErrNotExist) || isWindowsTransientReplaceError(errors.New("other")) {
		t.Fatal("unexpected non-transient error treated as retryable")
	}
}

func TestWindowsReplaceProjectionFileOverwritesExistingReadOnlyTarget(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if err := root.WriteFile("turn1.tmp", []byte("v1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := replaceProjectionFile(t.Context(), root, "turn1.tmp", "token"); err != nil {
		t.Fatalf("turn 1 replace failed: %v", err)
	}
	if err := chmodOpened(root, "token", 0o400); err != nil {
		t.Fatal(err)
	}
	if err := root.WriteFile("turn2.tmp", []byte("v2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := replaceProjectionFile(t.Context(), root, "turn2.tmp", "token"); err != nil {
		t.Fatalf("turn 2 replace failed: %v", err)
	}
	got, err := root.ReadFile("token")
	if err != nil || string(got) != "v2\n" {
		t.Fatalf("token = %q, err = %v", got, err)
	}
}
