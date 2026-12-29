//go:build windows

package localskills

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"golang.org/x/sys/windows"
)

func TestWindowsSkillScanUsesNativeHomesAndRejectsWritableACL(t *testing.T) {
	for _, runtimeType := range []string{"codex", "claude"} {
		t.Run(runtimeType, func(t *testing.T) {
			home := filepath.Join(t.TempDir(), "User \u00e9 Skill")
			root := skillRoots(home, runtimeType, "")[0]
			manifest := filepath.Join(root, "native-skill", "SKILL.md")
			if err := privatefs.WriteFile(manifest, []byte("---\nname: native-skill\ndescription: Native skill \u00e9\n---\n"), true); err != nil {
				t.Fatal(err)
			}
			if err := privatefs.WriteFile(filepath.Join(root, "native-skill", "scripts", "run.ps1"), []byte("Write-Output 'Cafe \u00e9'\n"), true); err != nil {
				t.Fatal(err)
			}
			now := time.Now()
			catalog := openTestCatalog(t, home, now)
			command := testCommand(now)
			command.RuntimeType = runtimeType
			result := handleOutcome[scannedOutcome](t, catalog, command)
			if len(result.Items) != 1 || result.Items[0].Importability != "ready" || len(result.Items[0].RiskFlags) != 2 {
				t.Fatalf("scan=%+v", result)
			}
			sid, err := privatefs.CurrentSID()
			if err != nil {
				t.Fatal(err)
			}
			sd, err := windows.SecurityDescriptorFromString("O:" + sid.String() + "D:P(A;;FA;;;" + sid.String() + ")(A;;FW;;;WD)")
			if err != nil {
				t.Fatal(err)
			}
			acl, _, _ := sd.DACL()
			if err := windows.SetNamedSecurityInfo(manifest, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil); err != nil {
				t.Fatal(err)
			}
			if _, err := inspectSkill(filepath.Dir(manifest), os.Getuid()); err == nil {
				t.Fatal("Everyone-writable Skill accepted")
			}
		})
	}
}

func createMklinkJunction(t *testing.T, target, link string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(link), 0o700); err != nil {
		t.Fatalf("mkdir parent for junction %s: %v", link, err)
	}
	out, err := exec.Command("cmd", "/c", "mklink", "/J", link, target).CombinedOutput()
	if err != nil {
		t.Fatalf("mklink /J %q %q failed: %v (%s)", link, target, err, out)
	}
	t.Cleanup(func() {
		_ = os.Remove(link)
	})
}

