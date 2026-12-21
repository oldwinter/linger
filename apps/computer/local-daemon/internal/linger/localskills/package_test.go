package localskills

import (
	"archive/zip"
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"os"
	"path/filepath"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func testPackageCommand(now time.Time, runtimeType, skillName string) Command {
	return Command{
		Type: wire.TypeExecute, Kind: wire.KindSkillsPackage,
		ProtocolVersion: wire.ProtocolVersion, CommandID: "command-package",
		RunnerID: "computer-local", TenantID: "tenant-acme", OwnerActorID: "actor-alice",
		ConnectionEpoch: 1, ExpiresAt: now.Add(time.Hour),
		RuntimeType: runtimeType, SkillName: skillName,
	}
}

func TestCatalogPackagesReadySkillWithScriptsAndDigestCheck(t *testing.T) {
	home := t.TempDir()
	skillDir := filepath.Join(home, ".agents", "skills", "review-helper")
	writeSkillFile(t, filepath.Join(skillDir, "SKILL.md"), "---\nname: review-helper\ndescription: Review diffs safely\n---\n\n# Review\n", 0o600)
	writeSkillFile(t, filepath.Join(skillDir, "scripts", "check.sh"), "#!/bin/sh\necho ok\n", 0o700)
	writeSkillFile(t, filepath.Join(skillDir, "references", "guide.md"), "# Guide\n", 0o600)

	now := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	catalog := openTestCatalog(t, home, now)

	// First scan to obtain the expected canonical package digest.
	scan := testCommand(now)
	scan.RuntimeType = "codex"
	scanned := handleOutcome[scannedOutcome](t, catalog, scan)
	if len(scanned.Items) != 1 || scanned.Items[0].Importability != "ready" {
		t.Fatalf("unexpected scan items: %+v", scanned.Items)
	}

	// Package with matching expected digest succeeds.
	cmd := testPackageCommand(now, "codex", "review-helper")
	cmd.ExpectedPackageSHA256 = scanned.Items[0].PackageSHA256
	packaged := handleOutcome[packagedOutcome](t, catalog, cmd)
	if packaged.Outcome != wire.OutcomeSucceeded || packaged.Kind != wire.KindSkillsPackage {
		t.Fatalf("unexpected package outcome: %+v", packaged)
	}
	if packaged.SkillName != "review-helper" || packaged.FileCount != 3 || packaged.PackageSHA256 != scanned.Items[0].PackageSHA256 {
		t.Fatalf("unexpected packaged metadata: %+v", packaged)
	}
	if len(packaged.RiskFlags) != 2 || packaged.RiskFlags[0] != "contains_scripts" {
		t.Fatalf("expected script risk flags, got %v", packaged.RiskFlags)
	}
	archiveBytes, err := base64.StdEncoding.DecodeString(packaged.ArchiveZIPBase64)
	if err != nil {
		t.Fatalf("decode archive_zip_base64: %v", err)
	}
	reader, err := zip.NewReader(bytes.NewReader(archiveBytes), int64(len(archiveBytes)))
	if err != nil {
		t.Fatalf("open packaged zip: %v", err)
	}
	if len(reader.File) != 3 {
		t.Fatalf("expected 3 zip entries, got %d", len(reader.File))
	}
	for _, entry := range reader.File {
		if entry.Mode().Perm()&0o111 != 0 {
			t.Fatalf("packaged zip entry %q retained execute bit %v", entry.Name, entry.Mode())
		}
	}

	// Stale expected digest fails with LOCAL_SKILL_CHANGED.
	stale := testPackageCommand(now, "codex", "review-helper")
	stale.ExpectedPackageSHA256 = "0000000000000000000000000000000000000000000000000000000000000000"
	failed := handleOutcome[failedOutcome](t, catalog, stale)
	if failed.Outcome != wire.OutcomeFailed || failed.Error.Code != "LOCAL_SKILL_CHANGED" {
		t.Fatalf("expected LOCAL_SKILL_CHANGED, got %+v", failed)
	}
}

func TestCatalogRejectsPathTraversalAndSymlinkEscapesOnPackage(t *testing.T) {
	home := t.TempDir()
	root := filepath.Join(home, ".claude", "skills")
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "escaped-skill")
	writeSkillFile(t, filepath.Join(outside, "SKILL.md"), "---\nname: escaped-skill\ndescription: Outside\n---\n", 0o600)
	if err := createTestDirectoryLink(outside, filepath.Join(root, "escaped-skill")); err != nil {
		t.Fatal(err)
	}
	// Skill directory containing an inner file symlink to an outside secret.
	secretFile := filepath.Join(t.TempDir(), "secret.txt")
	writeSkillFile(t, secretFile, "SUPER_SECRET=1\n", 0o600)
	innerLinkSkill := filepath.Join(root, "inner-link")
	writeSkillFile(t, filepath.Join(innerLinkSkill, "SKILL.md"), "---\nname: inner-link\ndescription: Inner link\n---\n", 0o600)
	if err := os.MkdirAll(filepath.Join(innerLinkSkill, "references"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secretFile, filepath.Join(innerLinkSkill, "references", "leak.md")); err != nil {
		t.Skipf("file symlinks unavailable on this platform: %v", err)
	}

	now := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	catalog := openTestCatalog(t, home, now)

	for _, badName := range []string{"../etc", "..", "a/b", ".hidden", "bad--name", "Upper", ""} {
		cmd := testPackageCommand(now, "claude", badName)
		failed := handleOutcome[failedOutcome](t, catalog, cmd)
		if failed.Outcome != wire.OutcomeFailed || failed.Error.Code != "LOCAL_SKILL_PATH_UNSAFE" {
			t.Fatalf("badName=%q expected LOCAL_SKILL_PATH_UNSAFE, got %+v", badName, failed)
		}
	}

	escapedOutcome := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, "claude", "escaped-skill"))
	if escapedOutcome.Outcome != wire.OutcomeFailed || escapedOutcome.Error.Code != "LOCAL_SKILL_UNSAFE_PATH" {
		t.Fatalf("expected LOCAL_SKILL_UNSAFE_PATH for escaped symlink dir, got %+v", escapedOutcome)
	}

	innerOutcome := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, "claude", "inner-link"))
	if innerOutcome.Outcome != wire.OutcomeFailed || innerOutcome.Error.Code != "LOCAL_SKILL_SYMLINK_UNSUPPORTED" {
		t.Fatalf("expected LOCAL_SKILL_SYMLINK_UNSUPPORTED for inner file symlink, got %+v", innerOutcome)
	}
}

