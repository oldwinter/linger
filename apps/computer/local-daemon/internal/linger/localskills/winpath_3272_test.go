package localskills

import (
	"context"
	"encoding/json"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestValidateRelativePathRejectsCrossPlatformWindowsIllegalCharsAndADS(t *testing.T) {
	t.Parallel()

	issue3272Payloads := []string{
		"references/note.txt:ads",
		"references/sub::$DATA",
		`references/a\..\b.md`,
	}

	additionalRejected := []string{
		"references/a:b.md",
		"references/a<b.md",
		"references/a>b.md",
		`references/a"b.md`,
		`references/a\b.md`,
		"references/a|b.md",
		"references/a?b.md",
		"references/a*b.md",
		"dir:ads/guide.md",
		"dir<1>/guide.md",
		`dir\sub/guide.md`,
		`dir"q/guide.md`,
		"dir|p/guide.md",
		"dir?w/guide.md",
		"dir*w/guide.md",
		"references/sub::$INDEX_ALLOCATION/a.md",
		"references/foo:Zone.Identifier",
		`a\b.md`,
		"references/CONIN$.md",
		"references/COM\u00b9.md",
		"references/trailing.",
		"references/trailing ",
		"references/..",
		"/leading-slash.md",
		"trailing-slash/",
		"references//double.md",
	}

	for _, rel := range append(append([]string(nil), issue3272Payloads...), additionalRejected...) {
		err := validateRelativePath(rel)
		typed := asCatalogError(err)
		if typed == nil || typed.Code != "LOCAL_SKILL_PATH_UNSAFE" {
			t.Fatalf("validateRelativePath(%q) = %v, want LOCAL_SKILL_PATH_UNSAFE", rel, err)
		}
	}

	benignPaths := []string{
		"SKILL.md",
		"references/guide.md",
		"scripts/run_check-v2.sh",
		"assets/icon.v1.svg",
		"nested/dir/file-01.txt",
	}
	for _, rel := range benignPaths {
		if err := validateRelativePath(rel); err != nil {
			t.Fatalf("validateRelativePath(%q) unexpected error: %v", rel, err)
		}
	}

	// Defense-in-depth: archiveInspectedSkillZIP itself must fail closed on any
	// Windows-illegal relative path or package name even if called directly.
	for _, badRel := range issue3272Payloads {
		if _, err := archiveInspectedSkillZIP("my-skill", []SkillFile{
			{RelativePath: "SKILL.md", Content: []byte("---\nname: my-skill\ndescription: ok\n---\n")},
			{RelativePath: badRel, Content: []byte("payload\n")},
		}); err == nil {
			t.Fatalf("archiveInspectedSkillZIP unexpectedly accepted unsafe relative path %q", badRel)
		}
	}
}

func TestCatalogScanAndPackageRejectIssue3272HarnessNamesAndCrossPlatformPaths(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 30, 0, 0, 0, 0, time.UTC)

	t.Run("cursor_catalog_scan_does_not_surface_adversarial_frontmatter_names", func(t *testing.T) {
		t.Parallel()
		home := t.TempDir()
		cursorRoot := filepath.Join(home, ".cursor", "skills")

		adversarialNames := []string{
			"../escape",
			"CONIN$",
			"COM\u00b9",
			"sub.",
			"sub:ads",
			"sub ",
			"a/b",
			`a\b`,
			"NUL.txt",
			"LPT\u00b2",
			"foo<bar",
			".hidden",
			"..",
		}
		for idx, badName := range adversarialNames {
			dirName := "adv-skill-" + strconv.Itoa(idx)
			manifest := "---\nname: " + strconv.QuoteToASCII(badName) + "\ndescription: Adversarial skill " + strconv.Itoa(idx) + "\n---\n"
			writeSkillFile(t, filepath.Join(cursorRoot, dirName, "SKILL.md"), manifest, 0o600)
		}
		writeSkillFile(t, filepath.Join(cursorRoot, "my-skill", "SKILL.md"),
			"---\nname: my-skill\ndescription: Benign cursor skill\n---\n", 0o600)

		catalog := openTestCatalog(t, home, now)
		scan := testCommand(now)
		scan.RuntimeType = "cursor"
		scanned := handleOutcome[scannedOutcome](t, catalog, scan)
		if scanned.Outcome != wire.OutcomeSucceeded {
			t.Fatalf("cursor scan outcome = %+v, want succeeded", scanned)
		}

		forbidden := make(map[string]bool, len(adversarialNames))
		for _, bad := range adversarialNames {
			forbidden[bad] = true
		}

		foundHealthy := false
		for _, item := range scanned.Items {
			if forbidden[item.Name] {
				t.Fatalf("Catalog.scan surfaced adversarial frontmatter name %q in %+v", item.Name, item)
			}
			if item.Name == "my-skill" {
				foundHealthy = true
				if item.Importability != "ready" || item.NativeSource != "cursor" || item.NativeEnabled == nil || !*item.NativeEnabled {
					t.Fatalf("healthy cursor skill = %+v, want ready + native cursor enabled", item)
				}
				continue
			}
			if item.Importability != "unsupported" || item.NativeSource != "" || item.NativeEnabled != nil {
				t.Fatalf("adversarial dir candidate %q = %+v, want unsupported without native inheritance", item.Name, item)
			}
		}
		if !foundHealthy {
			t.Fatalf("healthy cursor skill my-skill missing from %+v", scanned.Items)
		}
	})

	t.Run("unix_scan_and_package_block_ads_backslash_and_windows_illegal_files_zero_leak", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("Unix test creating literal Windows-illegal filenames on disk")
		}

		const secretCanary = "SECRET_3272_CROSS_PLATFORM_ZIP_CANARY"
		home := t.TempDir()
		root := filepath.Join(home, ".agents", "skills")

		badFiles := []struct {
			skillName string
			relPath   string
		}{
			{"has-ads-colon", "references/note.txt:ads"},
			{"has-ntfs-data", "references/sub::$DATA"},
			{"has-zone-id", "references/foo:Zone.Identifier"},
			{"has-backslash-traversal", `references/a\..\b.md`},
			{"has-angle-bracket", "references/foo<bar>.md"},
			{"has-quote-char", `references/foo"bar.md`},
			{"has-pipe-char", "references/foo|bar.md"},
			{"has-question-char", "references/foo?bar.md"},
			{"has-asterisk-char", "references/foo*bar.md"},
			{"has-index-alloc", "references/sub::$INDEX_ALLOCATION/a.md"},
		}
		for _, tc := range badFiles {
			skillDir := filepath.Join(root, tc.skillName)
			writeSkillFile(t, filepath.Join(skillDir, "SKILL.md"),
				"---\nname: "+tc.skillName+"\ndescription: "+secretCanary+"\n---\n", 0o600)
			writeSkillFile(t, filepath.Join(skillDir, tc.relPath), "unsafe payload\n", 0o600)
		}

		// Also create an unsafe skill directory name containing ':' and '<'.
		for _, badDir := range []string{"dir:ads", "dir<bad>"} {
			writeSkillFile(t, filepath.Join(root, badDir, "SKILL.md"),
				"---\nname: "+badDir+"\ndescription: "+secretCanary+"\n---\n", 0o600)
		}

		healthyDir := filepath.Join(root, "healthy-export")
		writeSkillFile(t, filepath.Join(healthyDir, "SKILL.md"),
			"---\nname: healthy-export\ndescription: Clean cross-platform skill\n---\n", 0o600)
		writeSkillFile(t, filepath.Join(healthyDir, "references", "guide.md"), "# Guide\n", 0o600)
		writeSkillFile(t, filepath.Join(healthyDir, "scripts", "run_check-v2.sh"), "#!/bin/sh\necho ok\n", 0o700)
		writeSkillFile(t, filepath.Join(healthyDir, "assets", "icon.v1.svg"), "<svg/>\n", 0o600)
		writeSkillFile(t, filepath.Join(healthyDir, "references", "nested", "dir", "file-01.txt"), "ok\n", 0o600)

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
		if strings.Contains(string(rawOutcome), secretCanary) {
			t.Fatalf("scan JSON leaked secret canary: %s", string(rawOutcome))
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
			byName[item.Name] = item
		}

		healthy, ok := byName["healthy-export"]
		if !ok || healthy.Importability != "ready" {
			t.Fatalf("healthy-export = %+v, want ready", healthy)
		}

		for _, tc := range badFiles {
			cand, exists := byName[tc.skillName]
			if !exists {
				t.Fatalf("missing candidate %q in %+v", tc.skillName, byName)
			}
			if cand.Importability != "unsupported" || cand.ErrorCode != "LOCAL_SKILL_PATH_UNSAFE" ||
				cand.Description != unsafeCandidateDescription || cand.ManifestExcerpt != "" ||
				cand.NativeSource != "" || cand.NativeEnabled != nil {
				t.Fatalf("candidate %q = %+v, want unsupported/LOCAL_SKILL_PATH_UNSAFE with zero leak", tc.skillName, cand)
			}

			failedPkg := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, "codex", tc.skillName))
			if failedPkg.Outcome != wire.OutcomeFailed || failedPkg.Error.Code != "LOCAL_SKILL_PATH_UNSAFE" {
				t.Fatalf("package(%q) = %+v, want failed LOCAL_SKILL_PATH_UNSAFE", tc.skillName, failedPkg)
			}
		}

		for _, badDir := range []string{"dir:ads", "dir<bad>"} {
			cand, exists := byName[badDir]
			if !exists {
				t.Fatalf("missing candidate %q in %+v", badDir, byName)
			}
			if cand.Importability != "unsupported" || cand.ErrorCode != "LOCAL_SKILL_PATH_UNSAFE" ||
				cand.Description != unsafeCandidateDescription || cand.ManifestExcerpt != "" {
				t.Fatalf("badDir candidate %q = %+v, want unsupported/LOCAL_SKILL_PATH_UNSAFE with zero leak", badDir, cand)
			}
		}

		pkgCmd := testPackageCommand(now, "codex", "healthy-export")
		pkgCmd.ExpectedPackageSHA256 = healthy.PackageSHA256
		packaged := handleOutcome[packagedOutcome](t, catalog, pkgCmd)
		if packaged.Outcome != wire.OutcomeSucceeded || packaged.FileCount != 5 {
			t.Fatalf("package(healthy-export) = %+v, want succeeded with 5 files", packaged)
		}
	})
}
