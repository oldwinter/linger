package selfupdate

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

func TestWindowsStagerCorruptArchiveAndUnpinnedFallbackFailClosed(t *testing.T) {
	depsBytes := []byte("deps archive bytes")
	depsSHA := buildSHAOf(depsBytes)

	makeValidAppTarGz := func(t *testing.T) []byte {
		t.Helper()
		return appArchive(t,
			archiveEntry{name: "./daemon/linger-computer-daemon.exe", typeflag: tar.TypeReg, content: "daemon-bin"},
		)
	}

	makeCorruptTarInsideGzip := func(t *testing.T) []byte {
		t.Helper()
		var buf bytes.Buffer
		gz := gzip.NewWriter(&buf)
		_, _ = gz.Write(bytes.Repeat([]byte("X"), 1024))
		_ = gz.Close()
		return buf.Bytes()
	}

	makeCorruptGzipTrailer := func(t *testing.T) []byte {
		t.Helper()
		valid := makeValidAppTarGz(t)
		corrupt := append([]byte(nil), valid...)
		// Flip bits in the trailing gzip CRC32/ISIZE footer (last 8 bytes).
		corrupt[len(corrupt)-1] ^= 0xff
		corrupt[len(corrupt)-5] ^= 0xff
		return corrupt
	}

	cases := []struct {
		name      string
		appBytes  func(t *testing.T) []byte
		pinDigest bool
	}{
		{
			name:      "non_gzip_corrupt_bytes_fail_closed",
			appBytes:  func(*testing.T) []byte { return []byte("NOT-A-GZIP-ARCHIVE-CORRUPT-BYTES") },
			pinDigest: true,
		},
		{
			name: "truncated_gzip_archive_fails_closed",
			appBytes: func(t *testing.T) []byte {
				valid := makeValidAppTarGz(t)
				return valid[:len(valid)/2]
			},
			pinDigest: true,
		},
		{
			name:      "corrupt_tar_header_inside_gzip_fails_closed",
			appBytes:  makeCorruptTarInsideGzip,
			pinDigest: true,
		},
		{
			name:      "corrupt_gzip_trailer_checksum_fails_closed",
			appBytes:  makeCorruptGzipTrailer,
			pinDigest: true,
		},
		{
			name:      "valid_archive_without_embedded_installer_and_unpinned_sha256_fails_closed",
			appBytes:  makeValidAppTarGz,
			pinDigest: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			appBytes := tc.appBytes(t)
			appSHA := buildSHAOf(appBytes)
			target := "win32-" + runtime.GOARCH
			if target != "win32-x64" && target != "win32-arm64" {
				target = "win32-x64"
			}
			appFile := protocol.ReleaseFile{SHA256: appSHA, Size: int64(len(appBytes))}
			depsFile := protocol.ReleaseFile{SHA256: depsSHA, Size: int64(len(depsBytes))}
			scriptBytes := propRenderWindowsInstaller(target, appFile, depsFile, "", "")

			var ps1Hits atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/install/files/deps-" + target + "-" + depsSHA + ".tar.gz":
					_, _ = w.Write(depsBytes)
				case "/install/files/app-" + target + "-" + appSHA + ".tar.gz":
					_, _ = w.Write(appBytes)
				case "/install/" + windowsInstallerName:
					ps1Hits.Add(1)
					_, _ = w.Write(scriptBytes)
				default:
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()

			req := StageRequest{
				ID:        windowsReleaseID(appSHA, depsSHA),
				Root:      t.TempDir(),
				WebOrigin: srv.URL,
				Target:    target,
				App:       appFile,
				Deps:      depsFile,
			}
			if tc.pinDigest {
				req.InstallerSHA256 = buildSHAOf(scriptBytes)
			}

			prepared, err := (WindowsStager{HTTPClient: srv.Client()}).Prepare(context.Background(), req)
			if err == nil || prepared != nil {
				t.Fatalf("Prepare unexpectedly succeeded (prepared=%v, ps1Hits=%d)", prepared != nil, ps1Hits.Load())
			}
			expectStageError(t, err, "verify")
			if hits := ps1Hits.Load(); hits != 0 {
				t.Fatalf("Prepare fell back to network /install/%s (%d hits), want 0", windowsInstallerName, hits)
			}
		})
	}

	t.Run("manager_targetFor_corrupt_archive_never_falls_back_to_unpinned_script", func(t *testing.T) {
		target, err := releaseTarget("windows", runtime.GOARCH)
		if err != nil {
			t.Skipf("unsupported host arch %s for windows target: %v", runtime.GOARCH, err)
		}
		corruptApp := []byte("NOT-A-GZIP-ARCHIVE-CORRUPT-BYTES")
		appSHA := buildSHAOf(corruptApp)
		appFile := protocol.ReleaseFile{SHA256: appSHA, Size: int64(len(corruptApp))}
		depsFile := protocol.ReleaseFile{SHA256: depsSHA, Size: int64(len(depsBytes))}
		scriptBytes := propRenderWindowsInstaller(target, appFile, depsFile, "", "")

		var ps1Hits atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/install/files/deps-" + target + "-" + depsSHA + ".tar.gz":
				_, _ = w.Write(depsBytes)
			case "/install/files/app-" + target + "-" + appSHA + ".tar.gz":
				_, _ = w.Write(corruptApp)
			case "/install/" + windowsInstallerName:
				ps1Hits.Add(1)
				_, _ = w.Write(scriptBytes)
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		root, _ := installRoot(t, "lib-old")
		executable := filepath.Join(root, "lib-old", "daemon", daemonEntry+".exe")
		writeFile(t, filepath.Join(root, windowsReleaseIDFile), windowsReleaseID(buildSHA("old"), buildSHA("olddeps"))+"\n", 0o600)
		opts := testOptions(executable, &fakeAdmission{}, &fakeStager{}, func() {})
		opts.GOOS = "windows"
		mgr := New(opts)

		req, reason := mgr.targetFor(&protocol.TargetRelease{
			Targets: map[string]protocol.TargetReleaseFiles{
				target: {App: appFile, Deps: depsFile},
			},
		})
		if reason != "" {
			t.Fatalf("targetFor returned unexpected skip reason: %s", reason)
		}
		req.Root = t.TempDir()
		req.WebOrigin = srv.URL

		prepared, prepErr := (WindowsStager{HTTPClient: srv.Client()}).Prepare(context.Background(), req)
		if prepErr == nil || prepared != nil {
			t.Fatalf("Prepare succeeded for corrupt archive via targetFor (ps1Hits=%d)", ps1Hits.Load())
		}
		expectStageError(t, prepErr, "verify")
		if hits := ps1Hits.Load(); hits != 0 {
			t.Fatalf("Prepare hit /install/%s %d times, want 0", windowsInstallerName, hits)
		}
	})
}
