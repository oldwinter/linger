package localskills

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestReservedWindowsDOSDeviceNamesValidation(t *testing.T) {
	t.Parallel()

	reservedSegments := []string{
		"CON", "con", "Con",
		"PRN", "prn",
		"AUX", "aux",
		"NUL", "nul",
		"CON.txt", "con.txt", "nul.md", "NUL.a.b", "CON .txt", "PRN  .md", "aux.tar.gz", "COM1.sh", "LPT9.json",
		"CON ", "CON.", "CON . ", "CON:ads",
	}
	for i := 1; i <= 9; i++ {
		reservedSegments = append(reservedSegments,
			fmt.Sprintf("COM%d", i), fmt.Sprintf("com%d", i),
			fmt.Sprintf("LPT%d", i), fmt.Sprintf("lpt%d", i),
		)
	}

	for _, seg := range reservedSegments {
		if !isWindowsReservedDeviceName(seg) {
			t.Fatalf("isWindowsReservedDeviceName(%q) = false, want true", seg)
		}
	}

	rejectedRelPaths := []string{
		"CON", "con", "PRN", "AUX", "NUL",
		"COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
		"LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
		"references/CON", "references/con.txt", "references/NUL.a.b", "references/CON .txt",
		"references/nul.md", "scripts/com1.sh", "assets/lpt9.json",
		"references/CON/notes.md", "references/aux.dir/readme.md",
	}
	for _, rel := range rejectedRelPaths {
		err := validateRelativePath(rel)
		typed := asCatalogError(err)
		if typed == nil || typed.Code != "LOCAL_SKILL_PATH_UNSAFE" {
			t.Fatalf("validateRelativePath(%q) = %v, want LOCAL_SKILL_PATH_UNSAFE", rel, err)
		}
	}

	rejectedPkgNames := []string{
		"con", "prn", "aux", "nul",
		"com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
		"lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
		"CON", "PRN", "AUX", "NUL", "COM1", "LPT9",
	}
	for _, pkg := range rejectedPkgNames {
		if validPackageName(pkg) {
			t.Fatalf("validPackageName(%q) = true, want false", pkg)
		}
	}

	allowedRelPaths := []string{
		"SKILL.md",
		"console.md", "connect.txt", "null.json",
		"com0.txt", "com10.txt", "lpt0.txt", "lpt10.txt",
		"aux_helper.md", "normal skill/notes.md",
		"references/console.md", "references/connect.txt", "references/null.json",
		"references/com0.txt", "references/com10.txt", "references/lpt0.txt", "references/lpt10.txt",
		"references/aux_helper.md", "references/normal skill/notes.md",
	}
	for _, rel := range allowedRelPaths {
		if err := validateRelativePath(rel); err != nil {
			t.Fatalf("validateRelativePath(%q) unexpected err: %v", rel, err)
		}
	}

	allowedPkgNames := []string{
		"console", "connect", "null", "com0", "com10", "lpt0", "lpt10", "aux-helper", "sub",
	}
	for _, pkg := range allowedPkgNames {
		if !validPackageName(pkg) {
			t.Fatalf("validPackageName(%q) = false, want true", pkg)
		}
	}

	if !hasWindowsReservedDeviceNameInPath(`C:\ws\references\CON .txt`) || !hasWindowsReservedDeviceNameInPath(`\\?\C:\ws\con\SKILL.md`) {
		t.Fatal("hasWindowsReservedDeviceNameInPath missed reserved device path")
	}
	if hasWindowsReservedDeviceNameInPath(`C:\ws\references\console.md`) {
		t.Fatal("hasWindowsReservedDeviceNameInPath falsely flagged benign path")
	}
	if isConsistentWin32FinalPath(`C:\ws\con`, `C:\ws\con`) {
		t.Fatal("isConsistentWin32FinalPath unexpectedly accepted reserved DOS device path")
	}
	if isConsistentWin32ChildFinalPath(`C:\ws\references`, "CON", `C:\ws\references\CON`) {
		t.Fatal("isConsistentWin32ChildFinalPath unexpectedly accepted reserved DOS device child")
	}
}