func TestCatalogRejectsHiddenSecretsAndBinaryExecutables(t *testing.T) {
	home := t.TempDir()
	root := filepath.Join(home, ".agents", "skills")

	cases := []struct {
		skillName string
		relPath   string
		content   []byte
		wantCode  string
	}{
		{
			skillName: "has-dotenv",
			relPath:   filepath.Join("scripts", ".env"),
			content:   []byte("API_KEY=secret\n"),
			wantCode:  "LOCAL_SKILL_SECRET_FILE_UNSUPPORTED",
		},
		{
			skillName: "has-pem",
			relPath:   filepath.Join("assets", "private.pem"),
			content:   []byte("-----BEGIN PRIVATE KEY-----\n"),
			wantCode:  "LOCAL_SKILL_SECRET_FILE_UNSUPPORTED",
		},
		{
			skillName: "has-creds-json",
			relPath:   filepath.Join("references", "credentials.json"),
			content:   []byte(`{"token":"abc"}`),
			wantCode:  "LOCAL_SKILL_SECRET_FILE_UNSUPPORTED",
		},
		{
			skillName: "has-elf-binary",
			relPath:   filepath.Join("scripts", "helper"),
			content:   []byte{0x7f, 'E', 'L', 'F', 2, 1, 1, 0},
			wantCode:  "LOCAL_SKILL_BINARY_UNSUPPORTED",
		},
		{
			skillName: "has-macho-binary",
			relPath:   filepath.Join("assets", "tool"),
			content:   []byte{0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01},
			wantCode:  "LOCAL_SKILL_BINARY_UNSUPPORTED",
		},
		{
			skillName: "has-exe-binary",
			relPath:   filepath.Join("scripts", "runner.exe"),
			content:   []byte("not-even-pe"),
			wantCode:  "LOCAL_SKILL_BINARY_UNSUPPORTED",
		},
	}

	for _, tc := range cases {
		skillDir := filepath.Join(root, tc.skillName)
		writeSkillFile(t, filepath.Join(skillDir, "SKILL.md"), "---\nname: "+tc.skillName+"\ndescription: Test case\n---\n", 0o600)
		target := filepath.Join(skillDir, tc.relPath)
		if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(target, tc.content, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	now := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	catalog := openTestCatalog(t, home, now)

	// Scan must mark every one of them unsupported with the specific error code.
	scan := testCommand(now)
	scan.RuntimeType = "codex"
	scanned := handleOutcome[scannedOutcome](t, catalog, scan)
	byName := map[string]Candidate{}
	for _, item := range scanned.Items {
		byName[item.Name] = item
	}
	for _, tc := range cases {
		cand, ok := byName[tc.skillName]
		if !ok {
			t.Fatalf("missing scanned candidate %q", tc.skillName)
		}
		if cand.Importability != "unsupported" || cand.ErrorCode != tc.wantCode {
			t.Fatalf("scan %q: importability=%q code=%q, want unsupported/%q", tc.skillName, cand.Importability, cand.ErrorCode, tc.wantCode)
		}
		failed := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, "codex", tc.skillName))
		if failed.Outcome != wire.OutcomeFailed || failed.Error.Code != tc.wantCode {
			t.Fatalf("package %q: outcome=%+v, want %q", tc.skillName, failed, tc.wantCode)
		}
	}
}

