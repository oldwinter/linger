package native

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestPiSessionCwdMatchesForOS(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name        string
		goos        string
		cwd         string
		resolvedDir string
		want        bool
	}{
		{
			name:        "windows ignores drive letter and path casing",
			goos:        "windows",
			cwd:         `c:\Users\Alice\Work\Context-1`,
			resolvedDir: `C:\users\alice\work\context-1`,
			want:        true,
		},
		{
			name:        "windows rejects different directories",
			goos:        "windows",
			cwd:         `C:\Users\Alice\Work\Context-1`,
			resolvedDir: `C:\Users\Alice\Work\Context-2`,
			want:        false,
		},
		{
			name:        "linux compares case-sensitively",
			goos:        "linux",
			cwd:         "/srv/linger/Context-1",
			resolvedDir: "/srv/linger/context-1",
			want:        false,
		},
		{
			name:        "darwin matches identical normalized paths",
			goos:        "darwin",
			cwd:         "/Users/alice/work/context-1/",
			resolvedDir: "/Users/alice/work/context-1",
			want:        true,
		},
		{
			name:        "empty paths never match",
			goos:        "windows",
			cwd:         "",
			resolvedDir: "",
			want:        false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := piSessionCwdMatchesForOS(tc.goos, tc.cwd, tc.resolvedDir); got != tc.want {
				t.Fatalf("piSessionCwdMatchesForOS(%q, %q, %q) = %v, want %v", tc.goos, tc.cwd, tc.resolvedDir, got, tc.want)
			}
		})
	}
}

func TestPiSessionHeaderMatchesValidatesHeaderAndResolvedCwd(t *testing.T) {
	t.Parallel()
	contextDir := t.TempDir()
	otherDir := t.TempDir()
	resolvedContext, err := filepath.EvalSymlinks(contextDir)
	if err != nil {
		t.Fatal(err)
	}
	sessionDir := t.TempDir()

	writeHeader := func(name, id, cwd string) string {
		t.Helper()
		payload, marshalErr := json.Marshal(map[string]string{
			"type": "session",
			"id":   id,
			"cwd":  cwd,
		})
		if marshalErr != nil {
			t.Fatal(marshalErr)
		}
		filePath := filepath.Join(sessionDir, name)
		if writeErr := os.WriteFile(filePath, append(payload, '\n'), 0o600); writeErr != nil {
			t.Fatal(writeErr)
		}
		return filePath
	}

	matching := writeHeader("2026-12-14_sess-1.jsonl", "sess-1", contextDir)
	mismatchedDir := writeHeader("2026-12-14_sess-2.jsonl", "sess-1", otherDir)
	mismatchedID := writeHeader("2026-12-14_sess-3.jsonl", "other-id", contextDir)

	if !piSessionHeaderMatches(matching, "sess-1", resolvedContext) {
		t.Fatalf("expected matching session header to validate")
	}
	if piSessionHeaderMatches(mismatchedDir, "sess-1", resolvedContext) {
		t.Fatalf("expected mismatched cwd to fail validation")
	}
	if piSessionHeaderMatches(mismatchedID, "sess-1", resolvedContext) {
		t.Fatalf("expected mismatched id to fail validation")
	}
}

func TestPiSessionCwdMatchesWithStatVerifiesWindowsCaseSensitiveVolumes(t *testing.T) {
	t.Parallel()
	dirA := t.TempDir()
	dirB := t.TempDir()
	infoA, err := os.Stat(dirA)
	if err != nil {
		t.Fatal(err)
	}
	infoB, err := os.Stat(dirB)
	if err != nil {
		t.Fatal(err)
	}

	left := `c:\Users\Alice\Work\Context-1`
	right := `C:\users\alice\work\context-1`

	t.Run("windows case-only difference passes when os.SameFile confirms same directory", func(t *testing.T) {
		stat := func(string) (os.FileInfo, error) { return infoA, nil }
		if !piSessionCwdMatchesWithStat("windows", left, right, stat, os.SameFile, false) {
			t.Fatal("expected SameFile=true to match")
		}
	})

	t.Run("windows case-only difference fails when os.SameFile reports distinct directories", func(t *testing.T) {
		stat := func(path string) (os.FileInfo, error) {
			if path == left {
				return infoA, nil
			}
			return infoB, nil
		}
		if piSessionCwdMatchesWithStat("windows", left, right, stat, os.SameFile, false) {
			t.Fatal("expected SameFile=false on case-sensitive NTFS directory to fail")
		}
		if piSessionCwdMatchesWithStat("windows", left, right, stat, os.SameFile, true) {
			t.Fatal("expected SameFile=false to fail even when unstated fallback is enabled")
		}
	})

	t.Run("windows case-only difference fails when only one side exists on disk", func(t *testing.T) {
		stat := func(path string) (os.FileInfo, error) {
			if path == left {
				return infoA, nil
			}
			return nil, os.ErrNotExist
		}
		if piSessionCwdMatchesWithStat("windows", left, right, stat, os.SameFile, true) {
			t.Fatal("expected one-sided existence to fail")
		}
	})

	t.Run("windows case-only difference respects unstated fallback policy when neither side exists", func(t *testing.T) {
		stat := func(string) (os.FileInfo, error) { return nil, os.ErrNotExist }
		if piSessionCwdMatchesWithStat("windows", left, right, stat, os.SameFile, false) {
			t.Fatal("live validation (allowUnstatedFallback=false) must fail closed when neither path can be stat'd")
		}
		if !piSessionCwdMatchesWithStat("windows", left, right, stat, os.SameFile, true) {
			t.Fatal("pure-path fallback (allowUnstatedFallback=true) should accept case-only match when neither path exists")
		}
	})
}
