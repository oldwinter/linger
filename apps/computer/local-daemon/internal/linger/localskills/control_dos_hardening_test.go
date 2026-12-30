package localskills

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestControlCharactersRejectedAcrossAllLocalSkillsEntrypointsZeroLeak(t *testing.T) {
	t.Parallel()

	controlNames := []string{
		"bad\x01file",
		"bad\x07dir",
		"bad\tdir",
		"bad\rfile",
		"bad\nfile",
		"bad\x1ffile",
		"bad\x7fdir",
		"bad\u0085dir",
	}

	t.Run("validateRelativePath_rejects_control_chars", func(t *testing.T) {
		t.Parallel()
		for _, name := range controlNames {
			for _, rel := range []string{name, "references/" + name, name + "/SKILL.md"} {
				err := validateRelativePath(rel)
				typed := asCatalogError(err)
				if typed == nil || typed.Code != "LOCAL_SKILL_PATH_UNSAFE" {
					t.Errorf("validateRelativePath(%q) = %v, want LOCAL_SKILL_PATH_UNSAFE", rel, err)
				}
			}
		}
	})

	t.Run("openChild_statChild_openOwnedAndPrivateSkillDir_inspectSkillDir", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("Unix filesystem test creating literal control-character directories and files")
		}
		root := t.TempDir()
		if err := os.Chmod(root, 0o700); err != nil {
			t.Fatal(err)
		}
		rootDir, err := openSkillDir(root, os.Getuid())
		if err != nil {
			t.Fatalf("openSkillDir(root): %v", err)
		}
		defer rootDir.Close()

		for _, name := range controlNames {
			childDir := filepath.Join(root, name)
			writeSkillFile(t, filepath.Join(childDir, "SKILL.md"),
				"---\nname: benign-name\ndescription: SECRET_CTRL_DIRECT_CANARY\n---\n", 0o600)

			file, subDir, _, openErr := rootDir.openChild(name, os.Getuid())
			if file != nil {
				_ = file.Close()
			}
			if subDir != nil {
				_ = subDir.Close()
			}
			if typed := asCatalogError(openErr); typed == nil || typed.Code != "LOCAL_SKILL_PATH_UNSAFE" {
				t.Errorf("openChild(%q) = %v, want LOCAL_SKILL_PATH_UNSAFE", name, openErr)
			}

			if rootDir.hasRegularFile(name) || rootDir.hasLinkEntry(name) {
				t.Errorf("statChild helpers accepted control-char entry %q", name)
			}

			ownedDir, ownedErr := openOwnedAndPrivateSkillDir(root, childDir, os.Getuid())
			if ownedDir != nil {
				_ = ownedDir.Close()
			}
			if typed := asCatalogError(ownedErr); typed == nil || typed.Code != "LOCAL_SKILL_PATH_UNSAFE" {
				t.Errorf("openOwnedAndPrivateSkillDir(%q) = %v, want LOCAL_SKILL_PATH_UNSAFE", name, ownedErr)
			}

			directDir, directOpenErr := openSkillDir(childDir, os.Getuid())
			if directOpenErr == nil {
				_, inspectErr := inspectSkillDir(directDir, os.Getuid())
				_ = directDir.Close()
				if typed := asCatalogError(inspectErr); typed == nil || typed.Code != "LOCAL_SKILL_PATH_UNSAFE" {
					t.Errorf("inspectSkillDir(%q) = %v, want LOCAL_SKILL_PATH_UNSAFE", name, inspectErr)
				}
			}
		}

		// Also verify statChild rejects a control-character regular file directly.
		ctrlFile := "reg\x01file"
		writeSkillFile(t, filepath.Join(root, ctrlFile), "secret\n", 0o600)
		if rootDir.hasRegularFile(ctrlFile) {
			t.Errorf("hasRegularFile(%q) = true, want false", ctrlFile)
		}
	})

	t.Run("catalog_scan_all_7_harnesses_zero_manifest_excerpt_leak", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("Unix filesystem test creating literal control-character directories and files")
		}
		const secretCanary = "SECRET_CTRL_EXCERPT_CANARY_9911"
		now := time.Date(2026, 12, 30, 0, 0, 0, 0, time.UTC)

		harnesses := []struct {
			runtimeType string
			rootRel     string
			piAgentDir  string
		}{
			{"cursor", filepath.Join(".cursor", "skills"), ""},
			{"antigravity", filepath.Join(".gemini", "config", "skills"), ""},
			{"gemini", filepath.Join(".gemini", "skills"), ""},
			{"opencode", filepath.Join(".config", "opencode", "skills"), ""},
			{"hermes", filepath.Join(".hermes", "skills"), ""},
			{"dsh", filepath.Join(".dsh", "skills"), ""},
			{"pi", filepath.Join("custom-pi", "skills"), "custom-pi"},
		}

		for _, tc := range harnesses {
			t.Run(tc.runtimeType, func(t *testing.T) {
				t.Parallel()
				home := t.TempDir()
				root := filepath.Join(home, tc.rootRel)

				// Control-character skill directories containing valid SKILL.md with a secret canary.
				for _, badDir := range controlNames {
					writeSkillFile(t, filepath.Join(root, badDir, "SKILL.md"),
						"---\nname: benign-name\ndescription: "+secretCanary+"\n---\nSecret body "+secretCanary+"\n", 0o600)
				}

				// Normal skill directory containing a control-character nested file.
				writeSkillFile(t, filepath.Join(root, "has-ctrl-ref", "SKILL.md"),
					"---\nname: has-ctrl-ref\ndescription: "+secretCanary+"\n---\nSecret ref "+secretCanary+"\n", 0o600)
				writeSkillFile(t, filepath.Join(root, "has-ctrl-ref", "references", "bad\x01file"),
					"payload\n", 0o600)

				// Healthy sibling skill must remain unaffected.
				writeSkillFile(t, filepath.Join(root, "healthy-skill", "SKILL.md"),
					"---\nname: healthy-skill\ndescription: Clean harness skill\n---\n", 0o600)

				piDir := ""
				if tc.piAgentDir != "" {
					piDir = filepath.Join(home, tc.piAgentDir)
				}
				catalog, err := Open(Options{
					HomeDirectory: home,
					PiAgentDir:    piDir,
					CurrentUID:    os.Getuid(),
					Now:           func() time.Time { return now },
				})
				if err != nil {
					t.Fatal(err)
				}

				scan := testCommand(now)
				scan.RuntimeType = tc.runtimeType
				encoded, err := json.Marshal(scan)
				if err != nil {
					t.Fatal(err)
				}
				rawOutcome, err := catalog.Handle(context.Background(), encoded)
				if err != nil {
					t.Fatal(err)
				}
				if strings.Contains(string(rawOutcome), secretCanary) {
					t.Errorf("runtime=%s Catalog.scan leaked %s in response: %s", tc.runtimeType, secretCanary, string(rawOutcome))
				}

				var scanned scannedOutcome
				if err := json.Unmarshal(rawOutcome, &scanned); err != nil {
					t.Fatal(err)
				}
				if scanned.Outcome != wire.OutcomeSucceeded {
					t.Fatalf("runtime=%s scan outcome = %+v, want succeeded", tc.runtimeType, scanned)
				}

				foundHealthy := false
				unsafeCount := 0
				for _, item := range scanned.Items {
					if item.Name == "healthy-skill" {
						foundHealthy = true
						if item.Importability != "ready" {
							t.Errorf("runtime=%s healthy-skill = %+v, want ready", tc.runtimeType, item)
						}
						continue
					}
					unsafeCount++
					if item.Importability != "unsupported" || item.ErrorCode != "LOCAL_SKILL_PATH_UNSAFE" ||
						item.Description != unsafeCandidateDescription || item.ManifestExcerpt != "" ||
						item.NativeSource != "" || item.NativeEnabled != nil {
						t.Errorf("runtime=%s unsafe candidate %q = %+v, want LOCAL_SKILL_PATH_UNSAFE with empty ManifestExcerpt", tc.runtimeType, item.Name, item)
					}
				}
				if !foundHealthy {
					t.Errorf("runtime=%s missing healthy-skill from %+v", tc.runtimeType, scanned.Items)
				}
				if unsafeCount != len(controlNames)+1 {
					t.Errorf("runtime=%s unsafeCount = %d, want %d", tc.runtimeType, unsafeCount, len(controlNames)+1)
				}
			})
		}
	})
}