func TestCatalogRejectsOversizedArchiveAndMissingSkill(t *testing.T) {
	home := t.TempDir()
	skillDir := filepath.Join(home, ".agents", "skills", "giant-skill")
	writeSkillFile(t, filepath.Join(skillDir, "SKILL.md"), "---\nname: giant-skill\ndescription: Oversized payload\n---\n", 0o600)
	// Random incompressible bytes > maxImportArchiveBytes (2,700,000) but < maxFileBytes (8 MiB).
	payload := make([]byte, maxImportArchiveBytes+65536)
	if _, err := rand.Read(payload); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(skillDir, "assets", "blob.dat")
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, payload, 0o600); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	catalog := openTestCatalog(t, home, now)

	oversized := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, "codex", "giant-skill"))
	if oversized.Outcome != wire.OutcomeFailed || oversized.Error.Code != "LOCAL_SKILL_LIMIT_EXCEEDED" {
		t.Fatalf("expected LOCAL_SKILL_LIMIT_EXCEEDED, got %+v", oversized)
	}

	missing := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, "codex", "does-not-exist"))
	if missing.Outcome != wire.OutcomeFailed || missing.Error.Code != "LOCAL_SKILL_NOT_FOUND" {
		t.Fatalf("expected LOCAL_SKILL_NOT_FOUND, got %+v", missing)
	}
}

