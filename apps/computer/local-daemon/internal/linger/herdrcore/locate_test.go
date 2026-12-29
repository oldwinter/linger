package herdrcore

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

type stubFileInfo struct {
	name string
	mode os.FileMode
}

func (s stubFileInfo) Name() string       { return s.name }
func (s stubFileInfo) Size() int64        { return 16 }
func (s stubFileInfo) Mode() os.FileMode  { return s.mode }
func (s stubFileInfo) ModTime() time.Time { return time.Time{} }
func (s stubFileInfo) IsDir() bool        { return s.mode.IsDir() }
func (s stubFileInfo) Sys() any           { return nil }

func fakePOSIXExecutableStat(files map[string]os.FileMode) func(string) (os.FileInfo, error) {
	return func(candidate string) (os.FileInfo, error) {
		mode, ok := files[candidate]
		if !ok {
			return nil, os.ErrNotExist
		}
		return stubFileInfo{name: candidate, mode: mode}, nil
	}
}

func prepareUnixLocateFixture(t *testing.T, home string) (unixBin, unixHome, hcPath string, statFn func(string) (os.FileInfo, error)) {
	t.Helper()
	if runtime.GOOS == "windows" {
		unixBin, unixHome = "/mock/bin", "/mock/home"
		hcPath = unixBin + "/hc"
		return unixBin, unixHome, hcPath, fakePOSIXExecutableStat(map[string]os.FileMode{hcPath: 0o755})
	}
	unixBin, unixHome = t.TempDir(), home
	hcPath = filepath.Join(unixBin, "hc")
	if err := os.WriteFile(hcPath, []byte("#!/bin/sh\necho hc 0.1.21\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return unixBin, unixHome, hcPath, os.Stat
}

func TestFindExecutableWithWindowsPathEdgeCases(t *testing.T) {
	var seen []string
	recordingStat := func(files map[string]os.FileMode) func(string) (os.FileInfo, error) {
		seen = nil
		return func(candidate string) (os.FileInfo, error) {
			seen = append(seen, candidate)
			mode, ok := files[candidate]
			if !ok {
				return nil, os.ErrNotExist
			}
			return stubFileInfo{name: candidate, mode: mode}, nil
		}
	}

	// Separator-only, empty, and incomplete UNC entries must never collapse to bare relative "hc.exe".
	for _, badPath := range []string{"", ";", `\`, "/", "//", "///", `\\`, `\\\`, `\\server`, `\\server\`, "//server", "//server/", `\;/;//;///;\\;\\server;//server;relative\bin`} {
		got := findExecutableWith("windows", badPath, recordingStat(map[string]os.FileMode{"hc.exe": 0o644}))
		if got != "" {
			t.Fatalf("findExecutableWith(windows, %q) = %q, want empty", badPath, got)
		}
		if len(seen) != 0 {
			t.Fatalf("findExecutableWith(windows, %q) probed invalid candidates %v", badPath, seen)
		}
	}

	// Drive roots (C:\ and C:/) and backslash/forward-slash UNC shares resolve to absolute candidates.
	for _, tc := range []struct {
		name    string
		pathEnv string
		want    string
	}{
		{name: "drive-backslash-root", pathEnv: `C:\`, want: `C:\hc.exe`},
		{name: "drive-slash-root", pathEnv: `C:/`, want: `C:\hc.exe`},
		{name: "bad-entries-before-drive-root", pathEnv: `\;/;//;///;\\;;C:/`, want: `C:\hc.exe`},
		{name: "unc-backslash-share-bin", pathEnv: `\\server\share\bin`, want: `\\server\share\bin\hc.exe`},
		{name: "unc-slash-share-bin", pathEnv: "//server/share/bin", want: `\\server\share\bin\hc.exe`},
		{name: "unc-slash-share-root", pathEnv: "//server/share", want: `\\server\share\hc.exe`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := findExecutableWith("windows", tc.pathEnv, recordingStat(map[string]os.FileMode{tc.want: 0o644}))
			if got != tc.want {
				t.Fatalf("findExecutableWith(windows, %q) = %q, want %q (probed=%v)", tc.pathEnv, got, tc.want, seen)
			}
			if len(seen) != 1 || seen[0] != tc.want {
				t.Fatalf("findExecutableWith(windows, %q) probed %v, want [%q]", tc.pathEnv, seen, tc.want)
			}
		})
	}

	// joinStatePathForOS never strips separator-only prefixes to relative filenames,
	// normalizes forward-slash UNC roots, and preserves single-slash POSIX host fixtures.
	for _, tc := range []struct {
		parts []string
		want  string
	}{
		{parts: []string{`\`, "hc.exe"}, want: `\hc.exe`},
		{parts: []string{`\\`, "hc.exe"}, want: `\\hc.exe`},
		{parts: []string{"/", "hc.exe"}, want: "/hc.exe"},
		{parts: []string{"//", "hc.exe"}, want: `\\hc.exe`},
		{parts: []string{"///", "hc.exe"}, want: `\\hc.exe`},
		{parts: []string{"//server/share/bin", "hc.exe"}, want: `\\server\share\bin\hc.exe`},
		{parts: []string{"//server/share", "hc.exe"}, want: `\\server\share\hc.exe`},
		{parts: []string{"/tmp/winbin", "hc.exe"}, want: "/tmp/winbin/hc.exe"},
		{parts: []string{`C:\`, "hc.exe"}, want: `C:\hc.exe`},
		{parts: []string{`C:/`, "hc.exe"}, want: `C:\hc.exe`},
		{parts: []string{`C:\home`, "custom/my.sock"}, want: `C:\home\custom\my.sock`},
	} {
		if got := joinStatePathForOS("windows", tc.parts...); got != tc.want {
			t.Fatalf("joinStatePathForOS(windows, %v) = %q, want %q", tc.parts, got, tc.want)
		}
	}
}