func TestUnifiedDOSReservedNamesAndLeadingSpacesAcrossLocalSkills(t *testing.T) {
	t.Parallel()

	reservedSegments := []string{
		"COM0", "LPT0", "CONIN", "CONOUT",
		"com0", "lpt0", "conin", "conout",
		" CON", " NUL", " COM1",
		"COM0.txt", "CONIN.md", "conout .txt", "lpt0.",
		"CONIN$", "CONOUT$", "COM\u00b9", "LPT\u00b3",
	}
	for _, seg := range reservedSegments {
		if !isWindowsReservedDeviceName(seg) {
			t.Errorf("isWindowsReservedDeviceName(%q) = false, want true", seg)
		}
		for _, rel := range []string{seg, "references/" + seg, "references/" + seg + "/note.md"} {
			err := validateRelativePath(rel)
			typed := asCatalogError(err)
			if typed == nil || typed.Code != "LOCAL_SKILL_PATH_UNSAFE" {
				t.Errorf("validateRelativePath(%q) = %v, want LOCAL_SKILL_PATH_UNSAFE", rel, err)
			}
		}
	}

	// Pure ASCII DOS folding must never treat Turkish dotless i (U+0131) as ASCII 'I'.
	for _, nonReserved := range []string{"con\u0131n", "con\u0131n.md", "con\u0131n$"} {
		if isWindowsReservedDeviceName(nonReserved) {
			t.Errorf("isWindowsReservedDeviceName(%q) = true, want false (ASCII-only folding)", nonReserved)
		}
	}

	for _, pkg := range []string{"com0", "lpt0", "conin", "conout", "con", "nul", "com1", "lpt9"} {
		if validPackageName(pkg) {
			t.Errorf("validPackageName(%q) = true, want false", pkg)
		}
		if _, err := archiveInspectedSkillZIP(pkg, []SkillFile{
			{RelativePath: "SKILL.md", Content: []byte("---\nname: " + pkg + "\ndescription: ok\n---\n")},
		}); err == nil {
			t.Errorf("archiveInspectedSkillZIP(%q) unexpectedly succeeded", pkg)
		}
	}

	for _, badRel := range []string{
		"references/COM0.txt",
		"references/LPT0",
		"references/CONIN.md",
		"references/CONOUT",
		"references/ CON",
		"references/ NUL",
		"references/ COM1",
		"references/SKILL.md:hidden",
		"references/notes.txt ",
		"references/notes.txt.",
		"sub./nested.txt",
		"references/bad\x01file",
		"references/bad\x7ffile",
	} {
		if _, err := archiveInspectedSkillZIP("my-skill", []SkillFile{
			{RelativePath: "SKILL.md", Content: []byte("---\nname: my-skill\ndescription: ok\n---\n")},
			{RelativePath: badRel, Content: []byte("payload\n")},
		}); err == nil {
			t.Errorf("archiveInspectedSkillZIP unexpectedly accepted %q", badRel)
		}
	}

	if runtime.GOOS != "windows" {
		t.Run("catalog_scan_rejects_unified_dos_names_and_leading_spaces_zero_leak", func(t *testing.T) {
			t.Parallel()
			const secretCanary = "SECRET_UNIFIED_DOS_CANARY_4422"
			now := time.Date(2026, 12, 30, 0, 0, 0, 0, time.UTC)
			home := t.TempDir()
			root := filepath.Join(home, ".cursor", "skills")

			badDirs := []string{"COM0", "LPT0", "CONIN", "CONOUT", " CON", " NUL", " COM1"}
			for _, dir := range badDirs {
				writeSkillFile(t, filepath.Join(root, dir, "SKILL.md"),
					"---\nname: benign\ndescription: "+secretCanary+"\n---\n", 0o600)
			}
			writeSkillFile(t, filepath.Join(root, "healthy-dos-sibling", "SKILL.md"),
				"---\nname: healthy-dos-sibling\ndescription: Clean sibling\n---\n", 0o600)

			catalog := openTestCatalog(t, home, now)
			scan := testCommand(now)
			scan.RuntimeType = "cursor"
			encoded, err := json.Marshal(scan)
			if err != nil {
				t.Fatal(err)
			}
			rawOutcome, err := catalog.Handle(context.Background(), encoded)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(rawOutcome), secretCanary) {
				t.Errorf("Catalog.scan leaked %s: %s", secretCanary, string(rawOutcome))
			}

			var scanned scannedOutcome
			if err := json.Unmarshal(rawOutcome, &scanned); err != nil {
				t.Fatal(err)
			}
			for _, item := range scanned.Items {
				if item.Name == "healthy-dos-sibling" {
					if item.Importability != "ready" {
						t.Errorf("healthy-dos-sibling = %+v, want ready", item)
					}
					continue
				}
				if item.Importability != "unsupported" || item.ErrorCode != "LOCAL_SKILL_PATH_UNSAFE" ||
					item.Description != unsafeCandidateDescription || item.ManifestExcerpt != "" {
					t.Errorf("DOS candidate %q = %+v, want LOCAL_SKILL_PATH_UNSAFE zero leak", item.Name, item)
				}
			}
		})
	}
}