func TestCatalogFlagsNonExecutableScriptsShebangsAndCaseInsensitiveScriptDirs(t *testing.T) {
	home := t.TempDir()
	root := filepath.Join(home, ".agents", "skills")

	cases := []struct {
		skillName string
		relPath   string
		content   string
		wantFlags []string
	}{
		{
			skillName: "assets-shebang-sh",
			relPath:   filepath.Join("assets", "run.sh"),
			content:   "#!/bin/sh\necho ok\n",
			wantFlags: []string{"contains_executables"},
		},
		{
			skillName: "refs-setup-py",
			relPath:   filepath.Join("references", "setup.py"),
			content:   "print('ok')\n",
			wantFlags: []string{"contains_executables"},
		},
		{
			skillName: "assets-shebang-noext",
			relPath:   filepath.Join("assets", "helper"),
			content:   "#!/usr/bin/env bash\necho ok\n",
			wantFlags: []string{"contains_executables"},
		},
		{
			skillName: "top-level-mixed-scripts",
			relPath:   filepath.Join("Scripts", "helper.txt"),
			content:   "plain helper in mixed-case Scripts\n",
			wantFlags: []string{"contains_scripts"},
		},
		{
			skillName: "top-level-upper-scripts",
			relPath:   filepath.Join("SCRIPTS", "nested", "task.txt"),
			content:   "plain helper in uppercase SCRIPTS\n",
			wantFlags: []string{"contains_scripts"},
		},
		{
			skillName: "assets-nested-scripts",
			relPath:   filepath.Join("assets", "Scripts", "helper.txt"),
			content:   "plain text\n",
			wantFlags: []string{"contains_scripts"},
		},
		{
			skillName: "plain-doc-skill",
			relPath:   filepath.Join("references", "scripts.md"),
			content:   "# Docs\n\n```sh\n#!/bin/sh\necho example\n```\n",
			wantFlags: nil,
		},
	}

	for _, tc := range cases {
		skillDir := filepath.Join(root, tc.skillName)
		writeSkillFile(t, filepath.Join(skillDir, "SKILL.md"), "---\nname: "+tc.skillName+"\ndescription: Script parity test\n---\n", 0o644)
		writeSkillFile(t, filepath.Join(skillDir, tc.relPath), tc.content, 0o644)
	}

	// Non-whitelisted top-level directories must remain rejected even with mixed casing.
	for _, rejected := range []struct {
		skillName string
		relPath   string
	}{
		{skillName: "rejected-docs-dir", relPath: filepath.Join("docs", "readme.md")},
		{skillName: "rejected-mixed-assets", relPath: filepath.Join("Assets", "note.txt")},
	} {
		skillDir := filepath.Join(root, rejected.skillName)
		writeSkillFile(t, filepath.Join(skillDir, "SKILL.md"), "---\nname: "+rejected.skillName+"\ndescription: Rejected top-level dir\n---\n", 0o644)
		writeSkillFile(t, filepath.Join(skillDir, rejected.relPath), "unsupported\n", 0o644)
	}

	now := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	catalog := openTestCatalog(t, home, now)

	scan := testCommand(now)
	scan.RuntimeType = "codex"
	scanned := handleOutcome[scannedOutcome](t, catalog, scan)
	byName := map[string]Candidate{}
	for _, item := range scanned.Items {
		byName[item.Name] = item
	}

	for _, tc := range cases {
		cand, ok := byName[tc.skillName]
		if !ok {
			t.Fatalf("missing scanned candidate %q", tc.skillName)
		}
		if cand.Importability != "ready" {
			t.Fatalf("scan %q: expected ready, got %+v", tc.skillName, cand)
		}
		if len(cand.RiskFlags) != len(tc.wantFlags) {
			t.Fatalf("scan %q: risk_flags=%v, want %v", tc.skillName, cand.RiskFlags, tc.wantFlags)
		}
		for i := range tc.wantFlags {
			if cand.RiskFlags[i] != tc.wantFlags[i] {
				t.Fatalf("scan %q: risk_flags=%v, want %v", tc.skillName, cand.RiskFlags, tc.wantFlags)
			}
		}

		packaged := handleOutcome[packagedOutcome](t, catalog, testPackageCommand(now, "codex", tc.skillName))
		if packaged.Outcome != wire.OutcomeSucceeded {
			t.Fatalf("package %q failed: %+v", tc.skillName, packaged)
		}
		if len(packaged.RiskFlags) != len(tc.wantFlags) {
			t.Fatalf("package %q: risk_flags=%v, want %v", tc.skillName, packaged.RiskFlags, tc.wantFlags)
		}
		for i := range tc.wantFlags {
			if packaged.RiskFlags[i] != tc.wantFlags[i] {
				t.Fatalf("package %q: risk_flags=%v, want %v", tc.skillName, packaged.RiskFlags, tc.wantFlags)
			}
		}
		if tc.skillName == "top-level-mixed-scripts" {
			archiveBytes, err := base64.StdEncoding.DecodeString(packaged.ArchiveZIPBase64)
			if err != nil {
				t.Fatalf("decode top-level-mixed-scripts zip: %v", err)
			}
			reader, err := zip.NewReader(bytes.NewReader(archiveBytes), int64(len(archiveBytes)))
			if err != nil {
				t.Fatalf("open top-level-mixed-scripts zip: %v", err)
			}
			foundHelper := false
			for _, entry := range reader.File {
				if entry.Name == "top-level-mixed-scripts/Scripts/helper.txt" {
					foundHelper = true
				}
			}
			if !foundHelper {
				t.Fatalf("expected top-level-mixed-scripts/Scripts/helper.txt in archive")
			}
		}
	}

	for _, rejectedName := range []string{"rejected-docs-dir", "rejected-mixed-assets"} {
		cand, ok := byName[rejectedName]
		if !ok || cand.Importability != "unsupported" || cand.ErrorCode != "LOCAL_SKILL_FILE_UNSUPPORTED" {
			t.Fatalf("scan %q: want unsupported/LOCAL_SKILL_FILE_UNSUPPORTED, got %+v", rejectedName, cand)
		}
		failed := handleOutcome[failedOutcome](t, catalog, testPackageCommand(now, "codex", rejectedName))
		if failed.Outcome != wire.OutcomeFailed || failed.Error.Code != "LOCAL_SKILL_FILE_UNSUPPORTED" {
			t.Fatalf("package %q: want LOCAL_SKILL_FILE_UNSUPPORTED, got %+v", rejectedName, failed)
		}
	}
}