func TestCatalogRejectsReservedDOSDeviceSkillsZeroLeakOnUnix(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix test creating ordinary files/directories with Windows reserved DOS device names")
	}

	const (
		secretDirCanary    = "SECRET_3175_CON_DIR_CANARY"
		secretRefCanary    = "SECRET_3175_REF_CON_CANARY"
		secretNestedCanary = "SECRET_3175_NESTED_CON_CANARY"
		secretParentCanary = "SECRET_3175_PARENT_CON_CANARY"
	)

	now := time.Date(2026, 12, 29, 0, 0, 0, 0, time.UTC)
	home := t.TempDir()
	root := filepath.Join(home, ".agents", "skills")

	// 1. Reserved skill directory name `con`.
	writeSkillFile(t, filepath.Join(root, "con", "SKILL.md"),
		"---\nname: con\ndescription: "+secretDirCanary+"\n---\n", 0o600)

	// 2. Normal skill directory containing reserved package files (`references/CON`, `references/CON .txt`).
	writeSkillFile(t, filepath.Join(root, "has-con-ref", "SKILL.md"),
		"---\nname: has-con-ref\ndescription: "+secretRefCanary+"\n---\n", 0o600)
	writeSkillFile(t, filepath.Join(root, "has-con-ref", "references", "CON"),
		"reserved device payload\n", 0o600)

	writeSkillFile(t, filepath.Join(root, "has-spaced-con-ref", "SKILL.md"),
		"---\nname: has-spaced-con-ref\ndescription: "+secretRefCanary+"\n---\n", 0o600)
	writeSkillFile(t, filepath.Join(root, "has-spaced-con-ref", "references", "CON .txt"),
		"spaced reserved device payload\n", 0o600)

	// 3. Nested depth-2 reserved skill dir (`nested/nul`) and reserved ancestor (`aux/deep-ok`).
	writeSkillFile(t, filepath.Join(root, "nested", "nul", "SKILL.md"),
		"---\nname: nul\ndescription: "+secretNestedCanary+"\n---\n", 0o600)
	writeSkillFile(t, filepath.Join(root, "aux", "deep-ok", "SKILL.md"),
		"---\nname: deep-ok\ndescription: "+secretParentCanary+"\n---\n", 0o600)

	// 4. Healthy sibling skill containing all benign lookalike filenames.
	benignDir := filepath.Join(root, "console")
	writeSkillFile(t, filepath.Join(benignDir, "SKILL.md"),
		"---\nname: console\ndescription: Benign lookalike skill\n---\n", 0o600)
	for _, rel := range []string{
		"references/console.md",
		"references/connect.txt",
		"references/null.json",
		"references/com0.txt",
		"references/com10.txt",
		"references/lpt0.txt",
		"references/lpt10.txt",
		"references/aux_helper.md",
		"references/normal skill/notes.md",
	} {
		writeSkillFile(t, filepath.Join(benignDir, filepath.FromSlash(rel)), "benign\n", 0o600)
	}

	catalog := openTestCatalog(t, home, now)
	scan := testCommand(now)
	scan.RuntimeType = "codex"
	encoded, err := json.Marshal(scan)
	if err != nil {
		t.Fatal(err)
	}
	rawOutcome, err := catalog.Handle(context.Background(), encoded)
	if err != nil {
		t.Fatal(err)
	}
	rawJSON := string(rawOutcome)
	for _, canary := range []string{secretDirCanary, secretRefCanary, secretNestedCanary, secretParentCanary} {
		if strings.Contains(rawJSON, canary) {
			t.Fatalf("scan JSON leaked secret %q: %s", canary, rawJSON)
		}
	}

	var scanned scannedOutcome
	if err := json.Unmarshal(rawOutcome, &scanned); err != nil {
		t.Fatal(err)
	}
	if scanned.Outcome != wire.OutcomeSucceeded {
		t.Fatalf("scan outcome = %+v, want succeeded", scanned)
	}

	byName := make(map[string]Candidate, len(scanned.Items))
	for _, item := range scanned.Items {
		if _, dup := byName[item.Name]; dup {
			t.Fatalf("duplicate candidate %q in %+v", item.Name, scanned.Items)
		}
		byName[item.Name] = item
	}

	safe, ok := byName["console"]
	if !ok || safe.Importability != "ready" || safe.NativeSource != "user" || safe.NativeEnabled == nil || !*safe.NativeEnabled {
		t.Fatalf("expected benign lookalike skill console ready with intact native metadata, got %+v", safe)
	}

	for _, badName := range []string{"con", "has-con-ref", "has-spaced-con-ref", "nul", "deep-ok"} {
		got, exists := byName[badName]
		if !exists {
			t.Fatalf("missing rejected candidate %q in %+v", badName, byName)
		}
		if got.Importability != "unsupported" || got.ErrorCode != "LOCAL_SKILL_PATH_UNSAFE" ||
			got.Description != unsafeCandidateDescription || got.ManifestExcerpt != "" ||
			got.NativeSource != "" || got.NativeEnabled != nil {
			t.Fatalf("candidate %q = %+v, want unsupported/LOCAL_SKILL_PATH_UNSAFE with static safe placeholder and zero native metadata", badName, got)
		}
	}

	// Packaging reserved skills must fail closed with LOCAL_SKILL_PATH_UNSAFE.
	for _, badPkg := range []string{"con", "has-con-ref", "has-spaced-con-ref"} {
		failedPkg := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, "codex", badPkg))
		if failedPkg.Outcome != wire.OutcomeFailed || failedPkg.Error.Code != "LOCAL_SKILL_PATH_UNSAFE" {
			t.Fatalf("package(%q) = %+v, want failed LOCAL_SKILL_PATH_UNSAFE", badPkg, failedPkg)
		}
	}

	// Packaging benign lookalike skill must succeed.
	pkgCmd := testPackageCommand(now, "codex", "console")
	pkgCmd.ExpectedPackageSHA256 = safe.PackageSHA256
	packaged := handleOutcome[packagedOutcome](t, catalog, pkgCmd)
	if packaged.Outcome != wire.OutcomeSucceeded || packaged.FileCount != 10 {
		t.Fatalf("package(console) = %+v, want succeeded with 10 files", packaged)
	}
}