func TestWindowsSkillScanNTFSJunctionCrossRootDedup(t *testing.T) {
	now := time.Date(2026, 12, 28, 0, 0, 0, 0, time.UTC)

	t.Run("cross_root_5_skills_plus_junction", func(t *testing.T) {
		home := t.TempDir()
		agentsRoot := filepath.Join(home, ".agents", "skills")
		codexRoot := filepath.Join(home, ".codex", "skills")
		for i := 1; i <= 5; i++ {
			name := fmt.Sprintf("skill-%03d", i)
			writeSkillFile(t, filepath.Join(agentsRoot, name, "SKILL.md"),
				fmt.Sprintf("---\nname: %s\ndescription: Skill %03d\n---\n", name, i), 0o600)
		}
		createMklinkJunction(t, filepath.Join(agentsRoot, "skill-001"), filepath.Join(codexRoot, "skill-001"))

		// Verify canonical matching with both original and lowercase drive letter HomeDirectory.
		homes := []string{home}
		if len(home) >= 2 && home[1] == ':' {
			homes = append(homes, strings.ToLower(home[:1])+home[1:])
		}
		for _, candidateHome := range homes {
			catalog := openTestCatalog(t, candidateHome, now)
			scan := testCommand(now)
			scan.RuntimeType = "codex"
			scanned := handleOutcome[scannedOutcome](t, catalog, scan)
			if scanned.Outcome != wire.OutcomeSucceeded || len(scanned.Items) != 5 {
				t.Fatalf("home=%q scan outcome=%q len=%d items=%+v, want succeeded/5", candidateHome, scanned.Outcome, len(scanned.Items), scanned.Items)
			}
			for _, item := range scanned.Items {
				if item.Importability != "ready" || item.ErrorCode != "" {
					t.Fatalf("home=%q unexpected non-ready candidate: %+v", candidateHome, item)
				}
				if item.NativeSource != "user" || item.NativeEnabled == nil || !*item.NativeEnabled {
					t.Fatalf("home=%q missing native metadata on %+v", candidateHome, item)
				}
			}
		}
	})

	t.Run("reverse_cross_root_and_intra_root_and_chained_junctions", func(t *testing.T) {
		home := t.TempDir()
		agentsRoot := filepath.Join(home, ".agents", "skills")
		codexRoot := filepath.Join(home, ".codex", "skills")

		codexReport := filepath.Join(codexRoot, "report")
		writeSkillFile(t, filepath.Join(codexReport, "SKILL.md"),
			"---\nname: report\ndescription: Codex report skill\n---\n", 0o600)
		writeSkillFile(t, filepath.Join(codexReport, "references", "template.md"),
			"CODEX_REPORT\n", 0o600)

		userSkill := filepath.Join(agentsRoot, "my-skill")
		writeSkillFile(t, filepath.Join(userSkill, "SKILL.md"),
			"---\nname: my-skill\ndescription: User skill\n---\n", 0o600)

		// Reverse cross-root junction in the root scanned first.
		createMklinkJunction(t, codexReport, filepath.Join(agentsRoot, "report-alias"))
		// Intra-root junction sorted alphabetically before the real skill directory.
		intraAlias := filepath.Join(agentsRoot, "aaa-alias")
		createMklinkJunction(t, userSkill, intraAlias)
		// Chained cross-root junction: codex/chain-link -> agents/aaa-alias -> agents/my-skill.
		createMklinkJunction(t, intraAlias, filepath.Join(codexRoot, "chain-link"))

		catalog := openTestCatalog(t, home, now)
		scan := testCommand(now)
		scan.RuntimeType = "codex"
		scanned := handleOutcome[scannedOutcome](t, catalog, scan)
		if scanned.Outcome != wire.OutcomeSucceeded || len(scanned.Items) != 2 {
			t.Fatalf("scan outcome=%q len=%d items=%+v, want succeeded/2", scanned.Outcome, len(scanned.Items), scanned.Items)
		}
		byName := make(map[string]Candidate, len(scanned.Items))
		for _, item := range scanned.Items {
			byName[item.Name] = item
		}
		zeroSHA := strings.Repeat("0", 64)
		for _, name := range []string{"my-skill", "report"} {
			cand, ok := byName[name]
			if !ok || cand.Importability != "ready" || cand.PackageSHA256 == "" || cand.PackageSHA256 == zeroSHA {
				t.Fatalf("unexpected candidate %q: %+v", name, cand)
			}
		}

		pkgCmd := testPackageCommand(now, "codex", "report")
		pkgCmd.ExpectedPackageSHA256 = byName["report"].PackageSHA256
		packaged := handleOutcome[packagedOutcome](t, catalog, pkgCmd)
		if packaged.Outcome != wire.OutcomeSucceeded || packaged.PackageSHA256 != byName["report"].PackageSHA256 {
			t.Fatalf("package report via canonical root failed: %+v", packaged)
		}
	})

	t.Run("ancestor_junction_home_directory", func(t *testing.T) {
		base := t.TempDir()
		realHome := filepath.Join(base, "real-home")
		homeJunction := filepath.Join(base, "home-junction")
		agentsRoot := filepath.Join(realHome, ".agents", "skills")
		codexRoot := filepath.Join(realHome, ".codex", "skills")
		writeSkillFile(t, filepath.Join(agentsRoot, "alpha", "SKILL.md"),
			"---\nname: alpha\ndescription: Alpha skill\n---\n", 0o600)
		createMklinkJunction(t, filepath.Join(agentsRoot, "alpha"), filepath.Join(codexRoot, "alpha"))
		createMklinkJunction(t, realHome, homeJunction)

		catalog := openTestCatalog(t, homeJunction, now)
		scan := testCommand(now)
		scan.RuntimeType = "codex"
		scanned := handleOutcome[scannedOutcome](t, catalog, scan)
		if scanned.Outcome != wire.OutcomeSucceeded || len(scanned.Items) != 1 || scanned.Items[0].Importability != "ready" || scanned.Items[0].Name != "alpha" {
			t.Fatalf("ancestor-junction scan failed: %+v", scanned)
		}
		packaged := handleOutcome[packagedOutcome](t, catalog, testPackageCommand(now, "codex", "alpha"))
		if packaged.Outcome != wire.OutcomeSucceeded || packaged.PackageSHA256 != scanned.Items[0].PackageSHA256 {
			t.Fatalf("ancestor-junction package failed: %+v", packaged)
		}
	})

	t.Run("cross_root_reverse_junction_packages_with_and_without_sha", func(t *testing.T) {
		home := t.TempDir()
		agentsRoot := filepath.Join(home, ".agents", "skills")
		codexRoot := filepath.Join(home, ".codex", "skills")

		codexReport := filepath.Join(codexRoot, "report")
		writeSkillFile(t, filepath.Join(codexReport, "SKILL.md"),
			"---\nname: report\ndescription: Codex report skill\n---\n", 0o600)
		writeSkillFile(t, filepath.Join(codexReport, "references", "template.md"),
			"CODEX_REPORT\n", 0o600)
		// Reverse cross-root same-name junction in the root scanned first.
		createMklinkJunction(t, codexReport, filepath.Join(agentsRoot, "report"))

		// Cross-root mismatched-name junction must still fail packageSkill as unsafe.
		codexOther := filepath.Join(codexRoot, "other-skill")
		writeSkillFile(t, filepath.Join(codexOther, "SKILL.md"),
			"---\nname: other-skill\ndescription: Other codex skill\n---\n", 0o600)
		createMklinkJunction(t, codexOther, filepath.Join(agentsRoot, "wrong-name"))

		catalog := openTestCatalog(t, home, now)
		scan := testCommand(now)
		scan.RuntimeType = "codex"
		scanned := handleOutcome[scannedOutcome](t, catalog, scan)
		if scanned.Outcome != wire.OutcomeSucceeded || len(scanned.Items) != 2 {
			t.Fatalf("scan outcome=%q len=%d items=%+v, want succeeded/2", scanned.Outcome, len(scanned.Items), scanned.Items)
		}
		byName := make(map[string]Candidate, len(scanned.Items))
		for _, item := range scanned.Items {
			byName[item.Name] = item
		}
		reportCand, ok := byName["report"]
		if !ok || reportCand.Importability != "ready" || reportCand.PackageSHA256 == "" {
			t.Fatalf("report candidate = %+v, want ready", reportCand)
		}

		// Package without expected SHA must defer past .agents/skills/report to .codex/skills/report.
		pkgNoSHA := handleOutcome[packagedOutcome](t, catalog, testPackageCommand(now, "codex", "report"))
		if pkgNoSHA.Outcome != wire.OutcomeSucceeded || pkgNoSHA.PackageSHA256 != reportCand.PackageSHA256 {
			t.Fatalf("package report without SHA = %+v, want succeeded/%s", pkgNoSHA, reportCand.PackageSHA256)
		}

		// Package with expected SHA must also succeed.
		pkgWithSHACmd := testPackageCommand(now, "codex", "report")
		pkgWithSHACmd.ExpectedPackageSHA256 = reportCand.PackageSHA256
		pkgWithSHA := handleOutcome[packagedOutcome](t, catalog, pkgWithSHACmd)
		if pkgWithSHA.Outcome != wire.OutcomeSucceeded || pkgWithSHA.PackageSHA256 != reportCand.PackageSHA256 {
			t.Fatalf("package report with SHA = %+v, want succeeded/%s", pkgWithSHA, reportCand.PackageSHA256)
		}

		// Mismatched-name cross-root junction must remain rejected on packageSkill.
		failedMismatch := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, "codex", "wrong-name"))
		if failedMismatch.Outcome != wire.OutcomeFailed || failedMismatch.Error.Code != "LOCAL_SKILL_UNSAFE_PATH" {
			t.Fatalf("package wrong-name = %+v, want LOCAL_SKILL_UNSAFE_PATH", failedMismatch)
		}
	})

	t.Run("intra_root_mismatched_name_junction_scan_package_parity", func(t *testing.T) {
		home := t.TempDir()
		agentsRoot := filepath.Join(home, ".agents", "skills")

		nestedReport := filepath.Join(agentsRoot, "group", "report")
		writeSkillFile(t, filepath.Join(nestedReport, "SKILL.md"),
			"---\nname: report\ndescription: Nested report skill\n---\n", 0o600)
		// Mismatched entry name "shortcut" -> "group/report" (no top-level "report").
		createMklinkJunction(t, nestedReport, filepath.Join(agentsRoot, "shortcut"))

		nestedSame := filepath.Join(agentsRoot, "group", "same-name")
		writeSkillFile(t, filepath.Join(nestedSame, "SKILL.md"),
			"---\nname: same-name\ndescription: Nested same-name skill\n---\n", 0o600)
		// Matching entry name "same-name" -> "group/same-name".
		createMklinkJunction(t, nestedSame, filepath.Join(agentsRoot, "same-name"))

		catalog := openTestCatalog(t, home, now)
		scan := testCommand(now)
		scan.RuntimeType = "codex"
		scanned := handleOutcome[scannedOutcome](t, catalog, scan)
		if scanned.Outcome != wire.OutcomeSucceeded || len(scanned.Items) != 2 {
			t.Fatalf("scan outcome=%q len=%d items=%+v, want succeeded/2", scanned.Outcome, len(scanned.Items), scanned.Items)
		}
		byName := make(map[string]Candidate, len(scanned.Items))
		for _, item := range scanned.Items {
			byName[item.Name] = item
		}

		// "shortcut" -> "group/report" must NOT be advertised as ready.
		reportCand, ok := byName["report"]
		if !ok || reportCand.Importability != "unsupported" || reportCand.ErrorCode != "LOCAL_SKILL_NAME_MISMATCH" {
			t.Fatalf("mismatched intra-root junction candidate = %+v, want unsupported/LOCAL_SKILL_NAME_MISMATCH", reportCand)
		}
		pkgReport := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, "codex", "report"))
		if pkgReport.Outcome != wire.OutcomeFailed || pkgReport.Error.Code != "LOCAL_SKILL_NOT_FOUND" {
			t.Fatalf("package report = %+v, want LOCAL_SKILL_NOT_FOUND", pkgReport)
		}
		pkgShortcut := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, "codex", "shortcut"))
		if pkgShortcut.Outcome != wire.OutcomeFailed || pkgShortcut.Error.Code != "LOCAL_SKILL_NAME_MISMATCH" {
			t.Fatalf("package shortcut = %+v, want LOCAL_SKILL_NAME_MISMATCH", pkgShortcut)
		}

		// Matching entry name "same-name" -> "group/same-name" is ready and packageable with or without SHA.
		sameCand, ok := byName["same-name"]
		if !ok || sameCand.Importability != "ready" || sameCand.PackageSHA256 == "" {
			t.Fatalf("same-name candidate = %+v, want ready", sameCand)
		}
		pkgSameNoSHA := handleOutcome[packagedOutcome](t, catalog, testPackageCommand(now, "codex", "same-name"))
		if pkgSameNoSHA.Outcome != wire.OutcomeSucceeded || pkgSameNoSHA.PackageSHA256 != sameCand.PackageSHA256 {
			t.Fatalf("package same-name without SHA = %+v, want succeeded/%s", pkgSameNoSHA, sameCand.PackageSHA256)
		}
		pkgSameWithSHACmd := testPackageCommand(now, "codex", "same-name")
		pkgSameWithSHACmd.ExpectedPackageSHA256 = sameCand.PackageSHA256
		pkgSameWithSHA := handleOutcome[packagedOutcome](t, catalog, pkgSameWithSHACmd)
		if pkgSameWithSHA.Outcome != wire.OutcomeSucceeded || pkgSameWithSHA.PackageSHA256 != sameCand.PackageSHA256 {
			t.Fatalf("package same-name with SHA = %+v, want succeeded/%s", pkgSameWithSHA, sameCand.PackageSHA256)
		}
	})

	t.Run("case_only_junction_scan_and_package_parity", func(t *testing.T) {
		home := t.TempDir()
		agentsRoot := filepath.Join(home, ".agents", "skills")
		codexRoot := filepath.Join(home, ".codex", "skills")

		// Intra-root case-only junction: "Report" -> "group/report" (manifest name "report").
		nestedReport := filepath.Join(agentsRoot, "group", "report")
		writeSkillFile(t, filepath.Join(nestedReport, "SKILL.md"),
			"---\nname: report\ndescription: Nested report skill\n---\n", 0o600)
		createMklinkJunction(t, nestedReport, filepath.Join(agentsRoot, "Report"))

		// True name mismatch: "shortcut" -> "group/other" (manifest name "other") must remain unsupported.
		nestedOther := filepath.Join(agentsRoot, "group", "other")
		writeSkillFile(t, filepath.Join(nestedOther, "SKILL.md"),
			"---\nname: other\ndescription: Nested other skill\n---\n", 0o600)
		createMklinkJunction(t, nestedOther, filepath.Join(agentsRoot, "shortcut"))

		// Cross-root case-only junction: .agents/skills/Cross -> .codex/skills/cross.
		codexCross := filepath.Join(codexRoot, "cross")
		writeSkillFile(t, filepath.Join(codexCross, "SKILL.md"),
			"---\nname: cross\ndescription: Cross-root codex skill\n---\n", 0o600)
		createMklinkJunction(t, codexCross, filepath.Join(agentsRoot, "Cross"))

		catalog := openTestCatalog(t, home, now)
		scan := testCommand(now)
		scan.RuntimeType = "codex"
		scanned := handleOutcome[scannedOutcome](t, catalog, scan)
		if scanned.Outcome != wire.OutcomeSucceeded || len(scanned.Items) != 3 {
			t.Fatalf("scan outcome=%q len=%d items=%+v, want succeeded/3", scanned.Outcome, len(scanned.Items), scanned.Items)
		}
		byName := make(map[string]Candidate, len(scanned.Items))
		for _, item := range scanned.Items {
			byName[item.Name] = item
		}

		// Case-only intra-root and cross-root junctions are ready and packageable with and without SHA.
		for _, name := range []string{"report", "cross"} {
			cand, ok := byName[name]
			if !ok || cand.Importability != "ready" || cand.PackageSHA256 == "" {
				t.Fatalf("case-only junction candidate %q = %+v, want ready", name, cand)
			}
			pkgNoSHA := handleOutcome[packagedOutcome](t, catalog, testPackageCommand(now, "codex", name))
			if pkgNoSHA.Outcome != wire.OutcomeSucceeded || pkgNoSHA.PackageSHA256 != cand.PackageSHA256 {
				t.Fatalf("package %q without SHA = %+v, want succeeded/%s", name, pkgNoSHA, cand.PackageSHA256)
			}
			pkgWithSHACmd := testPackageCommand(now, "codex", name)
			pkgWithSHACmd.ExpectedPackageSHA256 = cand.PackageSHA256
			pkgWithSHA := handleOutcome[packagedOutcome](t, catalog, pkgWithSHACmd)
			if pkgWithSHA.Outcome != wire.OutcomeSucceeded || pkgWithSHA.PackageSHA256 != cand.PackageSHA256 {
				t.Fatalf("package %q with SHA = %+v, want succeeded/%s", name, pkgWithSHA, cand.PackageSHA256)
			}
		}

		// True mismatched entry name ("shortcut" -> "group/other") remains unsupported.
		otherCand, ok := byName["other"]
		if !ok || otherCand.Importability != "unsupported" || otherCand.ErrorCode != "LOCAL_SKILL_NAME_MISMATCH" {
			t.Fatalf("mismatched junction candidate = %+v, want unsupported/LOCAL_SKILL_NAME_MISMATCH", otherCand)
		}
		pkgOther := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, "codex", "other"))
		if pkgOther.Outcome != wire.OutcomeFailed || pkgOther.Error.Code != "LOCAL_SKILL_NOT_FOUND" {
			t.Fatalf("package other = %+v, want LOCAL_SKILL_NOT_FOUND", pkgOther)
		}
		pkgShortcut := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, "codex", "shortcut"))
		if pkgShortcut.Outcome != wire.OutcomeFailed || pkgShortcut.Error.Code != "LOCAL_SKILL_NAME_MISMATCH" {
			t.Fatalf("package shortcut = %+v, want LOCAL_SKILL_NAME_MISMATCH", pkgShortcut)
		}
	})

	t.Run("mixed_case_codex_home_and_drive_letter_normalization_parity", func(t *testing.T) {
		home := t.TempDir()
		codexHome := filepath.Join(home, "CustomCodexHome")
		agentsRoot := filepath.Join(home, ".agents", "skills")
		codexRoot := filepath.Join(codexHome, "skills")

		writeSkillFile(t, filepath.Join(agentsRoot, "alpha", "SKILL.md"),
			"---\nname: alpha\ndescription: Alpha skill\n---\n", 0o600)
		writeSkillFile(t, filepath.Join(codexRoot, "beta", "SKILL.md"),
			"---\nname: beta\ndescription: Beta skill\n---\n", 0o600)
		writeSkillFile(t, filepath.Join(codexRoot, "gamma", "SKILL.md"),
			"---\nname: gamma\ndescription: Gamma skill\n---\n", 0o600)
		createMklinkJunction(t, filepath.Join(agentsRoot, "alpha"), filepath.Join(codexRoot, "alpha"))
		createMklinkJunction(t, filepath.Join(codexRoot, "beta"), filepath.Join(agentsRoot, "beta"))

		mixedCodexHome := strings.ToUpper(codexHome)
		if len(mixedCodexHome) >= 2 && mixedCodexHome[1] == ':' {
			mixedCodexHome = strings.ToLower(mixedCodexHome[:1]) + mixedCodexHome[1:]
		}
		catalog, err := Open(Options{
			HomeDirectory: home,
			CodexHome:     mixedCodexHome,
			CurrentUID:    os.Getuid(),
			Now:           func() time.Time { return now },
		})
		if err != nil {
			t.Fatal(err)
		}

		scan := testCommand(now)
		scan.RuntimeType = "codex"
		scanned := handleOutcome[scannedOutcome](t, catalog, scan)
		if scanned.Outcome != wire.OutcomeSucceeded || len(scanned.Items) != 3 {
			t.Fatalf("mixed-case CodexHome scan outcome=%q len=%d items=%+v, want succeeded/3", scanned.Outcome, len(scanned.Items), scanned.Items)
		}
		byName := make(map[string]Candidate, len(scanned.Items))
		for _, item := range scanned.Items {
			byName[item.Name] = item
		}
		for _, tc := range []struct {
			name   string
			source string
		}{
			{name: "alpha", source: "user"},
			{name: "beta", source: "user"},
			{name: "gamma", source: "codex"},
		} {
			cand, ok := byName[tc.name]
			if !ok || cand.Importability != "ready" || cand.NativeSource != tc.source || cand.NativeEnabled == nil || !*cand.NativeEnabled {
				t.Fatalf("mixed-case CodexHome candidate %q = %+v, want ready/%s", tc.name, cand, tc.source)
			}
			pkgNoSHA := handleOutcome[packagedOutcome](t, catalog, testPackageCommand(now, "codex", tc.name))
			if pkgNoSHA.Outcome != wire.OutcomeSucceeded || pkgNoSHA.PackageSHA256 != cand.PackageSHA256 {
				t.Fatalf("package %q without SHA = %+v, want succeeded/%s", tc.name, pkgNoSHA, cand.PackageSHA256)
			}
			pkgWithSHACmd := testPackageCommand(now, "codex", tc.name)
			pkgWithSHACmd.ExpectedPackageSHA256 = cand.PackageSHA256
			pkgWithSHA := handleOutcome[packagedOutcome](t, catalog, pkgWithSHACmd)
			if pkgWithSHA.Outcome != wire.OutcomeSucceeded || pkgWithSHA.PackageSHA256 != cand.PackageSHA256 {
				t.Fatalf("package %q with SHA = %+v, want succeeded/%s", tc.name, pkgWithSHA, cand.PackageSHA256)
			}
		}
	})
}

