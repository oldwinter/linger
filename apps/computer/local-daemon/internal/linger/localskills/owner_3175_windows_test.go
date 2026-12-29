//go:build windows

package localskills

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unsafe"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"golang.org/x/sys/windows"
)

func privateWindowsSecurityAttributes(t *testing.T) *windows.SecurityAttributes {
	t.Helper()
	sd, err := privatefs.SecurityDescriptor()
	if err != nil {
		t.Fatalf("privatefs.SecurityDescriptor: %v", err)
	}
	return &windows.SecurityAttributes{
		Length:             uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
		SecurityDescriptor: sd,
	}
}

func createLiteralWin32PrivateDir(t *testing.T, extPath string) {
	t.Helper()
	utf16Path, err := windows.UTF16PtrFromString(extPath)
	if err != nil {
		t.Fatalf("UTF16PtrFromString(%q): %v", extPath, err)
	}
	if err := windows.CreateDirectory(utf16Path, privateWindowsSecurityAttributes(t)); err != nil {
		t.Fatalf("CreateDirectory(%q): %v", extPath, err)
	}
	t.Cleanup(func() {
		_ = windows.RemoveDirectory(utf16Path)
	})
}

func createLiteralWin32PrivateFile(t *testing.T, extPath, content string) {
	t.Helper()
	utf16Path, err := windows.UTF16PtrFromString(extPath)
	if err != nil {
		t.Fatalf("UTF16PtrFromString(%q): %v", extPath, err)
	}
	handle, err := windows.CreateFile(
		utf16Path,
		windows.GENERIC_WRITE,
		0,
		privateWindowsSecurityAttributes(t),
		windows.CREATE_ALWAYS,
		windows.FILE_ATTRIBUTE_NORMAL,
		0,
	)
	if err != nil {
		t.Fatalf("CreateFile(%q): %v", extPath, err)
	}
	data := []byte(content)
	for len(data) > 0 {
		var written uint32
		if writeErr := windows.WriteFile(handle, data, &written, nil); writeErr != nil {
			_ = windows.CloseHandle(handle)
			_ = windows.DeleteFile(utf16Path)
			t.Fatalf("WriteFile(%q): %v", extPath, writeErr)
		}
		data = data[written:]
	}
	if err := windows.CloseHandle(handle); err != nil {
		_ = windows.DeleteFile(utf16Path)
		t.Fatalf("CloseHandle(%q): %v", extPath, err)
	}
	t.Cleanup(func() {
		_ = windows.DeleteFile(utf16Path)
	})
}

