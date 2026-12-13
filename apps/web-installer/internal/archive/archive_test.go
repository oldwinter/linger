package archive

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/klauspost/compress/zstd"
)

type testEntry struct {
	name     string
	body     string
	mode     int64
	typeflag byte
	linkname string
}

func writeTarZst(t *testing.T, outPath string, entries []testEntry) {
	t.Helper()
	f, err := os.Create(outPath)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	enc, err := zstd.NewWriter(f)
	if err != nil {
		t.Fatal(err)
	}
	tw := tar.NewWriter(enc)
	writeTarEntries(t, tw, entries)
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := enc.Close(); err != nil {
		t.Fatal(err)
	}
}

func writeTarGz(t *testing.T, outPath string, entries []testEntry) {
	t.Helper()
	f, err := os.Create(outPath)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	gw := gzip.NewWriter(f)
	tw := tar.NewWriter(gw)
	writeTarEntries(t, tw, entries)
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gw.Close(); err != nil {
		t.Fatal(err)
	}
}

func writeTarEntries(t *testing.T, tw *tar.Writer, entries []testEntry) {
	t.Helper()
	for _, e := range entries {
		tf := e.typeflag
		if tf == 0 {
			tf = tar.TypeReg
		}
		mode := e.mode
		if mode == 0 {
			mode = 0o644
		}
		hdr := &tar.Header{
			Name:     e.name,
			Mode:     mode,
			Size:     int64(len(e.body)),
			Typeflag: tf,
			Linkname: e.linkname,
		}
		if tf == tar.TypeDir || tf == tar.TypeSymlink {
			hdr.Size = 0
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if tf == tar.TypeReg {
			if _, err := tw.Write([]byte(e.body)); err != nil {
				t.Fatal(err)
			}
		}
	}
}

func writeZip(t *testing.T, outPath string, entries []testEntry) {
	t.Helper()
	f, err := os.Create(outPath)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	zw := zip.NewWriter(f)
	for _, e := range entries {
		hdr := &zip.FileHeader{
			Name:   e.name,
			Method: zip.Deflate,
		}
		mode := os.FileMode(e.mode)
		if mode == 0 {
			mode = 0o644
		}
		hdr.SetMode(mode)
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(e.body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestExtractTarZstTarGzAndZip(t *testing.T) {
	tmp := t.TempDir()
	entries := []testEntry{
		{name: "LingerX-0.5.0-linux-x64/", typeflag: tar.TypeDir, mode: 0o755},
		{name: "LingerX-0.5.0-linux-x64/lingerx", body: "#!/bin/sh\necho ok\n", mode: 0o755},
		{name: "LingerX-0.5.0-linux-x64/resources/app.json", body: `{"name":"LingerX"}`, mode: 0o644},
		{name: "LingerX-0.5.0-linux-x64/current-bin", typeflag: tar.TypeSymlink, linkname: "lingerx"},
	}

	zstPath := filepath.Join(tmp, "app.tar.zst")
	writeTarZst(t, zstPath, entries)
	zstDest := filepath.Join(tmp, "out-zst")
	res, err := Extract(zstPath, zstDest, ExtractOptions{Format: "tar.zst", UnwrapSingleRoot: true})
	if err != nil {
		t.Fatalf("Extract tar.zst failed: %v", err)
	}
	if res.StripUsed != "LingerX-0.5.0-linux-x64" {
		t.Fatalf("expected single-root strip, got %q", res.StripUsed)
	}
	data, err := os.ReadFile(filepath.Join(zstDest, "resources", "app.json"))
	if err != nil || string(data) != `{"name":"LingerX"}` {
		t.Fatalf("unexpected extracted content: %q (err=%v)", string(data), err)
	}
	info, err := os.Stat(filepath.Join(zstDest, "lingerx"))
	if err != nil {
		t.Fatalf("expected lingerx to be extracted: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode()&0o100 == 0 {
		t.Fatalf("expected executable bit preserved on lingerx")
	}

	gzPath := filepath.Join(tmp, "app.tar.gz")
	writeTarGz(t, gzPath, []testEntry{
		{name: "LingerX.app/Contents/Info.plist", body: "<plist/>"},
		{name: "LingerX.app/Contents/MacOS/LingerX", body: "bin", mode: 0o755},
	})
	gzDest := filepath.Join(tmp, "LingerX.app")
	if _, err := Extract(gzPath, gzDest, ExtractOptions{Format: "tar.gz", StripPrefix: "LingerX.app"}); err != nil {
		t.Fatalf("Extract tar.gz failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(gzDest, "Contents", "Info.plist")); err != nil {
		t.Fatalf("expected LingerX.app/Contents/Info.plist: %v", err)
	}

	zipPath := filepath.Join(tmp, "app.zip")
	writeZip(t, zipPath, []testEntry{
		{name: "LingerX-0.5.0-win32-x64/LingerX.exe", body: "MZ-fake-exe", mode: 0o755},
	})
	zipDest := filepath.Join(tmp, "out-zip")
	if _, err := Extract(zipPath, zipDest, ExtractOptions{Format: "zip", UnwrapSingleRoot: true}); err != nil {
		t.Fatalf("Extract zip failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(zipDest, "LingerX.exe")); err != nil {
		t.Fatalf("expected LingerX.exe after zip unwrap: %v", err)
	}
}

func TestExtractRejectsTraversalSymlinkEscapeAndBombs(t *testing.T) {
	tmp := t.TempDir()

	// Traversal entry.
	travPath := filepath.Join(tmp, "traversal.tar.zst")
	writeTarZst(t, travPath, []testEntry{
		{name: "../evil.txt", body: "pwned"},
	})
	if _, err := Extract(travPath, filepath.Join(tmp, "d1"), ExtractOptions{Format: "tar.zst"}); err == nil {
		t.Error("expected path traversal archive to be rejected")
	}

	// Escaping symlink.
	symPath := filepath.Join(tmp, "sym-escape.tar.zst")
	writeTarZst(t, symPath, []testEntry{
		{name: "sub/link", typeflag: tar.TypeSymlink, linkname: "../../outside"},
	})
	if _, err := Extract(symPath, filepath.Join(tmp, "d2"), ExtractOptions{Format: "tar.zst"}); err == nil {
		t.Error("expected escaping symlink to be rejected")
	}

	// Windows reserved device name.
	winPath := filepath.Join(tmp, "win-reserved.tar.gz")
	writeTarGz(t, winPath, []testEntry{
		{name: "dir/CON.txt", body: "bad"},
	})
	if _, err := Extract(winPath, filepath.Join(tmp, "d3"), ExtractOptions{Format: "tar.gz"}); err == nil {
		t.Error("expected Windows reserved name to be rejected")
	}

	// Unpacked byte limit (zip bomb protection).
	bombPath := filepath.Join(tmp, "bomb.tar.zst")
	writeTarZst(t, bombPath, []testEntry{
		{name: "big.bin", body: strings.Repeat("A", 4096)},
	})
	if _, err := Extract(bombPath, filepath.Join(tmp, "d4"), ExtractOptions{Format: "tar.zst", MaxTotalBytes: 1024}); err == nil {
		t.Error("expected oversized archive extraction to fail MaxTotalBytes limit")
	}
}