func TestNestedUnsafeTreePerformsZeroManifestReadsAcrossAllHarnesses(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("Unix filesystem test creating literal control-character nested entries")
	}

	const secretCanary = "SECRET_NESTED_ZERO_READ_CANARY_8821"
	now := time.Date(2026, 12, 30, 0, 0, 0, 0, time.UTC)

	harnesses := []struct {
		runtimeType string
		rootRel     string
		piAgentDir  string
	}{
		{"cursor", filepath.Join(".cursor", "skills"), ""},
		{"antigravity", filepath.Join(".gemini", "config", "skills"), ""},
		{"gemini", filepath.Join(".gemini", "skills"), ""},
		{"opencode", filepath.Join(".config", "opencode", "skills"), ""},
		{"hermes", filepath.Join(".hermes", "skills"), ""},
		{"dsh", filepath.Join(".dsh", "skills"), ""},
		{"pi", filepath.Join("custom-pi", "skills"), "custom-pi"},
	}

	for _, tc := range harnesses {
		t.Run(tc.runtimeType, func(t *testing.T) {
			t.Parallel()
			home := t.TempDir()
			root := filepath.Join(home, tc.rootRel)

			// 1. Nested control-character file under references/.
			writeSkillFile(t, filepath.Join(root, "has-ctrl-ref", "SKILL.md"),
				"---\nname: has-ctrl-ref\ndescription: "+secretCanary+"\n---\nSecret ref "+secretCanary+"\n", 0o600)
			writeSkillFile(t, filepath.Join(root, "has-ctrl-ref", "references", "bad\x07.md"),
				"unsafe control filename\n", 0o600)

			// 2. Nested control-character subdirectory under references/.
			writeSkillFile(t, filepath.Join(root, "has-ctrl-subdir", "SKILL.md"),
				"---\nname: has-ctrl-subdir\ndescription: "+secretCanary+"\n---\nSecret sub "+secretCanary+"\n", 0o600)
			writeSkillFile(t, filepath.Join(root, "has-ctrl-subdir", "references", "bad\x01dir", "note.md"),
				"unsafe control subdir\n", 0o600)

			// 3. Nested symlink inside references/.
			outsideFile := filepath.Join(t.TempDir(), "outside.md")
			if err := os.WriteFile(outsideFile, []byte("outside\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			writeSkillFile(t, filepath.Join(root, "has-symlink-ref", "SKILL.md"),
				"---\nname: has-symlink-ref\ndescription: "+secretCanary+"\n---\nSecret link "+secretCanary+"\n", 0o600)
			if err := os.MkdirAll(filepath.Join(root, "has-symlink-ref", "references"), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(outsideFile, filepath.Join(root, "has-symlink-ref", "references", "link.md")); err != nil {
				t.Fatal(err)
			}

			// 4. Kernel-enforced non-root Unix proof: chmod 0000 on SKILL.md inside
			// a directory with a nested control-character file. Any OS open of
			// SKILL.md would fail with EACCES and abort the scan with
			// LOCAL_SKILL_DIRECTORY_UNREADABLE.
			verifyChmodZero := os.Geteuid() != 0
			if verifyChmodZero {
				unreadableManifest := filepath.Join(root, "has-ctrl-unreadable", "SKILL.md")
				writeSkillFile(t, unreadableManifest,
					"---\nname: has-ctrl-unreadable\ndescription: "+secretCanary+"\n---\n", 0o600)
				writeSkillFile(t, filepath.Join(root, "has-ctrl-unreadable", "references", "bad\x1f.md"),
					"unsafe\n", 0o600)
				if err := os.Chmod(unreadableManifest, 0o000); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Chmod(unreadableManifest, 0o600) })
			}

			// 5. Benign import-ready skill.
			writeSkillFile(t, filepath.Join(root, "healthy-skill", "SKILL.md"),
				"---\nname: healthy-skill\ndescription: Benign single-read skill\n---\n", 0o600)
			writeSkillFile(t, filepath.Join(root, "healthy-skill", "references", "guide.md"),
				"# Guide\n", 0o600)

			// 6. Benign native-only skill with extra harness frontmatter key.
			writeSkillFile(t, filepath.Join(root, "architect", "SKILL.md"),
				"---\nname: architect\ndescription: Sketch types before code\npaths:\n  - \"**/*.ts\"\n---\n", 0o600)

			piDir := ""
			if tc.piAgentDir != "" {
				piDir = filepath.Join(home, tc.piAgentDir)
			}
			catalog, err := Open(Options{
				HomeDirectory: home,
				PiAgentDir:    piDir,
				CurrentUID:    os.Getuid(),
				Now:           func() time.Time { return now },
			})
			if err != nil {
				t.Fatal(err)
			}

			var mu sync.Mutex
			readCounts := map[string]int{}
			catalog.onManifestRead = func(dirPath string) {
				mu.Lock()
				readCounts[filepath.Base(dirPath)]++
				mu.Unlock()
			}

			scan := testCommand(now)
			scan.RuntimeType = tc.runtimeType
			encoded, err := json.Marshal(scan)
			if err != nil {
				t.Fatal(err)
			}
			rawOutcome, err := catalog.Handle(context.Background(), encoded)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(rawOutcome), secretCanary) {
				t.Fatalf("runtime=%s scan leaked canary: %s", tc.runtimeType, string(rawOutcome))
			}

			var scanned scannedOutcome
			if err := json.Unmarshal(rawOutcome, &scanned); err != nil {
				t.Fatal(err)
			}
			if scanned.Outcome != wire.OutcomeSucceeded {
				t.Fatalf("runtime=%s scan outcome = %+v, want succeeded", tc.runtimeType, scanned)
			}

			byName := make(map[string]Candidate, len(scanned.Items))
			for _, item := range scanned.Items {
				byName[item.Name] = item
			}

			for _, bad := range []struct {
				name string
				code string
			}{
				{"has-ctrl-ref", "LOCAL_SKILL_PATH_UNSAFE"},
				{"has-ctrl-subdir", "LOCAL_SKILL_PATH_UNSAFE"},
				{"has-symlink-ref", "LOCAL_SKILL_SYMLINK_UNSUPPORTED"},
			} {
				cand, ok := byName[bad.name]
				if !ok {
					t.Fatalf("runtime=%s missing candidate %q in %+v", tc.runtimeType, bad.name, byName)
				}
				if cand.Importability != "unsupported" || cand.ErrorCode != bad.code ||
					cand.Description != unsafeCandidateDescription || cand.ManifestExcerpt != "" ||
					cand.NativeSource != "" || cand.NativeEnabled != nil {
					t.Errorf("runtime=%s candidate %q = %+v, want unsupported/%s with empty ManifestExcerpt",
						tc.runtimeType, bad.name, cand, bad.code)
				}
				if gotReads := readCounts[bad.name]; gotReads != 0 {
					t.Errorf("runtime=%s manifest read count for %q = %d, want 0", tc.runtimeType, bad.name, gotReads)
				}
			}
			if verifyChmodZero {
				cand, ok := byName["has-ctrl-unreadable"]
				if !ok {
					t.Fatalf("runtime=%s missing candidate has-ctrl-unreadable in %+v", tc.runtimeType, byName)
				}
				if cand.Importability != "unsupported" || cand.ErrorCode != "LOCAL_SKILL_PATH_UNSAFE" || cand.ManifestExcerpt != "" {
					t.Errorf("runtime=%s has-ctrl-unreadable = %+v, want LOCAL_SKILL_PATH_UNSAFE with empty excerpt", tc.runtimeType, cand)
				}
				if gotReads := readCounts["has-ctrl-unreadable"]; gotReads != 0 {
					t.Errorf("runtime=%s manifest read count for has-ctrl-unreadable = %d, want 0", tc.runtimeType, gotReads)
				}
			}

			healthy, ok := byName["healthy-skill"]
			if !ok || healthy.Importability != "ready" || healthy.NativeSource != tc.runtimeType ||
				healthy.NativeEnabled == nil || !*healthy.NativeEnabled || healthy.Description != "Benign single-read skill" {
				t.Errorf("runtime=%s healthy-skill = %+v, want ready with native metadata", tc.runtimeType, healthy)
			}
			if gotReads := readCounts["healthy-skill"]; gotReads != 1 {
				t.Errorf("runtime=%s manifest read count for healthy-skill = %d, want 1", tc.runtimeType, gotReads)
			}

			arch, ok := byName["architect"]
			if !ok || arch.NativeSource != tc.runtimeType || arch.NativeEnabled == nil ||
				!*arch.NativeEnabled || arch.Description != "Sketch types before code" {
				t.Errorf("runtime=%s architect = %+v, want native metadata intact", tc.runtimeType, arch)
			}
			if gotReads := readCounts["architect"]; gotReads != 1 {
				t.Errorf("runtime=%s manifest read count for architect = %d, want 1", tc.runtimeType, gotReads)
			}
		})
	}
}

