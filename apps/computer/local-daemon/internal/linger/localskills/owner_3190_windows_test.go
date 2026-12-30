//go:build windows

package localskills

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestWindowsSkillScanExtendedWin11DOSDeviceNamesZeroLeak(t *testing.T) {
	const (
		secretDirCanary = "WIN_3190_EXTENDED_DOS_DIR_SECRET"
		secretRefCanary = "WIN_3190_EXTENDED_DOS_REF_SECRET"
	)
	now := time.Date(2026, 12, 29, 0, 0, 0, 0, time.UTC)

	home := canonicalWindowsTempDir(t)
	extendedDevices := []string{
		"CONIN$", "CONOUT$",
		"COM\u00b9", "COM\u00b2", "COM\u00b3",
		"LPT\u00b9", "LPT\u00b2", "LPT\u00b3",
	}

	setupRoot := func(root string) {
		if err := privatefs.EnsureDir(root); err != nil {
			t.Fatalf("EnsureDir(%s): %v", root, err)
		}
		extRoot, err := formatWin32ExtendedPath(root)
		if err != nil {
			t.Fatal(err)
		}
		for _, dev := range extendedDevices {
			extDevDir := extRoot + `\` + dev
			createLiteralWin32PrivateDir(t, extDevDir)
			createLiteralWin32PrivateFile(t, extDevDir+`\SKILL.md`,
				"---\nname: "+dev+"\ndescription: "+secretDirCanary+"\n---\n")
		}

		refCases := []struct {
			skillName string
			fileName  string
		}{
			{"has-conin-ref", "CONIN$"},
			{"has-conout-ref", "CONOUT$"},
			{"has-com1-ref", "COM\u00b9"},
		}
		for _, rc := range refCases {
			skillDir := filepath.Join(root, rc.skillName)
			writePrivateWindowsFile(t, filepath.Join(skillDir, "SKILL.md"),
				"---\nname: "+rc.skillName+"\ndescription: "+secretRefCanary+"\n---\n")
			refsDir := filepath.Join(skillDir, "references")
			if err := privatefs.EnsureDir(refsDir); err != nil {
				t.Fatalf("EnsureDir(%s): %v", refsDir, err)
			}
			extRefsDir, err := formatWin32ExtendedPath(refsDir)
			if err != nil {
				t.Fatal(err)
			}
			createLiteralWin32PrivateFile(t, extRefsDir+`\`+rc.fileName, "literal NTFS Win11 DOS device file\n")
		}

		benignDir := filepath.Join(root, "conin-log")
		writePrivateWindowsFile(t, filepath.Join(benignDir, "SKILL.md"),
			"---\nname: conin-log\ndescription: Benign conin-log lookalike Windows skill\n---\n")
		writePrivateWindowsFile(t, filepath.Join(benignDir, "references", "conin_log.md"), "ok\n")
		writePrivateWindowsFile(t, filepath.Join(benignDir, "references", "conout_log.txt"), "ok\n")
		writePrivateWindowsFile(t, filepath.Join(benignDir, "references", "lpt10.txt"), "ok\n")
		writePrivateWindowsFile(t, filepath.Join(benignDir, "references", "com10.txt"), "ok\n")
	}

	setupRoot(filepath.Join(home, ".agents", "skills"))
	setupRoot(filepath.Join(home, ".claude", "skills"))

	catalog := openTestCatalog(t, home, now)
	for _, rt := range []string{"codex", "claude"} {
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
			t.Fatalf("runtime=%s Windows scan JSON leaked secret: %s", rt, rawJSON)
		}

		var scanned scannedOutcome
		if err := json.Unmarshal(rawOutcome, &scanned); err != nil {
			t.Fatal(err)
		}
		wantItems := len(extendedDevices) + 4
		if scanned.Outcome != wire.OutcomeSucceeded || len(scanned.Items) != wantItems {
			t.Fatalf("runtime=%s scanned = %+v, want succeeded with %d items", rt, scanned, wantItems)
		}
		byName := make(map[string]Candidate, len(scanned.Items))
		for _, item := range scanned.Items {
			if _, dup := byName[item.Name]; dup {
				t.Fatalf("runtime=%s duplicate candidate %q", rt, item.Name)
			}
			byName[item.Name] = item
		}

		benign, ok := byName["conin-log"]
		if !ok || benign.Importability != "ready" || benign.NativeSource != "user" || benign.NativeEnabled == nil || !*benign.NativeEnabled {
			t.Fatalf("runtime=%s benign conin-log = %+v, want ready with intact native metadata", rt, benign)
		}

		for _, badName := range append(append([]string(nil), extendedDevices...), "has-conin-ref", "has-conout-ref", "has-com1-ref") {
			bad, exists := byName[badName]
			if !exists {
				t.Fatalf("runtime=%s missing rejected candidate %q in %+v", rt, badName, byName)
			}
			if bad.Importability != "unsupported" || bad.ErrorCode != "LOCAL_SKILL_PATH_UNSAFE" ||
				bad.Description != unsafeCandidateDescription || bad.ManifestExcerpt != "" ||
				bad.NativeSource != "" || bad.NativeEnabled != nil {
				t.Fatalf("runtime=%s candidate %q = %+v, want unsupported/LOCAL_SKILL_PATH_UNSAFE with static safe placeholder", rt, badName, bad)
			}
		}

		for _, badPkg := range []string{"has-conin-ref", "has-conout-ref", "has-com1-ref"} {
			failedPkg := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, rt, badPkg))
			if failedPkg.Outcome != wire.OutcomeFailed || failedPkg.Error.Code != "LOCAL_SKILL_PATH_UNSAFE" {
				t.Fatalf("runtime=%s package(%q) = %+v, want LOCAL_SKILL_PATH_UNSAFE", rt, badPkg, failedPkg)
			}
		}

		pkgCmd := testPackageCommand(now, rt, "conin-log")
		pkgCmd.ExpectedPackageSHA256 = benign.PackageSHA256
		packaged := handleOutcome[packagedOutcome](t, catalog, pkgCmd)
		if packaged.Outcome != wire.OutcomeSucceeded || packaged.FileCount != 5 {
			t.Fatalf("runtime=%s package(conin-log) = %+v, want succeeded with 5 files", rt, packaged)
		}
	}
}
