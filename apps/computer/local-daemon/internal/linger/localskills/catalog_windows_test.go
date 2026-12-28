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
			home := filepath.Join(t.TempDir(), "Usuário Habilidade")
			root := skillRoots(home, runtimeType, "")[0]
			manifest := filepath.Join(root, "native-skill", "SKILL.md")
			if err := privatefs.WriteFile(manifest, []byte("---\nname: native-skill\ndescription: Contenu français é\n---\n"), true); err != nil {
				t.Fatal(err)
			}
			if err := privatefs.WriteFile(filepath.Join(root, "native-skill", "scripts", "run.ps1"), []byte("Write-Output 'Café'\n"), true); err != nil {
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
					t.Fatalf("package outside-skill = %+v, want LOCAL_SKILL_UNSAFE_PATH", failedPkg)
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

	for _, unsafeOpen := range []string{"", `\\.\pipe\test`, `C:\temp\skill:ads`} {
		if got, err := windowsOpenPath(unsafeOpen); err == nil {
			t.Fatalf("windowsOpenPath(%q) unexpectedly accepted %q", unsafeOpen, got)
		}
	}
	longPath := `C:\` + strings.Repeat("a", 260)
	opened, err := windowsOpenPath(longPath)
	if err != nil || opened != `\\?\`+longPath {
		t.Fatalf("windowsOpenPath(longPath) = (%q, %v), want (%q, nil)", opened, err, `\\?\`+longPath)
	}
}