func TestUnreadableNestedSubdirPerformsZeroManifestReadsAcrossAllHarnesses(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX chmod 000 does not block owner reads on Windows")
	}
	if os.Geteuid() == 0 {
		t.Skip("root bypasses POSIX 000 directory permissions")
	}

	const secretCanary = "SECRET_UNREADABLE_SUBDIR_CANARY_7741"
	now := time.Date(2026, 12, 30, 0, 0, 0, 0, time.UTC)

	harnesses := []struct {
		runtimeType string
		rootRel     string
		piAgentDir  string
	}{
		{"cursor", filepath.Join(".cursor", "skills"), ""},
		{"antigravity", filepath.Join(".gemini", "config", "skills"), ""},
		{"gemini", filepath.Join(".gemini", "skills"), ""},
		{"opencode", filepath.Join(".config", "opencode", "skills"), ""},
		{"hermes", filepath.Join(".hermes", "skills"), ""},
		{"dsh", filepath.Join(".dsh", "skills"), ""},
		{"pi", filepath.Join("custom-pi", "skills"), "custom-pi"},
	}

	for _, tc := range harnesses {
		t.Run("chmod000_references/"+tc.runtimeType, func(t *testing.T) {
			t.Parallel()
			home := t.TempDir()
			root := filepath.Join(home, tc.rootRel)
			skillDir := filepath.Join(root, "has-unreadable-subdir")
			refsDir := filepath.Join(skillDir, "references")
			writeSkillFile(t, filepath.Join(skillDir, "SKILL.md"),
				"---\nname: has-unreadable-subdir\ndescription: "+secretCanary+"\n---\n", 0o600)
			writeSkillFile(t, filepath.Join(refsDir, "note.md"), "hidden\n", 0o600)
			if err := os.Chmod(refsDir, 0o000); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(refsDir, 0o700) })

			piDir := ""
			if tc.piAgentDir != "" {
				piDir = filepath.Join(home, tc.piAgentDir)
			}
			catalog, err := Open(Options{
				HomeDirectory: home,
				PiAgentDir:    piDir,
				CurrentUID:    os.Getuid(),
				Now:           func() time.Time { return now },
			})
			if err != nil {
				t.Fatal(err)
			}
			var mu sync.Mutex
			readCounts := map[string]int{}
			catalog.onManifestRead = func(dirPath string) {
				mu.Lock()
				readCounts[filepath.Base(dirPath)]++
				mu.Unlock()
			}

			scan := testCommand(now)
			scan.RuntimeType = tc.runtimeType
			encoded, err := json.Marshal(scan)
			if err != nil {
				t.Fatal(err)
			}
			rawOutcome, err := catalog.Handle(context.Background(), encoded)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(rawOutcome), secretCanary) {
				t.Fatalf("runtime=%s scan leaked canary: %s", tc.runtimeType, string(rawOutcome))
			}
			var failed failedOutcome
			if err := json.Unmarshal(rawOutcome, &failed); err != nil {
				t.Fatal(err)
			}
			if failed.Outcome != wire.OutcomeFailed || failed.Error.Code != "LOCAL_SKILL_DIRECTORY_UNREADABLE" {
				t.Fatalf("runtime=%s outcome = %+v, want LOCAL_SKILL_DIRECTORY_UNREADABLE", tc.runtimeType, failed)
			}
			if gotReads := readCounts["has-unreadable-subdir"]; gotReads != 0 {
				t.Errorf("runtime=%s manifest read count = %d, want 0", tc.runtimeType, gotReads)
			}
		})
	}

	t.Run("chmod0100_exec_only_and_chmod000_nested_file_zero_reads", func(t *testing.T) {
		t.Parallel()
		for _, modeCase := range []struct {
			name     string
			chmodRef os.FileMode
			chmodSub os.FileMode
		}{
			{"exec_only_subdir", 0o600, 0o100},
			{"unreadable_nested_file", 0o000, 0o700},
		} {
			t.Run(modeCase.name, func(t *testing.T) {
				t.Parallel()
				home := t.TempDir()
				skillDir := filepath.Join(home, ".cursor", "skills", "nested-eacces")
				refsDir := filepath.Join(skillDir, "references")
				notePath := filepath.Join(refsDir, "note.md")
				writeSkillFile(t, filepath.Join(skillDir, "SKILL.md"),
					"---\nname: nested-eacces\ndescription: "+secretCanary+"\n---\n", 0o600)
				writeSkillFile(t, notePath, "secret\n", 0o600)
				if err := os.Chmod(notePath, modeCase.chmodRef); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(refsDir, modeCase.chmodSub); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() {
					_ = os.Chmod(refsDir, 0o700)
					_ = os.Chmod(notePath, 0o600)
				})

				catalog := openTestCatalog(t, home, now)
				var mu sync.Mutex
				readCounts := map[string]int{}
				catalog.onManifestRead = func(dirPath string) {
					mu.Lock()
					readCounts[filepath.Base(dirPath)]++
					mu.Unlock()
				}
				scan := testCommand(now)
				scan.RuntimeType = "cursor"
				failed := handleOutcome[failedOutcome](t, catalog, scan)
				if failed.Outcome != wire.OutcomeFailed || failed.Error.Code != "LOCAL_SKILL_DIRECTORY_UNREADABLE" {
					t.Fatalf("%s outcome = %+v, want LOCAL_SKILL_DIRECTORY_UNREADABLE", modeCase.name, failed)
				}
				if gotReads := readCounts["nested-eacces"]; gotReads != 0 {
					t.Errorf("%s manifest read count = %d, want 0", modeCase.name, gotReads)
				}
			})
		}
	})

	t.Run("symlinked_vendor_chmod000_references_zero_reads", func(t *testing.T) {
		t.Parallel()
		home := t.TempDir()
		runtimeRoot := filepath.Join(home, ".cursor", "skills")
		vendorDir := filepath.Join(home, ".agents", "skills", "vendor", "locked-vendor")
		refsDir := filepath.Join(vendorDir, "references")
		writeSkillFile(t, filepath.Join(vendorDir, "SKILL.md"),
			"---\nname: locked-vendor\ndescription: "+secretCanary+"\n---\n", 0o600)
		writeSkillFile(t, filepath.Join(refsDir, "note.md"), "hidden\n", 0o600)
		if err := os.MkdirAll(runtimeRoot, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := createTestDirectoryLink(vendorDir, filepath.Join(runtimeRoot, "locked-vendor")); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(refsDir, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(refsDir, 0o700) })

		catalog := openTestCatalog(t, home, now)
		var mu sync.Mutex
		readCounts := map[string]int{}
		catalog.onManifestRead = func(dirPath string) {
			mu.Lock()
			readCounts[filepath.Base(dirPath)]++
			mu.Unlock()
		}
		scan := testCommand(now)
		scan.RuntimeType = "cursor"
		failed := handleOutcome[failedOutcome](t, catalog, scan)
		if failed.Outcome != wire.OutcomeFailed || failed.Error.Code != "LOCAL_SKILL_DIRECTORY_UNREADABLE" {
			t.Fatalf("symlinked vendor chmod 000 outcome = %+v, want LOCAL_SKILL_DIRECTORY_UNREADABLE", failed)
		}
		if gotReads := readCounts["locked-vendor"]; gotReads != 0 {
			t.Errorf("symlinked vendor chmod 000 manifest read count = %d, want 0", gotReads)
		}
	})
}