func TestWindowsSkillScanNTFSJunctionSecurityInvariants(t *testing.T) {
	now := time.Date(2026, 12, 28, 0, 0, 0, 0, time.UTC)

	t.Run("escaping_junction_rejected_as_unsafe_path", func(t *testing.T) {
		for _, runtimeType := range []string{"codex", "claude"} {
			t.Run(runtimeType, func(t *testing.T) {
				home := t.TempDir()
				root := skillRoots(home, runtimeType, "")[0]
				writeSkillFile(t, filepath.Join(root, "safe-skill", "SKILL.md"),
					"---\nname: safe-skill\ndescription: Safe skill\n---\n", 0o600)

				outside := filepath.Join(t.TempDir(), "outside-skill")
				writeSkillFile(t, filepath.Join(outside, "SKILL.md"),
					"---\nname: outside-skill\ndescription: Outside secret\n---\n", 0o600)
				createMklinkJunction(t, outside, filepath.Join(root, "outside-skill"))

				catalog := openTestCatalog(t, home, now)
				scan := testCommand(now)
				scan.RuntimeType = runtimeType
				scanned := handleOutcome[scannedOutcome](t, catalog, scan)
				if scanned.Outcome != wire.OutcomeSucceeded || len(scanned.Items) != 2 {
					t.Fatalf("scan outcome=%q len=%d items=%+v, want succeeded/2", scanned.Outcome, len(scanned.Items), scanned.Items)
				}
				byName := make(map[string]Candidate, len(scanned.Items))
				for _, item := range scanned.Items {
					byName[item.Name] = item
				}
				if safe := byName["safe-skill"]; safe.Importability != "ready" {
					t.Fatalf("safe-skill = %+v, want ready", safe)
				}
				escaped := byName["outside-skill"]
				if escaped.Importability != "unsupported" || escaped.ErrorCode != "LOCAL_SKILL_UNSAFE_PATH" || escaped.ManifestExcerpt != "" {
					t.Fatalf("outside-skill = %+v, want unsupported/LOCAL_SKILL_UNSAFE_PATH with empty excerpt", escaped)
				}

				failedPkg := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, runtimeType, "outside-skill"))
				if failedPkg.Outcome != wire.OutcomeFailed || failedPkg.Error.Code != "LOCAL_SKILL_UNSAFE_PATH" {
					t.Fatalf("package outside-skill without SHA = %+v, want LOCAL_SKILL_UNSAFE_PATH", failedPkg)
				}
				withSHACmd := testPackageCommand(now, runtimeType, "outside-skill")
				withSHACmd.ExpectedPackageSHA256 = strings.Repeat("a", 64)
				failedPkgWithSHA := handleOutcome[failedOutcome](t, catalog, withSHACmd)
				if failedPkgWithSHA.Outcome != wire.OutcomeFailed || failedPkgWithSHA.Error.Code != "LOCAL_SKILL_UNSAFE_PATH" {
					t.Fatalf("package outside-skill with SHA = %+v, want LOCAL_SKILL_UNSAFE_PATH", failedPkgWithSHA)
				}
			})
		}
	})

	t.Run("junction_named_skill_md_rejected_in_scan_and_package", func(t *testing.T) {
		for _, runtimeType := range []string{"codex", "claude"} {
			t.Run(runtimeType, func(t *testing.T) {
				home := t.TempDir()
				root := skillRoots(home, runtimeType, "")[0]
				writeSkillFile(t, filepath.Join(root, "safe-skill", "SKILL.md"),
					"---\nname: safe-skill\ndescription: Safe skill\n---\n", 0o600)

				outsideDir := filepath.Join(t.TempDir(), "outside-manifest-dir")
				writeSkillFile(t, filepath.Join(outsideDir, "secret.txt"), "SECRET_MANIFEST_TARGET\n", 0o600)
				badSkillDir := filepath.Join(root, "junction-manifest")
				if err := os.MkdirAll(badSkillDir, 0o700); err != nil {
					t.Fatal(err)
				}
				createMklinkJunction(t, outsideDir, filepath.Join(badSkillDir, "SKILL.md"))

				catalog := openTestCatalog(t, home, now)
				scan := testCommand(now)
				scan.RuntimeType = runtimeType
				scanned := handleOutcome[scannedOutcome](t, catalog, scan)
				if scanned.Outcome != wire.OutcomeSucceeded || len(scanned.Items) != 2 {
					t.Fatalf("scan outcome=%q len=%d items=%+v, want succeeded/2", scanned.Outcome, len(scanned.Items), scanned.Items)
				}
				byName := make(map[string]Candidate, len(scanned.Items))
				for _, item := range scanned.Items {
					byName[item.Name] = item
				}
				if byName["safe-skill"].Importability != "ready" {
					t.Fatalf("safe-skill = %+v, want ready", byName["safe-skill"])
				}
				badCand := byName["junction-manifest"]
				if badCand.Importability != "unsupported" || badCand.ErrorCode != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" || badCand.ManifestExcerpt != "" {
					t.Fatalf("junction-manifest = %+v, want unsupported/LOCAL_SKILL_SYMLINK_UNSUPPORTED with empty excerpt", badCand)
				}

				failedNoSHA := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, runtimeType, "junction-manifest"))
				if failedNoSHA.Outcome != wire.OutcomeFailed || failedNoSHA.Error.Code != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" {
					t.Fatalf("package junction-manifest without SHA = %+v, want LOCAL_SKILL_SYMLINK_UNSUPPORTED", failedNoSHA)
				}
				withSHACmd := testPackageCommand(now, runtimeType, "junction-manifest")
				withSHACmd.ExpectedPackageSHA256 = strings.Repeat("b", 64)
				failedWithSHA := handleOutcome[failedOutcome](t, catalog, withSHACmd)
				if failedWithSHA.Outcome != wire.OutcomeFailed || failedWithSHA.Error.Code != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" {
					t.Fatalf("package junction-manifest with SHA = %+v, want LOCAL_SKILL_SYMLINK_UNSUPPORTED", failedWithSHA)
				}
			})
		}
	})

	t.Run("nested_junction_inside_skill_rejected", func(t *testing.T) {
		home := t.TempDir()
		root := filepath.Join(home, ".agents", "skills")
		writeSkillFile(t, filepath.Join(root, "safe-skill", "SKILL.md"),
			"---\nname: safe-skill\ndescription: Safe skill\n---\n", 0o600)

		outside := filepath.Join(t.TempDir(), "outside-data")
		writeSkillFile(t, filepath.Join(outside, "leak.txt"), "OUTSIDE_SECRET\n", 0o600)

		nestedAssets := filepath.Join(root, "nested-assets-escape")
		writeSkillFile(t, filepath.Join(nestedAssets, "SKILL.md"),
			"---\nname: nested-assets-escape\ndescription: Has nested assets junction\n---\n", 0o600)
		createMklinkJunction(t, outside, filepath.Join(nestedAssets, "assets", "escape"))

		nestedScripts := filepath.Join(root, "nested-scripts-escape")
		writeSkillFile(t, filepath.Join(nestedScripts, "SKILL.md"),
			"---\nname: nested-scripts-escape\ndescription: Has nested scripts junction\n---\n", 0o600)
		createMklinkJunction(t, outside, filepath.Join(nestedScripts, "scripts"))

		catalog := openTestCatalog(t, home, now)
		scan := testCommand(now)
		scan.RuntimeType = "codex"
		scanned := handleOutcome[scannedOutcome](t, catalog, scan)
		if scanned.Outcome != wire.OutcomeSucceeded || len(scanned.Items) != 3 {
			t.Fatalf("scan outcome=%q len=%d items=%+v, want succeeded/3", scanned.Outcome, len(scanned.Items), scanned.Items)
		}
		byName := make(map[string]Candidate, len(scanned.Items))
		for _, item := range scanned.Items {
			byName[item.Name] = item
		}
		if byName["safe-skill"].Importability != "ready" {
			t.Fatalf("safe-skill = %+v, want ready", byName["safe-skill"])
		}
		for _, name := range []string{"nested-assets-escape", "nested-scripts-escape"} {
			cand := byName[name]
			if cand.Importability != "unsupported" || cand.ErrorCode != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" {
				t.Fatalf("scan %q = %+v, want unsupported/LOCAL_SKILL_SYMLINK_UNSUPPORTED", name, cand)
			}
			failedPkg := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, "codex", name))
			if failedPkg.Outcome != wire.OutcomeFailed || failedPkg.Error.Code != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" {
				t.Fatalf("package %q = %+v, want LOCAL_SKILL_SYMLINK_UNSUPPORTED", name, failedPkg)
			}
		}
	})

	t.Run("broken_and_cyclic_junctions_handled_safely", func(t *testing.T) {
		for _, runtimeType := range []string{"codex", "claude"} {
			t.Run(runtimeType, func(t *testing.T) {
				home := t.TempDir()
				root := skillRoots(home, runtimeType, "")[0]
				writeSkillFile(t, filepath.Join(root, "safe-skill", "SKILL.md"),
					"---\nname: safe-skill\ndescription: Safe skill\n---\n", 0o600)

				// Broken/dangling junction whose target is deleted immediately.
				vanishedTarget := filepath.Join(t.TempDir(), "vanished")
				if err := os.MkdirAll(vanishedTarget, 0o700); err != nil {
					t.Fatal(err)
				}
				createMklinkJunction(t, vanishedTarget, filepath.Join(root, "dangling-skill"))
				if err := os.Remove(vanishedTarget); err != nil {
					t.Fatal(err)
				}

				// Mutual junction cycle: cycle-a -> cycle-b -> cycle-a.
				cycleA := filepath.Join(root, "cycle-a")
				cycleB := filepath.Join(root, "cycle-b")
				if err := os.MkdirAll(cycleB, 0o700); err != nil {
					t.Fatal(err)
				}
				createMklinkJunction(t, cycleB, cycleA)
				if err := os.Remove(cycleB); err != nil {
					t.Fatal(err)
				}
				createMklinkJunction(t, cycleA, cycleB)

				catalog := openTestCatalog(t, home, now)
				scan := testCommand(now)
				scan.RuntimeType = runtimeType
				scanned := handleOutcome[scannedOutcome](t, catalog, scan)
				if scanned.Outcome != wire.OutcomeSucceeded || len(scanned.Items) != 1 || scanned.Items[0].Name != "safe-skill" || scanned.Items[0].Importability != "ready" {
					t.Fatalf("scan with broken/cyclic junctions = %+v, want only safe-skill ready", scanned)
				}

				for _, badName := range []string{"dangling-skill", "cycle-a", "cycle-b"} {
					failedPkg := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, runtimeType, badName))
					if failedPkg.Outcome != wire.OutcomeFailed || failedPkg.Error.Code != "LOCAL_SKILL_UNSAFE_PATH" {
						t.Fatalf("package %q = %+v, want LOCAL_SKILL_UNSAFE_PATH", badName, failedPkg)
					}
				}
			})
		}
	})
}

