//go:build windows

package workspace

import (
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unsafe"

	"github.com/Microsoft/go-winio"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
)

func createWin32TestPrivateDir(t *testing.T, extPath string) {
	t.Helper()
	sd, err := privatefs.SecurityDescriptor()
	if err != nil {
		t.Fatalf("privatefs.SecurityDescriptor: %v", err)
	}
	sa := &windows.SecurityAttributes{
		Length:             uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
		SecurityDescriptor: sd,
	}
	utf16Path, err := windows.UTF16PtrFromString(extPath)
	if err != nil {
		t.Fatalf("UTF16PtrFromString(%q): %v", extPath, err)
	}
	if err := windows.CreateDirectory(utf16Path, sa); err != nil {
		t.Fatalf("CreateDirectory(%q): %v", extPath, err)
	}
	t.Cleanup(func() {
		_ = windows.RemoveDirectory(utf16Path)
	})
}

func createWin32TestJunction(t *testing.T, target, extLink string) {
	t.Helper()
	createWin32TestPrivateDir(t, extLink)
	utf16Link, err := windows.UTF16PtrFromString(extLink)
	if err != nil {
		t.Fatalf("UTF16PtrFromString(%q): %v", extLink, err)
	}
	handle, err := windows.CreateFile(
		utf16Link,
		windows.GENERIC_WRITE,
		0,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		t.Fatalf("CreateFile(%q): %v", extLink, err)
	}
	defer func() { _ = windows.CloseHandle(handle) }()

	data := winio.EncodeReparsePoint(&winio.ReparsePoint{Target: target, IsMountPoint: true})
	var returned uint32
	if err := windows.DeviceIoControl(handle, windows.FSCTL_SET_REPARSE_POINT, &data[0], uint32(len(data)), nil, 0, &returned, nil); err != nil {
		t.Fatalf("FSCTL_SET_REPARSE_POINT(%q -> %q): %v", extLink, target, err)
	}
}

func TestWindowsCodexWinpathSyscallsAndDiscoveryZeroAliasing(t *testing.T) {
	home := t.TempDir()
	if resolved, err := resolveDirectoryLinkPath(home); err == nil && resolved != "" {
		home = filepath.Clean(resolved)
	}
	shared := filepath.Join(home, ".codex")
	target := filepath.Join(home, "projected")
	agentsRoot := filepath.Join(home, ".agents", "skills")

	healthySub := writeSyntheticCodexSkill(t, filepath.Join(agentsRoot, "sub"), "sub", "Healthy sibling sub skill")
	outside := filepath.Join(t.TempDir(), "outside-3175")
	if resolved, err := resolveDirectoryLinkPath(filepath.Dir(outside)); err == nil && resolved != "" {
		outside = filepath.Join(filepath.Clean(resolved), "outside-3175")
	}
	writeSyntheticCodexSkill(t, outside, "outside-3175", "OUTSIDE_WORKSPACE_3175_SECRET")

	extAgentsRoot, err := formatWin32ExtendedPath(agentsRoot)
	if err != nil {
		t.Fatal(err)
	}
	variants := []string{"sub ", "sub.", "sub..", "sub . ", "sub. "}
	for _, variant := range variants {
		full := filepath.Join(agentsRoot, variant)
		if len(full) >= 248 {
			t.Skipf("temp root too long for <248 probe: variant=%q len=%d", variant, len(full))
		}
		createWin32TestJunction(t, outside, extAgentsRoot+`\`+variant)

		// 1. lstatSkillPath must report each literal trailing-space/dot junction
		// as a link mode (never misclassified as regular dir `sub`).
		info, lstatErr := lstatSkillPath(full)
		if lstatErr != nil {
			t.Fatalf("lstatSkillPath(%q): %v", full, lstatErr)
		}
		if !isDirectoryLinkMode(info.Mode()) {
			t.Fatalf("lstatSkillPath(%q) mode=%v, want directory link mode", full, info.Mode())
		}

		// 2. resolveDirectoryLinkPath must resolve to outside and cleanly strip \\?\.
		resolved, resErr := resolveDirectoryLinkPath(full)
		if resErr != nil {
			t.Fatalf("resolveDirectoryLinkPath(%q): %v", full, resErr)
		}
		if strings.HasPrefix(resolved, `\\?\`) {
			t.Fatalf("resolveDirectoryLinkPath(%q) leaked \\\\?\\ prefix: %q", full, resolved)
		}
		if !strings.EqualFold(filepath.Clean(resolved), filepath.Clean(outside)) {
			t.Fatalf("resolveDirectoryLinkPath(%q) = %q, want %q", full, resolved, outside)
		}
	}

	// 3. OpenSkillDirectoryNonBlocking must not alias nonexistent trailing-space path to `sub`.
	if f, openErr := OpenSkillDirectoryNonBlocking(filepath.Join(agentsRoot, "sub   ")); openErr == nil {
		_ = f.Close()
		t.Fatal("OpenSkillDirectoryNonBlocking aliased nonexistent trailing-space path to sibling sub")
	} else if !errors.Is(openErr, os.ErrNotExist) && !os.IsNotExist(openErr) {
		t.Fatalf("OpenSkillDirectoryNonBlocking(nonexistent) err = %v, want os.ErrNotExist", openErr)
	}

	// 4. openSkillRoot with unconditional \\?\ path works on Windows Go runtime
	// and inspects SKILL.md cleanly.
	insp, inspErr := inspectConfinedManifestState(healthySub, "sub")
	if inspErr != nil || insp.state != manifestRegularValid || !insp.valid || insp.meta.Name != "sub" {
		t.Fatalf("inspectConfinedManifestState(%q) = (%+v, %v), want valid sub", healthySub, insp, inspErr)
	}

	// 5. DiscoverCodexSkills returns only healthy sibling `sub` at exact path,
	// while PrepareCodexHome fails closed with ErrCodexNativeVisibilityUnsafe.
	discovered, err := DiscoverCodexSkills(shared, home, "")
	if err != nil {
		t.Fatalf("DiscoverCodexSkills: %v", err)
	}
	wantPath := filepath.Clean(filepath.Join(healthySub, "SKILL.md"))
	if len(discovered) != 1 || discovered[0].Name != "sub" || discovered[0].Source != "user" || !discovered[0].Enabled ||
		!strings.EqualFold(filepath.Clean(discovered[0].Path), wantPath) {
		t.Fatalf("DiscoverCodexSkills = %+v, want single healthy sub at %q", discovered, wantPath)
	}
	if _, projErr := PrepareCodexHome(target, CodexHomeOptions{SharedHome: shared, UserHome: home}, slog.Default()); !errors.Is(projErr, ErrCodexNativeVisibilityUnsafe) {
		t.Fatalf("PrepareCodexHome err = %v, want ErrCodexNativeVisibilityUnsafe", projErr)
	}
}
