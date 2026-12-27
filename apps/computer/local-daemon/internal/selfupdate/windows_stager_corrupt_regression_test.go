package selfupdate

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

func TestWindowsStagerCorruptArchiveAndUnpinnedFallbackFailClosed(t *testing.T) {
	depsBytes := appArchive(t, archiveEntry{name: "runtime/bin/node.exe", typeflag: tar.TypeReg, content: "deps archive bytes"})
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

func TestWindowsManagerStagesEmbeddedTemplate(t *testing.T) {
	target, err := releaseTarget("windows", runtime.GOARCH)
	if err != nil {
		t.Skip(err)
	}
	const template = "$LingerRelease = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__LINGER_RELEASE_METADATA_BASE64__')) | ConvertFrom-Json\n"
	app := appArchive(t, archiveEntry{name: windowsInstallerEntry, typeflag: tar.TypeReg, content: template})
	deps := appArchive(t, archiveEntry{name: "runtime/bin/node.exe", typeflag: tar.TypeReg, content: "node"})
	gz, err := gzip.NewReader(bytes.NewReader(app))
	if err != nil {
		t.Fatal(err)
	}
	raw, err := io.ReadAll(gz)
	if err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	compress := func(data []byte) []byte {
		var out bytes.Buffer
		writer := gzip.NewWriter(&out)
		if _, err := writer.Write(data); err != nil {
			t.Fatal(err)
		}
		if err := writer.Close(); err != nil {
			t.Fatal(err)
		}
		return out.Bytes()
	}
	for _, tc := range []struct {
		name      string
		app, deps []byte
		valid     bool
	}{
		{"verified", app, deps, true},
		{"bad_deps", app, deps[:len(deps)-1], false},
		{"truncated_after_template", app[:len(app)-1], deps, false},
		{"trailing_bytes", append(bytes.Clone(app), 1), deps, false},
		{"extra_member", append(bytes.Clone(app), deps...), deps, false},
		{"missing_tar_end", compress(raw[:len(raw)-512]), deps, false},
		{"trailing_tar_bytes", compress(append(bytes.Clone(raw), 42)), deps, false},
		{"duplicate_template", compress(append(bytes.Clone(raw[:len(raw)-1024]), raw...)), deps, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root, _ := installRoot(t, "lib-old")
			writeFile(t, filepath.Join(root, windowsReleaseIDFile), windowsReleaseID(buildSHA("old"), buildSHA("olddeps"))+"\n", 0o600)
			opts := testOptions(filepath.Join(root, "lib-old", "daemon", daemonEntry+".exe"), &fakeAdmission{}, &fakeStager{}, func() {})
			opts.GOOS = "windows"
			req, reason := New(opts).targetFor(&protocol.TargetRelease{Targets: map[string]protocol.TargetReleaseFiles{
				target: {App: protocol.ReleaseFile{SHA256: buildSHAOf(tc.app), Size: int64(len(tc.app))}, Deps: protocol.ReleaseFile{SHA256: buildSHAOf(tc.deps), Size: int64(len(tc.deps))}},
			}})
			if reason != "" || req.InstallerSHA256 != "" {
				t.Fatalf("unexpected target selection %q", reason)
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/install/files/deps-" + target + "-" + req.Deps.SHA256 + ".tar.gz":
					_, _ = w.Write(tc.deps)
				case "/install/files/app-" + target + "-" + req.App.SHA256 + ".tar.gz":
					_, _ = w.Write(tc.app)
				default:
					t.Errorf("unexpected network request %q", r.URL.Path)
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()
			req.Root, req.WebOrigin = root, srv.URL
			stager := WindowsStager{HTTPClient: srv.Client(), Command: fakeInstaller("record")}
			prepared, err := stager.Prepare(context.Background(), req)
			if !tc.valid {
				expectStageError(t, err, "verify")
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			script := readFileString(t, filepath.Join(prepared.directory, windowsInstallerName))
			if _, err := windowsInstallerArchives(script, req); err != nil {
				t.Fatal(err)
			}
			if strings.Contains(script, "__LINGER_") {
				t.Fatal("unrendered template")
			}
			// The recording installer exits with a simulated rollback after reading both files.
			expectStageError(t, stager.Activate(context.Background(), prepared), "install")
			seen := readFileString(t, filepath.Join(root, "seen"))
			for _, value := range []string{req.WebOrigin, req.App.SHA256, req.Deps.SHA256} {
				if !strings.Contains(seen, value) {
					t.Fatalf("missing installer argument %q", value)
				}
			}
		})
	}
}