func TestWindowsSkillScanNormalizeFinalPath(t *testing.T) {
	valid := []struct {
		in   string
		want string
	}{
		{`\\?\C:\Users\alice\.agents\skills`, `C:\Users\alice\.agents\skills`},
		{`\\?\d:\skills`, `d:\skills`},
		{`\\?\C:\`, `C:\`},
		{`\\?\UNC\fileserver\share\skills`, `\\fileserver\share\skills`},
	}
	for _, tc := range valid {
		got, err := normalizeWindowsFinalPath(tc.in)
		if err != nil || got != tc.want {
			t.Fatalf("normalizeWindowsFinalPath(%q) = (%q, %v), want (%q, nil)", tc.in, got, err, tc.want)
		}
	}

	invalid := []string{
		"",
		`C:\Users\alice\skills`,
		`\\?\Volume{12345678-1234-1234-1234-1234567890ab}\skills`,
		`\Device\HarddiskVolume1\skills`,
		`\\?\GLOBALROOT\Device\HarddiskVolume1\skills`,
		`\\.\C:\skills`,
		`\\?\C:relative`,
		`\\?\UNC\server`,
		`\\?\UNC\..\share`,
		"\\\\?\\C:\\bad\x00path",
	}
	for _, in := range invalid {
		if got, err := normalizeWindowsFinalPath(in); err == nil {
			t.Fatalf("normalizeWindowsFinalPath(%q) unexpectedly accepted %q", in, got)
		}
	}

	for _, unsafeOpen := range []string{"", `\\.\pipe\test`, `C:\temp\skill:ads`, `\\?\GLOBALROOT\Device\HarddiskVolume1\skills`} {
		if got, err := windowsOpenPath(unsafeOpen); err == nil {
			t.Fatalf("windowsOpenPath(%q) unexpectedly accepted %q", unsafeOpen, got)
		}
	}
	for _, tc := range []struct {
		in   string
		want string
	}{
		{`C:\`, `\\?\C:\`},
		{`C:\ws\sub `, `\\?\C:\ws\sub `},
		{`C:\ws\sub.`, `\\?\C:\ws\sub.`},
		{`\\fileserver\share\skills`, `\\?\UNC\fileserver\share\skills`},
		{`C:\` + strings.Repeat("a", 260), `\\?\C:\` + strings.Repeat("a", 260)},
	} {
		opened, err := windowsOpenPath(tc.in)
		if err != nil || opened != tc.want {
			t.Fatalf("windowsOpenPath(%q) = (%q, %v), want (%q, nil)", tc.in, opened, err, tc.want)
		}
	}
}
