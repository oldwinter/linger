package localskills

import (
	"context"
	"encoding/json"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestWin11ExtendedDOSDeviceNamesValidation(t *testing.T) {
	t.Parallel()

	reservedSegments := []string{
		"CONIN$", "conin$", "ConIn$",
		"CONIN$.md", "conin$.txt", "CONIN$ .md", "CONIN$ ", "CONIN$.", "CONIN$ . ", "CONIN$:ads",
		"CONOUT$", "conout$", "ConOut$",
		"CONOUT$.md", "conout$.txt", "CONOUT$ .md", "CONOUT$ ", "CONOUT$.", "CONOUT$ . ", "CONOUT$:ads",
		"COM\u00b9", "com\u00b9", "CoM\u00b9", "COM\u00b9.txt", "COM\u00b9 .md", "COM\u00b9 ", "COM\u00b9.", "COM\u00b9:ads",
		"COM\u00b2", "com\u00b2", "CoM\u00b2", "COM\u00b2.txt", "COM\u00b2 . ", "COM\u00b2:stream",
		"COM\u00b3", "com\u00b3", "CoM\u00b3", "COM\u00b3.txt", "COM\u00b3..", "COM\u00b3:ads",
		"LPT\u00b9", "lpt\u00b9", "LpT\u00b9", "LPT\u00b9.txt", "LPT\u00b9 .md", "LPT\u00b9:ads",
		"LPT\u00b2", "lpt\u00b2", "LpT\u00b2", "LPT\u00b2.txt", "LPT\u00b2 . ", "LPT\u00b2:stream",
		"LPT\u00b3", "lpt\u00b3", "LpT\u00b3", "LPT\u00b3.txt", "LPT\u00b3..", "LPT\u00b3:ads",
	}
	for _, seg := range reservedSegments {
		if !isWindowsReservedDeviceName(seg) {
			t.Fatalf("isWindowsReservedDeviceName(%q) = false, want true", seg)
		}
		if !hasWindowsReservedDeviceNameInPath(`C:\ws\references\` + seg) {
			t.Fatalf("hasWindowsReservedDeviceNameInPath(%q) = false, want true", seg)
		}
	}

	rejectedRelPaths := []string{
		"CONIN$", "conin$", "CONOUT$", "conout$",
		"references/CONIN$", "references/CONOUT$",
		"references/CONIN$.md", "references/CONOUT$.txt",
		"references/CONIN$ .md", "references/CONOUT$ .txt",
		"scripts/conin$.sh", "assets/conout$.json",
		"references/CONIN$/notes.md", "references/CONOUT$/notes.md",
		"references/COM\u00b9", "references/COM\u00b2", "references/COM\u00b3",
		"references/LPT\u00b9", "references/LPT\u00b2", "references/LPT\u00b3",
		"references/COM\u00b9.txt", "references/LPT\u00b3.md",
	}
	for _, rel := range rejectedRelPaths {
		err := validateRelativePath(rel)
		typed := asCatalogError(err)
		if typed == nil || typed.Code != "LOCAL_SKILL_PATH_UNSAFE" {
			t.Fatalf("validateRelativePath(%q) = %v, want LOCAL_SKILL_PATH_UNSAFE", rel, err)
		}
	}

	benignSegments := []string{
		"console.md", "null.md", "com10.txt", "lpt10.txt",
		"conin", "conin.md", "conout", "conout.txt",
		"com0", "com0.txt", "lpt0", "lpt0.txt",
		"com11", "aux1", "conin$x", "conout$1",
		"com\u00b0", "com\u00b4", "com\u00b90",
	}
	for _, seg := range benignSegments {
		if isWindowsReservedDeviceName(seg) {
			t.Fatalf("isWindowsReservedDeviceName(%q) = true, want false", seg)
		}
		if hasWindowsReservedDeviceNameInPath(`C:\ws\references\` + seg) {
			t.Fatalf("hasWindowsReservedDeviceNameInPath(%q) = true, want false", seg)
		}
	}

	allowedRelPaths := []string{
		"references/console.md", "references/null.md",
		"references/com10.txt", "references/lpt10.txt",
		"references/conin.md", "references/conout.txt",
		"references/com0.txt", "references/lpt0.txt",
		"references/com11.txt", "references/aux1.md",
	}
	for _, rel := range allowedRelPaths {
		if err := validateRelativePath(rel); err != nil {
			t.Fatalf("validateRelativePath(%q) unexpected err: %v", rel, err)
		}
	}

	for _, dev := range []string{"CONIN$", "CONOUT$", "COM\u00b9", "LPT\u00b3"} {
		if isConsistentWin32FinalPath(`C:\ws\`+dev, `C:\ws\`+dev) {
			t.Fatalf("isConsistentWin32FinalPath accepted %q", dev)
		}
		if isConsistentWin32ChildFinalPath(`C:\ws\references`, dev, `C:\ws\references\`+dev) {
			t.Fatalf("isConsistentWin32ChildFinalPath accepted %q", dev)
		}
	}
}

func TestCatalogRejectsWin11ExtendedDOSDeviceSkillsZeroLeakOnUnix(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix test creating literal Windows Win11 DOS device filenames")
	}

	const (
		secretDirCanary = "SECRET_3190_EXTENDED_DOS_DIR_CANARY"
		secretRefCanary = "SECRET_3190_EXTENDED_DOS_REF_CANARY"
	)

	now := time.Date(2026, 12, 29, 0, 0, 0, 0, time.UTC)
	home := t.TempDir()
	extendedDevices := []string{
		"CONIN$", "CONOUT$",
		"COM\u00b9", "COM\u00b2", "COM\u00b3",
		"LPT\u00b9", "LPT\u00b2", "LPT\u00b3",
	}

	roots := []string{
		filepath.Join(home, ".agents", "skills"),
		filepath.Join(home, ".claude", "skills"),
		filepath.Join(home, ".cursor", "skills"),
	}
	for _, root := range roots {
		for _, dev := range extendedDevices {
			writeSkillFile(t, filepath.Join(root, dev, "SKILL.md"),
				"---\nname: "+dev+"\ndescription: "+secretDirCanary+"\n---\n", 0o600)
		}
		writeSkillFile(t, filepath.Join(root, "has-conin-ref", "SKILL.md"),
			"---\nname: has-conin-ref\ndescription: "+secretRefCanary+"\n---\n", 0o600)
		writeSkillFile(t, filepath.Join(root, "has-conin-ref", "references", "CONIN$"),
			"console input payload\n", 0o600)

		writeSkillFile(t, filepath.Join(root, "has-conout-ref", "SKILL.md"),
			"---\nname: has-conout-ref\ndescription: "+secretRefCanary+"\n---\n", 0o600)
		writeSkillFile(t, filepath.Join(root, "has-conout-ref", "references", "CONOUT$.md"),
			"console output payload\n", 0o600)

		writeSkillFile(t, filepath.Join(root, "has-com1-ref", "SKILL.md"),
			"---\nname: has-com1-ref\ndescription: "+secretRefCanary+"\n---\n", 0o600)
		writeSkillFile(t, filepath.Join(root, "has-com1-ref", "references", "COM\u00b9"),
			"superscript com1 payload\n", 0o600)

		benignDir := filepath.Join(root, "conin")
		writeSkillFile(t, filepath.Join(benignDir, "SKILL.md"),
			"---\nname: conin\ndescription: Benign conin lookalike skill\n---\n", 0o600)
		for _, rel := range []string{
			"references/console.md",
			"references/null.md",
			"references/com10.txt",
			"references/lpt10.txt",
			"references/conin.md",
			"references/conout.txt",
			"references/com0.txt",
			"references/lpt0.txt",
			"references/com11.txt",
			"references/aux1.md",
		} {
			writeSkillFile(t, filepath.Join(benignDir, filepath.FromSlash(rel)), "benign\n", 0o600)
		}
	}

	catalog := openTestCatalog(t, home, now)
	for _, rt := range []string{"codex", "claude", "cursor"} {
		scan := testCommand(now)
		scan.RuntimeType = rt
		encoded, err := json.Marshal(scan)
		if err != nil {
			t.Fatal(err)
		}
		rawOutcome, err := catalog.Handle(context.Background(), encoded)
		if err != nil {
			t.Fatal(err)
		}
		rawJSON := string(rawOutcome)
		if strings.Contains(rawJSON, secretDirCanary) || strings.Contains(rawJSON, secretRefCanary) {
			t.Fatalf("runtime=%s scan JSON leaked secret: %s", rt, rawJSON)
		}

		var scanned scannedOutcome
		if err := json.Unmarshal(rawOutcome, &scanned); err != nil {
			t.Fatal(err)
		}
		if scanned.Outcome != wire.OutcomeSucceeded {
			t.Fatalf("runtime=%s scan outcome = %+v, want succeeded", rt, scanned)
		}
		byName := make(map[string]Candidate, len(scanned.Items))
		for _, item := range scanned.Items {
			byName[item.Name] = item
		}
		benign, ok := byName["conin"]
		if !ok || benign.Importability != "ready" || benign.NativeEnabled == nil || !*benign.NativeEnabled {
			t.Fatalf("runtime=%s benign skill conin = %+v, want ready", rt, benign)
		}
		for _, badName := range append(append([]string(nil), extendedDevices...), "has-conin-ref", "has-conout-ref", "has-com1-ref") {
			got, exists := byName[badName]
			if !exists {
				t.Fatalf("runtime=%s missing rejected candidate %q in %+v", rt, badName, byName)
			}
			if got.Importability != "unsupported" || got.ErrorCode != "LOCAL_SKILL_PATH_UNSAFE" ||
				got.Description != unsafeCandidateDescription || got.ManifestExcerpt != "" ||
				got.NativeSource != "" || got.NativeEnabled != nil {
				t.Fatalf("runtime=%s candidate %q = %+v, want unsupported/LOCAL_SKILL_PATH_UNSAFE with static safe placeholder", rt, badName, got)
			}
		}

		for _, badPkg := range []string{"has-conin-ref", "has-conout-ref", "has-com1-ref"} {
			failedPkg := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, rt, badPkg))
			if failedPkg.Outcome != wire.OutcomeFailed || failedPkg.Error.Code != "LOCAL_SKILL_PATH_UNSAFE" {
				t.Fatalf("runtime=%s package(%q) = %+v, want LOCAL_SKILL_PATH_UNSAFE", rt, badPkg, failedPkg)
			}
		}

		pkgCmd := testPackageCommand(now, rt, "conin")
		pkgCmd.ExpectedPackageSHA256 = benign.PackageSHA256
		packaged := handleOutcome[packagedOutcome](t, catalog, pkgCmd)
		if packaged.Outcome != wire.OutcomeSucceeded || packaged.FileCount != 11 {
			t.Fatalf("runtime=%s package(conin) = %+v, want succeeded with 11 files", rt, packaged)
		}
	}
}