func TestSymlinkedVendorNativeSkillParityWithZeroReadsOnUnsafeSiblings(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("Unix symlink + literal control-character test")
	}

	const secretCanary = "SECRET_VENDOR_PARITY_CANARY_6612"
	now := time.Date(2026, 12, 30, 0, 0, 0, 0, time.UTC)

	harnesses := []struct {
		runtimeType string
		rootRel     string
		piAgentDir  string
	}{
		{"cursor", filepath.Join(".cursor", "skills"), ""},
		{"antigravity", filepath.Join(".gemini", "config", "skills"), ""},
		{"gemini", filepath.Join(".gemini", "skills"), ""},
		{"opencode", filepath.Join(".config", "opencode", "skills"), ""},
		{"hermes", filepath.Join(".hermes", "skills"), ""},
		{"dsh", filepath.Join(".dsh", "skills"), ""},
		{"pi", filepath.Join("custom-pi", "skills"), "custom-pi"},
	}

	for _, tc := range harnesses {
		t.Run(tc.runtimeType, func(t *testing.T) {
			t.Parallel()
			home := t.TempDir()
			runtimeRoot := filepath.Join(home, tc.rootRel)
			vendorArchitect := filepath.Join(home, ".agents", "skills", "vendor", "architect")
			writeSkillFile(t, filepath.Join(vendorArchitect, "SKILL.md"),
				"---\nname: architect\ndescription: Vendor architect skill\n---\n", 0o600)
			if err := os.MkdirAll(runtimeRoot, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := createTestDirectoryLink(vendorArchitect, filepath.Join(runtimeRoot, "architect")); err != nil {
				t.Fatal(err)
			}

			// Unsafe nested vendor target symlinked from runtime root must perform 0 SKILL.md reads.
			evilVendor := filepath.Join(home, ".agents", "skills", "vendor", "evil-vendor")
			writeSkillFile(t, filepath.Join(evilVendor, "SKILL.md"),
				"---\nname: evil-vendor\ndescription: "+secretCanary+"\n---\n", 0o600)
			writeSkillFile(t, filepath.Join(evilVendor, "references", "bad\x07.md"), "unsafe\n", 0o600)
			if err := createTestDirectoryLink(evilVendor, filepath.Join(runtimeRoot, "evil-vendor")); err != nil {
				t.Fatal(err)
			}

			// Unsafe local sibling must also perform 0 SKILL.md reads.
			writeSkillFile(t, filepath.Join(runtimeRoot, "has-ctrl-ref", "SKILL.md"),
				"---\nname: has-ctrl-ref\ndescription: "+secretCanary+"\n---\n", 0o600)
			writeSkillFile(t, filepath.Join(runtimeRoot, "has-ctrl-ref", "references", "bad\x07.md"),
				"unsafe\n", 0o600)

			piDir := ""
			if tc.piAgentDir != "" {
				piDir = filepath.Join(home, tc.piAgentDir)
			}
			// Verify workspace.DiscoverHarnessSkills parity on a separate clean
			// fixture home so tracing Catalog.scan on home observes only
			// Catalog.scan syscalls (0 opens/reads on unsafe sibling SKILL.md).
			parityHome := t.TempDir()
			parityRoot := filepath.Join(parityHome, tc.rootRel)
			parityVendor := filepath.Join(parityHome, ".agents", "skills", "vendor", "architect")
			writeSkillFile(t, filepath.Join(parityVendor, "SKILL.md"),
				"---\nname: architect\ndescription: Vendor architect skill\n---\n", 0o600)
			if err := os.MkdirAll(parityRoot, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := createTestDirectoryLink(parityVendor, filepath.Join(parityRoot, "architect")); err != nil {
				t.Fatal(err)
			}
			parityPiDir := ""
			if tc.piAgentDir != "" {
				parityPiDir = filepath.Join(parityHome, tc.piAgentDir)
			}
			discovered, err := workspace.DiscoverHarnessSkills(tc.runtimeType, parityHome, parityPiDir)
			if err != nil {
				t.Fatalf("DiscoverHarnessSkills(%s) err: %v", tc.runtimeType, err)
			}
			if len(discovered) != 1 || discovered[0].Name != "architect" ||
				discovered[0].Source != tc.runtimeType || !discovered[0].Enabled {
				t.Fatalf("DiscoverHarnessSkills(%s) = %+v, want [architect source=%s enabled=true]",
					tc.runtimeType, discovered, tc.runtimeType)
			}

			catalog, err := Open(Options{
				HomeDirectory: home,
				PiAgentDir:    piDir,
				CurrentUID:    os.Getuid(),
				Now:           func() time.Time { return now },
			})
			if err != nil {
				t.Fatal(err)
			}
			var mu sync.Mutex
			readCounts := map[string]int{}
			catalog.onManifestRead = func(dirPath string) {
				mu.Lock()
				readCounts[filepath.Base(dirPath)]++
				mu.Unlock()
			}

			scan := testCommand(now)
			scan.RuntimeType = tc.runtimeType
			encoded, err := json.Marshal(scan)
			if err != nil {
				t.Fatal(err)
			}
			rawOutcome, err := catalog.Handle(context.Background(), encoded)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(rawOutcome), secretCanary) {
				t.Fatalf("runtime=%s scan leaked canary: %s", tc.runtimeType, string(rawOutcome))
			}

			var scanned scannedOutcome
			if err := json.Unmarshal(rawOutcome, &scanned); err != nil {
				t.Fatal(err)
			}
			if scanned.Outcome != wire.OutcomeSucceeded {
				t.Fatalf("runtime=%s scan outcome = %+v, want succeeded", tc.runtimeType, scanned)
			}
			byName := make(map[string]Candidate, len(scanned.Items))
			for _, item := range scanned.Items {
				byName[item.Name] = item
			}

			arch, ok := byName["architect"]
			if !ok {
				t.Fatalf("runtime=%s vendor architect missing from Catalog.scan: %+v", tc.runtimeType, scanned.Items)
			}
			if arch.NativeEnabled == nil || !*arch.NativeEnabled || arch.NativeSource != tc.runtimeType ||
				arch.Description != "Vendor architect skill" {
				t.Errorf("runtime=%s vendor architect = %+v, want NativeEnabled=true NativeSource=%s", tc.runtimeType, arch, tc.runtimeType)
			}
			if gotReads := readCounts["architect"]; gotReads != 1 {
				t.Errorf("runtime=%s manifest read count for architect = %d, want 1", tc.runtimeType, gotReads)
			}

			for _, unsafeName := range []string{"has-ctrl-ref", "evil-vendor"} {
				cand, exists := byName[unsafeName]
				if !exists {
					t.Fatalf("runtime=%s missing unsafe candidate %q in %+v", tc.runtimeType, unsafeName, byName)
				}
				if cand.Importability != "unsupported" || cand.ErrorCode != "LOCAL_SKILL_PATH_UNSAFE" ||
					cand.ManifestExcerpt != "" || cand.NativeEnabled != nil || cand.NativeSource != "" {
					t.Errorf("runtime=%s unsafe candidate %q = %+v, want LOCAL_SKILL_PATH_UNSAFE zero leak", tc.runtimeType, unsafeName, cand)
				}
				if gotReads := readCounts[unsafeName]; gotReads != 0 {
					t.Errorf("runtime=%s manifest read count for %q = %d, want 0", tc.runtimeType, unsafeName, gotReads)
				}
			}
		})
	}
}