func TestWindowsSkillScanTrailingSpaceAndDotAllVariantsCatalogZeroLeak(t *testing.T) {
	const outsideSecret = "WIN_3175_ALL_VARIANTS_JUNCTION_SECRET"
	now := time.Date(2026, 12, 29, 0, 0, 0, 0, time.UTC)

	home := canonicalWindowsTempDir(t)
	root := filepath.Join(home, ".agents", "skills")
	writePrivateWindowsFile(t, filepath.Join(root, "sub", "SKILL.md"),
		"---\nname: sub\ndescription: Harmless sibling sub skill\n---\n")

	escapedOutside := filepath.Join(canonicalWindowsTempDir(t), "escaped-target-3175")
	writePrivateWindowsFile(t, filepath.Join(escapedOutside, "SKILL.md"),
		"---\nname: escaped-target-3175\ndescription: "+outsideSecret+"\n---\n")

	extRoot, err := formatWin32ExtendedPath(root)
	if err != nil {
		t.Fatal(err)
	}

	variants := []string{"sub ", "sub.", "sub..", "sub . ", "sub. "}
	for _, variant := range variants {
		full := filepath.Join(root, variant)
		if len(full) >= 248 {
			t.Skipf("temp root too long for <248 probe: variant=%q len=%d", variant, len(full))
		}
		createLiteralWin32Junction(t, escapedOutside, extRoot+`\`+variant)
	}

	// OpenSkillDirectoryNonBlocking must not alias a nonexistent trailing-space
	// path to a healthy sibling directory under < 248 chars.
	if f, openErr := workspace.OpenSkillDirectoryNonBlocking(filepath.Join(root, "sub   ")); openErr == nil {
		_ = f.Close()
		t.Fatal("OpenSkillDirectoryNonBlocking unexpectedly aliased nonexistent trailing-space path to sibling sub")
	} else if !errors.Is(openErr, os.ErrNotExist) && !os.IsNotExist(openErr) {
		t.Fatalf("OpenSkillDirectoryNonBlocking(nonexistent trailing space) err = %v, want os.ErrNotExist", openErr)
	}

	// Native Codex discovery must return ONLY healthy sibling `sub` with exact
	// path `<root>\sub\SKILL.md` and zero trailing-space/dot entries.
	nativeSkills, err := workspace.DiscoverCodexSkills(filepath.Join(home, ".codex"), home, "")
	if err != nil {
		t.Fatalf("DiscoverCodexSkills err: %v", err)
	}
	if len(nativeSkills) != 1 {
		t.Fatalf("DiscoverCodexSkills len = %d (%+v), want 1 (only healthy sub)", len(nativeSkills), nativeSkills)
	}
	wantManifest := filepath.Clean(filepath.Join(root, "sub", "SKILL.md"))
	if nativeSkills[0].Name != "sub" || nativeSkills[0].Source != "user" || !nativeSkills[0].Enabled ||
		!strings.EqualFold(filepath.Clean(nativeSkills[0].Path), wantManifest) {
		t.Fatalf("DiscoverCodexSkills[0] = %+v, want sub/user/enabled at %q", nativeSkills[0], wantManifest)
	}

	// Full Catalog.Scan must preserve healthy sibling `sub` with intact
	// NativeSource/NativeEnabled, reject all 5 variants with LOCAL_SKILL_UNSAFE_PATH,
	// emit zero duplicate candidates, and leak zero secret bytes.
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
	if strings.Contains(rawJSON, outsideSecret) {
		t.Fatalf("scan JSON leaked secret from trailing-space/dot junction target: %s", rawJSON)
	}
	var scanned scannedOutcome
	if err := json.Unmarshal(rawOutcome, &scanned); err != nil {
		t.Fatal(err)
	}
	if scanned.Outcome != wire.OutcomeSucceeded {
		t.Fatalf("scan outcome = %+v, want succeeded", scanned)
	}
	wantCount := 1 + len(variants)
	if len(scanned.Items) != wantCount {
		t.Fatalf("scanned items count = %d, want %d (zero duplicates): %+v", len(scanned.Items), wantCount, scanned.Items)
	}
	byName := make(map[string]Candidate, len(scanned.Items))
	for _, item := range scanned.Items {
		if _, dup := byName[item.Name]; dup {
			t.Fatalf("duplicate candidate %q in %+v", item.Name, scanned.Items)
		}
		byName[item.Name] = item
	}
	safeSub, ok := byName["sub"]
	if !ok || safeSub.Importability != "ready" || safeSub.NativeSource != "user" || safeSub.NativeEnabled == nil || !*safeSub.NativeEnabled ||
		safeSub.PackageSHA256 == "" || safeSub.PackageSHA256 == strings.Repeat("0", 64) {
		t.Fatalf("healthy sibling sub lost ready/native metadata: %+v", safeSub)
	}
	for _, variant := range variants {
		bad, exists := byName[variant]
		if !exists {
			t.Fatalf("missing rejected candidate for variant %q in %+v", variant, byName)
		}
		if bad.Importability != "unsupported" || bad.ErrorCode != "LOCAL_SKILL_UNSAFE_PATH" ||
			bad.Description != unsafeCandidateDescription || bad.ManifestExcerpt != "" ||
			bad.NativeSource != "" || bad.NativeEnabled != nil {
			t.Fatalf("variant %q = %+v, want unsupported/LOCAL_SKILL_UNSAFE_PATH with static safe placeholder and zero native metadata", variant, bad)
		}
	}

	// Also verify Claude runtime scan with sibling `sub` + literal trailing-space junction.
	claudeRoot := filepath.Join(home, ".claude", "skills")
	writePrivateWindowsFile(t, filepath.Join(claudeRoot, "sub", "SKILL.md"),
		"---\nname: sub\ndescription: Harmless Claude sibling sub\n---\n")
	extClaudeRoot, err := formatWin32ExtendedPath(claudeRoot)
	if err != nil {
		t.Fatal(err)
	}
	createLiteralWin32Junction(t, escapedOutside, extClaudeRoot+`\sub `)
	claudeScan := testCommand(now)
	claudeScan.RuntimeType = "claude"
	claudeEncoded, err := json.Marshal(claudeScan)
	if err != nil {
		t.Fatal(err)
	}
	claudeRaw, err := catalog.Handle(context.Background(), claudeEncoded)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(claudeRaw), outsideSecret) {
		t.Fatalf("Claude scan JSON leaked secret from trailing-space junction target: %s", string(claudeRaw))
	}
	var claudeOut scannedOutcome
	if err := json.Unmarshal(claudeRaw, &claudeOut); err != nil {
		t.Fatal(err)
	}
	if claudeOut.Outcome != wire.OutcomeSucceeded || len(claudeOut.Items) != 2 {
		t.Fatalf("Claude scan = %+v, want succeeded with 2 items", claudeOut)
	}
	claudeByName := make(map[string]Candidate, len(claudeOut.Items))
	for _, item := range claudeOut.Items {
		claudeByName[item.Name] = item
	}
	if cSub, ok := claudeByName["sub"]; !ok || cSub.Importability != "ready" || cSub.NativeSource != "user" || cSub.NativeEnabled == nil || !*cSub.NativeEnabled {
		t.Fatalf("Claude sibling sub = %+v, want ready with intact native metadata", cSub)
	}
	if cBad, ok := claudeByName["sub "]; !ok || cBad.Importability != "unsupported" || cBad.ErrorCode != "LOCAL_SKILL_UNSAFE_PATH" ||
		cBad.Description != unsafeCandidateDescription || cBad.ManifestExcerpt != "" {
		t.Fatalf("Claude trailing-space junction = %+v, want unsupported/LOCAL_SKILL_UNSAFE_PATH", cBad)
	}
}

func TestWindowsSkillScanReservedDOSDeviceNamesZeroLeak(t *testing.T) {
	const (
		secretConDir = "WIN_3175_CON_DIR_SECRET"
		secretConRef = "WIN_3175_CON_REF_SECRET"
	)
	now := time.Date(2026, 12, 29, 0, 0, 0, 0, time.UTC)

	home := canonicalWindowsTempDir(t)
	root := filepath.Join(home, ".agents", "skills")
	if err := privatefs.EnsureDir(root); err != nil {
		t.Fatalf("EnsureDir(%s): %v", root, err)
	}
	extRoot, err := formatWin32ExtendedPath(root)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Literal \\?\-created `con` skill directory with SKILL.md.
	extConDir := extRoot + `\con`
	createLiteralWin32PrivateDir(t, extConDir)
	createLiteralWin32PrivateFile(t, extConDir+`\SKILL.md`,
		"---\nname: con\ndescription: "+secretConDir+"\n---\n")

	// 2. Normal skill directories containing literal \\?\-created `references\CON`
	// and `references\CON .txt`.
	hasConRefDir := filepath.Join(root, "has-con-ref")
	writePrivateWindowsFile(t, filepath.Join(hasConRefDir, "SKILL.md"),
		"---\nname: has-con-ref\ndescription: "+secretConRef+"\n---\n")
	refsDir := filepath.Join(hasConRefDir, "references")
	if err := privatefs.EnsureDir(refsDir); err != nil {
		t.Fatalf("EnsureDir(%s): %v", refsDir, err)
	}
	extRefsDir, err := formatWin32ExtendedPath(refsDir)
	if err != nil {
		t.Fatal(err)
	}
	createLiteralWin32PrivateFile(t, extRefsDir+`\CON`, "literal NTFS CON file\n")

	hasSpacedConDir := filepath.Join(root, "has-spaced-con-ref")
	writePrivateWindowsFile(t, filepath.Join(hasSpacedConDir, "SKILL.md"),
		"---\nname: has-spaced-con-ref\ndescription: "+secretConRef+"\n---\n")
	spacedRefsDir := filepath.Join(hasSpacedConDir, "references")
	if err := privatefs.EnsureDir(spacedRefsDir); err != nil {
		t.Fatalf("EnsureDir(%s): %v", spacedRefsDir, err)
	}
	extSpacedRefsDir, err := formatWin32ExtendedPath(spacedRefsDir)
	if err != nil {
		t.Fatal(err)
	}
	createLiteralWin32PrivateFile(t, extSpacedRefsDir+`\CON .txt`, "literal NTFS spaced CON file\n")

	// 3. Literal \\?\-created regular trailing-space dir `sub ` next to healthy `sub`.
	writePrivateWindowsFile(t, filepath.Join(root, "sub", "SKILL.md"),
		"---\nname: sub\ndescription: Healthy sibling sub\n---\n")
	extRealSpaceDir := extRoot + `\sub `
	createLiteralWin32PrivateDir(t, extRealSpaceDir)
	createLiteralWin32PrivateFile(t, extRealSpaceDir+`\SKILL.md`,
		"---\nname: sub\ndescription: "+secretConDir+"\n---\n")

	// 4. Healthy sibling skill with benign lookalikes.
	benignDir := filepath.Join(root, "console")
	writePrivateWindowsFile(t, filepath.Join(benignDir, "SKILL.md"),
		"---\nname: console\ndescription: Benign lookalike Windows skill\n---\n")
	writePrivateWindowsFile(t, filepath.Join(benignDir, "references", "console.md"), "ok\n")
	writePrivateWindowsFile(t, filepath.Join(benignDir, "references", "null.json"), "{}\n")
	writePrivateWindowsFile(t, filepath.Join(benignDir, "references", "com10.txt"), "ok\n")
	writePrivateWindowsFile(t, filepath.Join(benignDir, "references", "aux_helper.md"), "ok\n")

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
	if strings.Contains(rawJSON, secretConDir) || strings.Contains(rawJSON, secretConRef) {
		t.Fatalf("Windows scan JSON leaked secret from reserved DOS device skill: %s", rawJSON)
	}

	var scanned scannedOutcome
	if err := json.Unmarshal(rawOutcome, &scanned); err != nil {
		t.Fatal(err)
	}
	if scanned.Outcome != wire.OutcomeSucceeded || len(scanned.Items) != 6 {
		t.Fatalf("scanned = %+v, want succeeded with 6 items", scanned)
	}
	byName := make(map[string]Candidate, len(scanned.Items))
	for _, item := range scanned.Items {
		if _, dup := byName[item.Name]; dup {
			t.Fatalf("duplicate candidate %q in %+v", item.Name, scanned.Items)
		}
		byName[item.Name] = item
	}

	for _, healthyName := range []string{"console", "sub"} {
		safe, ok := byName[healthyName]
		if !ok || safe.Importability != "ready" || safe.NativeSource != "user" || safe.NativeEnabled == nil || !*safe.NativeEnabled {
			t.Fatalf("healthy sibling %q = %+v, want ready with intact native metadata", healthyName, safe)
		}
	}
	for _, badName := range []string{"con", "has-con-ref", "has-spaced-con-ref", "sub "} {
		bad, exists := byName[badName]
		if !exists {
			t.Fatalf("missing rejected candidate %q in %+v", badName, byName)
		}
		if bad.Importability != "unsupported" || bad.ErrorCode != "LOCAL_SKILL_PATH_UNSAFE" ||
			bad.Description != unsafeCandidateDescription || bad.ManifestExcerpt != "" ||
			bad.NativeSource != "" || bad.NativeEnabled != nil {
			t.Fatalf("reserved/trailing candidate %q = %+v, want unsupported/LOCAL_SKILL_PATH_UNSAFE with static safe placeholder", badName, bad)
		}
	}

	for _, badPkg := range []string{"con", "has-con-ref", "has-spaced-con-ref"} {
		failedPkg := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, "codex", badPkg))
		if failedPkg.Outcome != wire.OutcomeFailed || failedPkg.Error.Code != "LOCAL_SKILL_PATH_UNSAFE" {
			t.Fatalf("package(%q) = %+v, want LOCAL_SKILL_PATH_UNSAFE", badPkg, failedPkg)
		}
	}

	pkgCmd := testPackageCommand(now, "codex", "console")
	pkgCmd.ExpectedPackageSHA256 = byName["console"].PackageSHA256
	packaged := handleOutcome[packagedOutcome](t, catalog, pkgCmd)
	if packaged.Outcome != wire.OutcomeSucceeded || packaged.FileCount != 5 {
		t.Fatalf("package(console) = %+v, want succeeded with 5 files", packaged)
	}
}
