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

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestNonSearchableSkillDirReportsUnreadableWithZeroReadsAcrossAllHarnesses(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX chmod 0400 does not block directory search on Windows")
	}
	if os.Geteuid() == 0 {
		t.Skip("root bypasses POSIX 0400 directory permissions")
	}

	const secretCanary = "SECRET_NONSEARCHABLE_DIR_CANARY_8842"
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

	assertUnreadableZeroReads := func(t *testing.T, home, runtimeType, piAgentDir, skillName string) {
		t.Helper()
		piDir := ""
		if piAgentDir != "" {
			piDir = filepath.Join(home, piAgentDir)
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
		scan.RuntimeType = runtimeType
		encoded, err := json.Marshal(scan)
		if err != nil {
			t.Fatal(err)
		}
		rawOutcome, err := catalog.Handle(context.Background(), encoded)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(rawOutcome), secretCanary) {
			t.Fatalf("runtime=%s scan leaked canary: %s", runtimeType, string(rawOutcome))
		}
		var failed failedOutcome
		if err := json.Unmarshal(rawOutcome, &failed); err != nil {
			t.Fatal(err)
		}
		if failed.Outcome != wire.OutcomeFailed || failed.Error.Code != "LOCAL_SKILL_DIRECTORY_UNREADABLE" {
			t.Fatalf("runtime=%s outcome = %+v, want LOCAL_SKILL_DIRECTORY_UNREADABLE", runtimeType, failed)
		}
		if gotReads := readCounts[skillName]; gotReads != 0 {
			t.Errorf("runtime=%s manifest read count for %q = %d, want 0", runtimeType, skillName, gotReads)
		}
	}

	for _, tc := range harnesses {
		t.Run("direct_chmod0400/"+tc.runtimeType, func(t *testing.T) {
			t.Parallel()
			home := t.TempDir()
			skillDir := filepath.Join(home, tc.rootRel, "nonsearchable-direct")
			writeSkillFile(t, filepath.Join(skillDir, "SKILL.md"),
				"---\nname: nonsearchable-direct\ndescription: "+secretCanary+"\n---\n", 0o600)
			if err := os.Chmod(skillDir, 0o400); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(skillDir, 0o700) })

			assertUnreadableZeroReads(t, home, tc.runtimeType, tc.piAgentDir, "nonsearchable-direct")
		})

		t.Run("symlinked_vendor_chmod0400/"+tc.runtimeType, func(t *testing.T) {
			t.Parallel()
			home := t.TempDir()
			runtimeRoot := filepath.Join(home, tc.rootRel)
			vendorArchitect := filepath.Join(home, ".agents", "skills", "vendor", "architect")
			writeSkillFile(t, filepath.Join(vendorArchitect, "SKILL.md"),
				"---\nname: architect\ndescription: "+secretCanary+"\n---\n", 0o600)
			if err := os.MkdirAll(runtimeRoot, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := createTestDirectoryLink(vendorArchitect, filepath.Join(runtimeRoot, "architect")); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(vendorArchitect, 0o400); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(vendorArchitect, 0o700) })

			assertUnreadableZeroReads(t, home, tc.runtimeType, tc.piAgentDir, "architect")
		})
	}

	t.Run("readable_searchable_non_skill_container_short_circuits", func(t *testing.T) {
		t.Parallel()
		home := t.TempDir()
		runtimeRoot := filepath.Join(home, ".cursor", "skills")
		emptyContainer := filepath.Join(runtimeRoot, "plain-folder")
		if err := os.MkdirAll(emptyContainer, 0o700); err != nil {
			t.Fatal(err)
		}
		vendorArchitect := filepath.Join(home, ".agents", "skills", "vendor", "architect")
		writeSkillFile(t, filepath.Join(vendorArchitect, "SKILL.md"),
			"---\nname: architect\ndescription: Readable vendor skill\n---\n", 0o600)
		if err := createTestDirectoryLink(vendorArchitect, filepath.Join(runtimeRoot, "architect")); err != nil {
			t.Fatal(err)
		}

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
		scanned := handleOutcome[scannedOutcome](t, catalog, scan)
		if scanned.Outcome != wire.OutcomeSucceeded || len(scanned.Items) != 1 || scanned.Items[0].Name != "architect" {
			t.Fatalf("scan outcome = %+v, want succeeded with only [architect]", scanned)
		}
		if scanned.Items[0].NativeEnabled == nil || !*scanned.Items[0].NativeEnabled || scanned.Items[0].NativeSource != "cursor" {
			t.Fatalf("architect item = %+v, want NativeEnabled=true NativeSource=cursor", scanned.Items[0])
		}
		if got := readCounts["architect"]; got != 1 {
			t.Errorf("architect read count = %d, want 1", got)
		}
	})

	t.Run("hasRegularOrLinkEntry_distinguishes_eacces_from_enoent", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		emptyDir := filepath.Join(root, "empty")
		if err := os.MkdirAll(emptyDir, 0o700); err != nil {
			t.Fatal(err)
		}
		dEmpty, err := openSkillDir(emptyDir, os.Getuid())
		if err != nil {
			t.Fatalf("openSkillDir(empty): %v", err)
		}
		defer dEmpty.Close()
		found, err := dEmpty.hasRegularOrLinkEntry("SKILL.md")
		if found || err != nil {
			t.Fatalf("empty dir hasRegularOrLinkEntry(SKILL.md) = (%v, %v), want (false, nil)", found, err)
		}

		lockedDir := filepath.Join(root, "locked")
		writeSkillFile(t, filepath.Join(lockedDir, "SKILL.md"), "---\nname: locked\ndescription: x\n---\n", 0o600)
		if err := os.Chmod(lockedDir, 0o400); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(lockedDir, 0o700) })
		dLocked, err := openSkillDir(lockedDir, os.Getuid())
		if err != nil {
			t.Fatalf("openSkillDir(locked): %v", err)
		}
		defer dLocked.Close()
		found, err = dLocked.hasRegularOrLinkEntry("SKILL.md")
		if found || !isPermissionError(err) {
			t.Fatalf("chmod 0400 dir hasRegularOrLinkEntry(SKILL.md) = (%v, %v), want (false, EACCES)", found, err)
		}
	})
}