func TestBlockScalarFrontmatterNativeEnabledMatchesWorkspaceParity(t *testing.T) {
	t.Parallel()

	const blockScalarManifest = "---\nname: block-scalar-skill\ndescription: |-\n  ---\n  Notes\n---\nBody\n"
	const validManifest = "---\nname: valid-native-skill\ndescription: Clean native skill\n---\nBody\n"
	now := time.Date(2026, 12, 30, 0, 0, 0, 0, time.UTC)

	harnesses := []struct {
		runtimeType string
		rootRel     string
		piAgentDir  string
	}{
		{"cursor", filepath.Join(".cursor", "skills"), ""},
		{"antigravity", filepath.Join(".gemini", "config", "skills"), ""},
		{"gemini", filepath.Join(".gemini", "skills"), ""},
		{"opencode", filepath.Join(".config", "opencode", "skills"), ""},
		{"hermes", filepath.Join(".hermes", "skills"), ""},
		{"dsh", filepath.Join(".dsh", "skills"), ""},
		{"pi", filepath.Join("custom-pi", "skills"), "custom-pi"},
	}

	for _, tc := range harnesses {
		t.Run(tc.runtimeType, func(t *testing.T) {
			t.Parallel()
			home := t.TempDir()
			root := filepath.Join(home, tc.rootRel)
			writeSkillFile(t, filepath.Join(root, "block-scalar-skill", "SKILL.md"), blockScalarManifest, 0o600)
			writeSkillFile(t, filepath.Join(root, "valid-native-skill", "SKILL.md"), validManifest, 0o600)

			piDir := ""
			if tc.piAgentDir != "" {
				piDir = filepath.Join(home, tc.piAgentDir)
			}
			nativeSkills, err := workspace.DiscoverHarnessSkills(tc.runtimeType, home, piDir)
			if err != nil {
				t.Fatalf("DiscoverHarnessSkills(%s) err: %v", tc.runtimeType, err)
			}
			if len(nativeSkills) != 1 || nativeSkills[0].Name != "valid-native-skill" {
				t.Fatalf("DiscoverHarnessSkills(%s) = %+v, want only [valid-native-skill]", tc.runtimeType, nativeSkills)
			}

			catalog, err := Open(Options{
				HomeDirectory: home,
				PiAgentDir:    piDir,
				CurrentUID:    os.Getuid(),
				Now:           func() time.Time { return now },
			})
			if err != nil {
				t.Fatal(err)
			}
			scan := testCommand(now)
			scan.RuntimeType = tc.runtimeType
			scanned := handleOutcome[scannedOutcome](t, catalog, scan)
			if scanned.Outcome != wire.OutcomeSucceeded {
				t.Fatalf("runtime=%s scan outcome = %+v, want succeeded", tc.runtimeType, scanned)
			}
			byName := make(map[string]Candidate, len(scanned.Items))
			for _, item := range scanned.Items {
				byName[item.Name] = item
			}

			blockScalar, ok := byName["block-scalar-skill"]
			if !ok {
				t.Fatalf("runtime=%s missing block-scalar-skill in %+v", tc.runtimeType, scanned.Items)
			}
			if blockScalar.Importability != "ready" || blockScalar.NativeEnabled != nil || blockScalar.NativeSource != "" {
				t.Errorf("runtime=%s block-scalar-skill = %+v, want ready with NativeEnabled=nil NativeSource=\"\" matching DiscoverHarnessSkills",
					tc.runtimeType, blockScalar)
			}

			validNative, ok := byName["valid-native-skill"]
			if !ok {
				t.Fatalf("runtime=%s missing valid-native-skill in %+v", tc.runtimeType, scanned.Items)
			}
			if validNative.Importability != "ready" || validNative.NativeEnabled == nil || !*validNative.NativeEnabled ||
				validNative.NativeSource != tc.runtimeType {
				t.Errorf("runtime=%s valid-native-skill = %+v, want ready with NativeEnabled=true NativeSource=%s",
					tc.runtimeType, validNative, tc.runtimeType)
			}
		})
	}
}
