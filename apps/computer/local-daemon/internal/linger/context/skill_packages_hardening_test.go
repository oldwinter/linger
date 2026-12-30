package lingercontext

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestSafeSkillPathAndExtractRejectUnifiedDOSLeadingSpaceControlBeforeDiskWrite(t *testing.T) {
	t.Parallel()

	unsafeEntries := []string{
		"COM0",
		"LPT0",
		"CONIN",
		"CONOUT",
		"com0",
		"lpt0",
		"conin",
		"conout",
		" CON",
		" NUL",
		" COM1",
		"COM0.txt",
		"CONIN.md",
		"conout .txt",
		"lpt0.",
		"CONIN$",
		"CONOUT$",
		"COM\u00b9",
		"LPT\u00b3",
		"SKILL.md:hidden",
		"NUL",
		"notes.txt ",
		"notes.txt.",
		"sub./nested.txt",
		"references/bad\x01file",
		"references/bad\x07file",
		"references/bad\tfile",
		"references/bad\rfile",
		"references/bad\nfile",
		"references/bad\x1ffile",
		"references/bad\x7ffile",
		"references/bad\u0085file",
	}

	for _, entry := range unsafeEntries {
		if safeSkillPath(entry) {
			t.Errorf("safeSkillPath(%q) = true, want false", entry)
		}

		// Verify extractSkillPackage fails BEFORE writing any file or directory.
		target := filepath.Join(t.TempDir(), "files")
		archive := skillArchive(t, []zipEntry{
			{name: "SKILL.md", body: "---\nname: probe\n---\n"},
			{name: entry, body: "payload\n"},
		})
		if _, err := extractSkillPackage(archive, target); err == nil {
			t.Errorf("extractSkillPackage unexpectedly accepted entry %q", entry)
		}
		if _, statErr := os.Stat(target); !os.IsNotExist(statErr) {
			t.Errorf("extractSkillPackage wrote to %q before rejecting %q (statErr=%v)", target, entry, statErr)
		}
	}
}

func TestEnsureRejectsUnsafeSkillArchiveWithoutCachingEntries(t *testing.T) {
	t.Parallel()

	unsafeEntries := []string{
		"COM0",
		"LPT0",
		"CONIN",
		"CONOUT",
		" CON",
		" NUL",
		" COM1",
		"SKILL.md:hidden",
		"NUL",
		"notes.txt ",
		"notes.txt.",
		"sub./nested.txt",
		"references/bad\x01file",
		"references/bad\x7ffile",
	}

	for _, entry := range unsafeEntries {
		content := newTestContent(t)
		store := openTestStore(t)
		manifestBody := "---\nname: probe\n---\n"
		payloadBody := "payload\n"
		archive := skillArchive(t, []zipEntry{
			{name: "SKILL.md", body: manifestBody},
			{name: entry, body: payloadBody},
		})
		manifestSum := sha256.Sum256([]byte(manifestBody))
		payloadSum := sha256.Sum256([]byte(payloadBody))
		realDigest := skillPackageDigest([]skillPackageFile{
			{Path: "SKILL.md", SizeBytes: int64(len(manifestBody)), SHA256: hex.EncodeToString(manifestSum[:])},
			{Path: entry, SizeBytes: int64(len(payloadBody)), SHA256: hex.EncodeToString(payloadSum[:])},
		})
		var calls atomic.Int32
		source := ContentSource{
			ContentURL:        content.url(),
			FetchSkillPackage: skillFetcher(archive, &calls),
		}
		skills := []Skill{{PackageName: "probe-skill", ManifestID: "manifest_demo", PackageSHA256: realDigest}}
		digest := content.publish(t, "context-unsafe", "runtime-1", nil, nil, skills)
		if _, err := store.Ensure(t.Context(), testRequest("context-unsafe", digest), source); err == nil {
			t.Errorf("ViewStore.Ensure unexpectedly accepted archive with unsafe entry %q", entry)
		}
		cacheDir := filepath.Join(store.root, ".skill-packages")
		entries, readErr := os.ReadDir(cacheDir)
		if readErr != nil && !os.IsNotExist(readErr) {
			t.Fatalf("ReadDir(.skill-packages) err: %v", readErr)
		}
		if len(entries) != 0 {
			t.Errorf("ViewStore.Ensure poisoned .skill-packages cache for entry %q: entries=%d", entry, len(entries))
		}
	}
}

func TestFetchManifestAndEnsureRejectReservedSkillPackageNameBeforeFetchOrCache(t *testing.T) {
	t.Parallel()

	rejectedNames := []string{
		"con",
		"nul",
		"prn",
		"aux",
		"com0",
		"com1",
		"com9",
		"lpt0",
		"lpt1",
		"lpt9",
		"conin",
		"conout",
		"conin$",
		"conout$",
		"con:ads",
		"nul ",
		" con",
		"con.",
		"bad\x01name",
	}

	for _, pkgName := range rejectedNames {
		content := newTestContent(t)
		store := openTestStore(t)
		var fetchCalls atomic.Int32
		source := ContentSource{
			ContentURL: content.url(),
			FetchSkillPackage: func(_ context.Context, _ string) (io.ReadCloser, error) {
				fetchCalls.Add(1)
				return io.NopCloser(bytes.NewReader(demoSkill(t, ""))), nil
			},
		}
		skills := []Skill{{PackageName: pkgName, ManifestID: "manifest_demo", PackageSHA256: demoSkillDigest}}
		digest := content.publish(t, "context-pkg", "runtime-1", nil, nil, skills)

		if _, err := store.Ensure(t.Context(), testRequest("context-pkg", digest), source); err == nil {
			t.Errorf("ViewStore.Ensure unexpectedly accepted reserved/invalid PackageName %q", pkgName)
		}
		if fetchCalls.Load() != 0 {
			t.Errorf("FetchSkillPackage called %d times for rejected PackageName %q, want 0", fetchCalls.Load(), pkgName)
		}
		cacheDir := filepath.Join(store.root, ".skill-packages")
		entries, readErr := os.ReadDir(cacheDir)
		if readErr != nil && !os.IsNotExist(readErr) {
			t.Fatalf("ReadDir(.skill-packages) err: %v", readErr)
		}
		if len(entries) != 0 {
			t.Errorf("PackageName %q created %d .skill-packages entries, want 0", pkgName, len(entries))
		}
	}

	t.Run("benign_package_name_succeeds", func(t *testing.T) {
		t.Parallel()
		content := newTestContent(t)
		store := openTestStore(t)
		var calls atomic.Int32
		source := ContentSource{ContentURL: content.url(), FetchSkillPackage: skillFetcher(demoSkill(t, ""), &calls)}
		skills := []Skill{{PackageName: "my-skill-v1", ManifestID: "manifest_demo", PackageSHA256: demoSkillDigest}}
		digest := content.publish(t, "context-benign", "runtime-1", nil, nil, skills)
		record, err := store.Ensure(t.Context(), testRequest("context-benign", digest), source)
		if err != nil {
			t.Fatalf("ViewStore.Ensure(my-skill-v1) failed: %v", err)
		}
		skillFile := filepath.Join(record.WorkspacePath, ".agents", "skills", "my-skill-v1", "SKILL.md")
		if got, err := os.ReadFile(skillFile); err != nil || !strings.Contains(string(got), "Demo skill") {
			t.Fatalf("benign skill projection failed: got=%q err=%v", got, err)
		}
	})
}
