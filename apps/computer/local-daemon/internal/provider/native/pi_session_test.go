package native

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestPiSessionCwdMatchesForOS(t *testing.T) {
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
