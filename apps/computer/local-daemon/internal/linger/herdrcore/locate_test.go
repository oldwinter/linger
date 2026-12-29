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
