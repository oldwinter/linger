package selfupdate

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"pgregory.net/rapid"
)

type propRoundTripFunc func(*http.Request) (*http.Response, error)

func (f propRoundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func propResponse(status int, body []byte) *http.Response {
	return &http.Response{
		StatusCode: status,
		Header:     make(http.Header),
		Body:       io.NopCloser(bytes.NewReader(body)),
	}
}

func propGenHexDigest(t *rapid.T, label string) string {
	return rapid.StringMatching(`^[0-9a-f]{64}$`).Draw(t, label)
}

func propGenInvalidDigest(t *rapid.T, label string) string {
	kind := rapid.IntRange(0, 4).Draw(t, label+"_kind")
	switch kind {
	case 0:
		return ""
	case 1:
		// Wrong length (too short or too long).
		n := rapid.SampledFrom([]int{1, 16, 63, 65, 128}).Draw(t, label+"_len")
		return strings.Repeat("a", n)
	case 2:
		// Contains uppercase hex characters.
		base := propGenHexDigest(t, label+"_base")
		pos := rapid.IntRange(0, 63).Draw(t, label+"_pos")
		return base[:pos] + "A" + base[pos+1:]
	case 3:
		// Contains non-hex ASCII character.
		base := propGenHexDigest(t, label+"_base")
		pos := rapid.IntRange(0, 63).Draw(t, label+"_pos")
		ch := rapid.SampledFrom([]string{"g", "z", "-", "_", " ", "/"}).Draw(t, label+"_ch")
		return base[:pos] + ch + base[pos+1:]
	default:
		// Leading or trailing whitespace.
		return " " + propGenHexDigest(t, label+"_ws") + "\n"
	}
}

func propGenInvalidTarget(t *rapid.T, label string) string {
	return rapid.SampledFrom([]string{
		"",
		"win32",
		"WIN32-x64",
		"win32-X64",
		"win32_x64",
		"win32-x64-extra",
		"../win32-x64",
		"win32-x64/",
		"-x64",
		"win32-",
		"win32-x64 ",
	}).Draw(t, label)
}

func propGenInvalidWebOrigin(t *rapid.T, label string) string {
	kind := rapid.IntRange(0, 6).Draw(t, label+"_kind")
	switch kind {
	case 0:
		host := rapid.SampledFrom([]string{
			"updates.example.test",
			"10.0.0.5",
			"192.168.1.10",
			"127.0.0.2",
			"0.0.0.0",
			"localhost.evil.test",
			"[::2]",
		}).Draw(t, label+"_remote_host")
		port := rapid.SampledFrom([]string{"", ":80", ":31037"}).Draw(t, label+"_port")
		return "http://" + host + port
	case 1:
		scheme := rapid.SampledFrom([]string{"ftp", "file", "ws", "wss", "javascript", "data"}).Draw(t, label+"_scheme")
		return scheme + "://localhost:8080"
	case 2:
		path := rapid.SampledFrom([]string{"/", "/install", "/a/b"}).Draw(t, label+"_path")
		return "https://updates.example.test" + path
	case 3:
		return "https://updates.example.test?foo=bar"
	case 4:
		return "https://updates.example.test#frag"
	case 5:
		return "https://user:pass@updates.example.test"
	default:
		return rapid.SampledFrom([]string{"", "not-a-url", "://missing", "https://", "http://"}).Draw(t, label+"_malformed")
	}
}

func propBuildTarGz(entries []archiveEntry) ([]byte, error) {
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, entry := range entries {
		hdr := &tar.Header{
			Name:     entry.name,
			Typeflag: entry.typeflag,
			Mode:     0o644,
			Size:     int64(len(entry.content)),
			Linkname: entry.linkname,
		}
		if entry.typeflag != tar.TypeReg {
			hdr.Size = 0
		}
		if err := tw.WriteHeader(hdr); err != nil {
			return nil, err
		}
		if entry.typeflag == tar.TypeReg {
			if _, err := tw.Write([]byte(entry.content)); err != nil {
				return nil, err
			}
		}
	}
	if err := tw.Close(); err != nil {
		return nil, err
	}
	if err := gz.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func propRenderWindowsInstaller(target string, app, deps protocol.ReleaseFile, prefix, suffix string) []byte {
	appName := "app-" + target + "-" + app.SHA256 + ".tar.gz"
	depsName := "deps-" + target + "-" + deps.SHA256 + ".tar.gz"
	meta := map[string]any{
		"targets": map[string]any{
			target: map[string]any{
				"app":  map[string]any{"file": appName, "sha256": app.SHA256, "size": app.Size},
				"deps": map[string]any{"file": depsName, "sha256": deps.SHA256, "size": deps.Size},
			},
		},
	}
	raw, err := json.Marshal(meta)
	if err != nil {
		panic(err)
	}
	return []byte(prefix + "$LingerRelease = [Convert]::FromBase64String('" +
		base64.StdEncoding.EncodeToString(raw) + "')\n" + suffix)
}

// Covers commit 4afb16f4a (windows-stager-digest-utf8-and-tamper-verification).
func TestPropertyWindowsStagerDigestUTF8AndTamperVerification_4afb16f4a(t *testing.T) {
	t.Parallel()
	t.Run("writeExclusivePrivateFile_creates_0600_and_never_overwrites", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			dir := t.TempDir()
			dest := filepath.Join(dir, "script.ps1")
			first := rapid.SliceOfN(rapid.Byte(), 0, 512).Draw(rt, "first")
			second := rapid.SliceOfN(rapid.Byte(), 0, 512).Draw(rt, "second")

			if err := writeExclusivePrivateFile(dest, first); err != nil {
				rt.Fatalf("first writeExclusivePrivateFile failed: %v", err)
			}
			got, err := os.ReadFile(dest)
			if err != nil {
				rt.Fatalf("read back failed: %v", err)
			}
			if !bytes.Equal(got, first) {
				rt.Fatalf("content mismatch: got %d bytes, want %d", len(got), len(first))
			}
			if runtime.GOOS != "windows" {
				info, err := os.Lstat(dest)
				if err != nil {
					rt.Fatalf("lstat failed: %v", err)
				}
				if info.Mode().Perm() != 0o600 {
					rt.Fatalf("file mode = %o, want 0600", info.Mode().Perm())
				}
			}
			if err := writeExclusivePrivateFile(dest, second); err == nil {
				rt.Fatalf("second writeExclusivePrivateFile unexpectedly overwrote existing file")
			}
			after, err := os.ReadFile(dest)
			if err != nil || !bytes.Equal(after, first) {
				rt.Fatalf("existing file mutated after exclusive collision: err=%v", err)
			}
		})
	})

	t.Run("prepare_rejects_invalid_request_parameters_before_network", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			var hits atomic.Int32
			client := &http.Client{
				Transport: propRoundTripFunc(func(*http.Request) (*http.Response, error) {
					hits.Add(1)
					return nil, errors.New("unexpected network call")
				}),
			}
			req := StageRequest{
				Root:      t.TempDir(),
				WebOrigin: "https://updates.example.test",
				Target:    rapid.StringMatching(`^[a-z0-9]{2,8}-[a-z0-9]{2,6}$`).Draw(rt, "target"),
				App: protocol.ReleaseFile{
					SHA256: propGenHexDigest(rt, "app_sha"),
					Size:   rapid.Int64Range(1, 1024*1024).Draw(rt, "app_size"),
				},
				Deps: protocol.ReleaseFile{
					SHA256: propGenHexDigest(rt, "deps_sha"),
					Size:   rapid.Int64Range(1, 1024*1024).Draw(rt, "deps_size"),
				},
			}

			mutation := rapid.IntRange(0, 6).Draw(rt, "mutation")
			switch mutation {
			case 0:
				req.WebOrigin = propGenInvalidWebOrigin(rt, "bad_origin")
			case 1:
				req.Target = propGenInvalidTarget(rt, "bad_target")
			case 2:
				req.App.SHA256 = propGenInvalidDigest(rt, "bad_app_sha")
			case 3:
				req.App.Size = rapid.Int64Range(-1000, 0).Draw(rt, "bad_app_size")
			case 4:
				req.Deps.SHA256 = propGenInvalidDigest(rt, "bad_deps_sha")
			case 5:
				req.Deps.Size = rapid.Int64Range(-1000, 0).Draw(rt, "bad_deps_size")
			case 6:
				bad := propGenInvalidDigest(rt, "bad_installer_sha")
				if bad == "" {
					bad = "not-a-digest"
				}
				req.InstallerSHA256 = bad
			}

			stager := WindowsStager{HTTPClient: client}
			_, err := stager.prepare(context.Background(), req, t.TempDir())
			var stageErr *StageError
			if !errors.As(err, &stageErr) || stageErr.Stage != "verify" {
				rt.Fatalf("mutation %d: err = %#v, want StageError(verify)", mutation, err)
			}
			if hits.Load() != 0 {
				rt.Fatalf("mutation %d: expected 0 HTTP calls, got %d", mutation, hits.Load())
			}
		})
	})

	t.Run("prepare_enforces_installer_digest_and_utf8_for_downloaded_and_embedded", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			target := rapid.SampledFrom([]string{"win32-x64", "win32-arm64"}).Draw(rt, "target")
			depsPayload := rapid.SliceOfN(rapid.Byte(), 1, 64).Draw(rt, "deps_bytes")
			depsBytes := appArchive(t, archiveEntry{name: "runtime/bin/node.exe", typeflag: tar.TypeReg, content: string(depsPayload)})
			depsSHA := sha256Hex(depsBytes)
			depsPath := "/install/files/deps-" + target + "-" + depsSHA + ".tar.gz"

			mode := rapid.IntRange(0, 4).Draw(rt, "mode")
			switch mode {
			case 0, 1, 2:
				// Separate downloaded installer path (valid app tar.gz without embedded ps1).
				appPayload := rapid.StringMatching(`^[A-Za-z0-9]{1,32}$`).Draw(rt, "app_payload")
				appBytes, tarErr := propBuildTarGz([]archiveEntry{
					{name: "./daemon/linger-computer-daemon.exe", typeflag: tar.TypeReg, content: appPayload},
				})
				if tarErr != nil {
					rt.Fatalf("build valid app tar.gz: %v", tarErr)
				}
				appSHA := sha256Hex(appBytes)
				appPath := "/install/files/app-" + target + "-" + appSHA + ".tar.gz"
				req := StageRequest{
					Root:      t.TempDir(),
					WebOrigin: "https://updates.example.test",
					Target:    target,
					App:       protocol.ReleaseFile{SHA256: appSHA, Size: int64(len(appBytes))},
					Deps:      protocol.ReleaseFile{SHA256: depsSHA, Size: int64(len(depsBytes))},
				}

				var scriptBytes []byte
				wantOK := false
				switch mode {
				case 0:
					// Valid UTF-8 script with matching metadata succeeds only when InstallerSHA256 is pinned.
					prefix := rapid.StringMatching(`^[A-Za-z0-9 #_\-\n]{0,32}$`).Draw(rt, "prefix")
					suffix := rapid.StringMatching(`^[A-Za-z0-9 #_\-\n]{0,32}$`).Draw(rt, "suffix")
					scriptBytes = propRenderWindowsInstaller(target, req.App, req.Deps, prefix, suffix)
					pinDigest := rapid.Bool().Draw(rt, "pin_digest")
					if pinDigest {
						req.InstallerSHA256 = sha256Hex(scriptBytes)
					}
					wantOK = pinDigest
				case 1:
					// Valid script but mismatched InstallerSHA256.
					scriptBytes = propRenderWindowsInstaller(target, req.App, req.Deps, "", "")
					wrong := propGenHexDigest(rt, "wrong_sha")
					if wrong == sha256Hex(scriptBytes) {
						wrong = strings.Repeat("0", 64)
						if wrong == sha256Hex(scriptBytes) {
							wrong = strings.Repeat("1", 64)
						}
					}
					req.InstallerSHA256 = wrong
				case 2:
					// Empty, NUL-containing, or invalid-UTF-8 script.
					badKind := rapid.IntRange(0, 2).Draw(rt, "bad_utf8_kind")
					base := propRenderWindowsInstaller(target, req.App, req.Deps, "", "")
					switch badKind {
					case 0:
						scriptBytes = nil
					case 1:
						pos := rapid.IntRange(0, len(base)).Draw(rt, "nul_pos")
						scriptBytes = append(append(append([]byte{}, base[:pos]...), 0x00), base[pos:]...)
					case 2:
						invalidSeq := rapid.SampledFrom([][]byte{{0xff}, {0xfe, 0xff}, {0xc3, 0x28}, {0xe2, 0x82}}).Draw(rt, "bad_seq")
						scriptBytes = append(append([]byte{}, base...), invalidSeq...)
					}
					if rapid.Bool().Draw(rt, "pin_bad_script_digest") {
						req.InstallerSHA256 = sha256Hex(scriptBytes)
					}
				}

				served := map[string][]byte{
					depsPath:                       depsBytes,
					appPath:                        appBytes,
					"/install/linger-computer.ps1": scriptBytes,
				}
				client := &http.Client{
					Transport: propRoundTripFunc(func(r *http.Request) (*http.Response, error) {
						body, ok := served[r.URL.Path]
						if !ok {
							return propResponse(http.StatusNotFound, nil), nil
						}
						return propResponse(http.StatusOK, body), nil
					}),
				}
				stageDir := t.TempDir()
				prepared, err := (WindowsStager{HTTPClient: client}).prepare(context.Background(), req, stageDir)
				if wantOK {
					if err != nil {
						rt.Fatalf("valid prepare failed: %v", err)
					}
					if prepared.installerSHA256 != sha256Hex(scriptBytes) {
						rt.Fatalf("prepared.installerSHA256 = %q, want %q", prepared.installerSHA256, sha256Hex(scriptBytes))
					}
					if err := verifyStagedWindowsInstaller(filepath.Join(stageDir, windowsInstallerName), prepared.installerSHA256); err != nil {
						rt.Fatalf("verifyStagedWindowsInstaller failed on freshly prepared script: %v", err)
					}
				} else {
					var stageErr *StageError
					if !errors.As(err, &stageErr) || stageErr.Stage != "verify" {
						rt.Fatalf("mode %d: err = %#v, want StageError(verify)", mode, err)
					}
				}

			case 3, 4:
				// Embedded installer inside app tar.gz: must never fall back to network /install/linger-computer.ps1.
				var embedded []byte
				if mode == 3 {
					embedded = []byte("Write-Output '" + rapid.StringMatching(`^[A-Za-z0-9]{1,32}$`).Draw(rt, "emb") + "'\n")
				} else {
					badKind := rapid.IntRange(0, 2).Draw(rt, "emb_bad_kind")
					switch badKind {
					case 0:
						embedded = nil
					case 1:
						embedded = []byte("Write-Output 'ok'\x00bad\n")
					case 2:
						embedded = []byte{0xff, 0xfe, 'a', 'b'}
					}
				}
				appBytes, err := propBuildTarGz([]archiveEntry{
					{name: "./" + windowsInstallerEntry, typeflag: tar.TypeReg, content: string(embedded)},
				})
				if err != nil {
					rt.Fatalf("build tar.gz: %v", err)
				}
				appSHA := sha256Hex(appBytes)
				appPath := "/install/files/app-" + target + "-" + appSHA + ".tar.gz"
				req := StageRequest{
					Root:      t.TempDir(),
					WebOrigin: "https://updates.example.test",
					Target:    target,
					App:       protocol.ReleaseFile{SHA256: appSHA, Size: int64(len(appBytes))},
					Deps:      protocol.ReleaseFile{SHA256: depsSHA, Size: int64(len(depsBytes))},
				}
				if mode == 3 {
					// Pin a mismatched InstallerSHA256 to prove embedded mismatch is rejected.
					wrong := propGenHexDigest(rt, "emb_wrong_sha")
					if wrong == sha256Hex(embedded) {
						wrong = strings.Repeat("f", 64)
						if wrong == sha256Hex(embedded) {
							wrong = strings.Repeat("e", 64)
						}
					}
					req.InstallerSHA256 = wrong
				}
				var networkScriptHits atomic.Int32
				served := map[string][]byte{
					depsPath: depsBytes,
					appPath:  appBytes,
				}
				client := &http.Client{
					Transport: propRoundTripFunc(func(r *http.Request) (*http.Response, error) {
						if r.URL.Path == "/install/linger-computer.ps1" {
							networkScriptHits.Add(1)
						}
						body, ok := served[r.URL.Path]
						if !ok {
							return propResponse(http.StatusNotFound, nil), nil
						}
						return propResponse(http.StatusOK, body), nil
					}),
				}
				_, err = (WindowsStager{HTTPClient: client}).prepare(context.Background(), req, t.TempDir())
				var stageErr *StageError
				if !errors.As(err, &stageErr) || stageErr.Stage != "verify" {
					rt.Fatalf("embedded mode %d: err = %#v, want StageError(verify)", mode, err)
				}
				if networkScriptHits.Load() != 0 {
					rt.Fatalf("embedded mode %d fell back to network script (%d hits)", mode, networkScriptHits.Load())
				}
			}
		})
	})

	t.Run("verifyStagedWindowsInstaller_and_Activate_block_tampering_and_bad_file_types", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			content := rapid.SliceOfN(rapid.Byte(), 1, 2048).Draw(rt, "content")
			digest := sha256Hex(content)

			// Valid staged file verifies cleanly.
			goodDir := t.TempDir()
			goodPath := filepath.Join(goodDir, windowsInstallerName)
			if err := writeExclusivePrivateFile(goodPath, content); err != nil {
				rt.Fatalf("write valid file: %v", err)
			}
			if err := verifyStagedWindowsInstaller(goodPath, digest); err != nil {
				rt.Fatalf("valid file failed verification: %v", err)
			}

			// Invalid expectedSHA256 always fails.
			badDigest := propGenInvalidDigest(rt, "bad_expected_digest")
			if err := verifyStagedWindowsInstaller(goodPath, badDigest); err == nil {
				rt.Fatalf("verifyStagedWindowsInstaller accepted invalid digest %q", badDigest)
			}

			// Construct a tampered or invalid staged directory and verify both
			// verifyStagedWindowsInstaller and Activate reject it before running Command.
			tamperDir := t.TempDir()
			scriptPath := filepath.Join(tamperDir, windowsInstallerName)
			tamperKind := rapid.IntRange(0, 5).Draw(rt, "tamper_kind")
			expectedForActivate := digest

			switch tamperKind {
			case 0:
				// Single-byte flip at arbitrary position.
				mutated := append([]byte(nil), content...)
				idx := rapid.IntRange(0, len(mutated)-1).Draw(rt, "flip_idx")
				delta := rapid.ByteRange(1, 255).Draw(rt, "flip_delta")
				mutated[idx] ^= delta
				if err := os.WriteFile(scriptPath, mutated, 0o600); err != nil {
					rt.Fatal(err)
				}
			case 1:
				// Empty regular file.
				if err := os.WriteFile(scriptPath, nil, 0o600); err != nil {
					rt.Fatal(err)
				}
			case 2:
				// Oversized regular file (> maxInstallerLen) using sparse truncate.
				f, err := os.OpenFile(scriptPath, os.O_CREATE|os.O_WRONLY, 0o600)
				if err != nil {
					rt.Fatal(err)
				}
				extra := rapid.Int64Range(1, 4096).Draw(rt, "extra_bytes")
				if err := f.Truncate(maxInstallerLen + extra); err != nil {
					_ = f.Close()
					rt.Fatal(err)
				}
				if err := f.Close(); err != nil {
					rt.Fatal(err)
				}
			case 3:
				// Non-regular directory at scriptPath.
				if err := os.Mkdir(scriptPath, 0o700); err != nil {
					rt.Fatal(err)
				}
			case 4:
				// Symlink pointing to a file whose content matches the exact expected digest.
				if runtime.GOOS == "windows" {
					// Fall back to byte append when symlinks are unavailable.
					if err := os.WriteFile(scriptPath, append(append([]byte(nil), content...), 'x'), 0o600); err != nil {
						rt.Fatal(err)
					}
				} else {
					targetFile := filepath.Join(t.TempDir(), "real.ps1")
					if err := os.WriteFile(targetFile, content, 0o600); err != nil {
						rt.Fatal(err)
					}
					if err := os.Symlink(targetFile, scriptPath); err != nil {
						rt.Fatal(err)
					}
				}
			case 5:
				// Valid file on disk, invalid digest stored in Prepared.
				if err := os.WriteFile(scriptPath, content, 0o600); err != nil {
					rt.Fatal(err)
				}
				expectedForActivate = badDigest
			}

			if err := verifyStagedWindowsInstaller(scriptPath, expectedForActivate); err == nil {
				rt.Fatalf("tamper kind %d unexpectedly passed verifyStagedWindowsInstaller", tamperKind)
			}

			var commandCalled atomic.Bool
			stager := WindowsStager{
				Command: func(string) *exec.Cmd {
					commandCalled.Store(true)
					return exec.Command("true")
				},
			}
			prepared := &Prepared{
				request:         StageRequest{Root: t.TempDir(), WebOrigin: "https://updates.example.test"},
				directory:       tamperDir,
				installerSHA256: expectedForActivate,
			}
			err := stager.Activate(context.Background(), prepared)
			var stageErr *StageError
			if !errors.As(err, &stageErr) || stageErr.Stage != "verify" {
				rt.Fatalf("tamper kind %d: Activate err = %#v, want StageError(verify)", tamperKind, err)
			}
			if commandCalled.Load() {
				rt.Fatalf("tamper kind %d: Activate executed installer command despite verification failure", tamperKind)
			}
			if _, statErr := os.Stat(tamperDir); !errors.Is(statErr, os.ErrNotExist) {
				rt.Fatalf("tamper kind %d: Activate did not clean up staged directory: %v", tamperKind, statErr)
			}
		})
	})
}

func propFlipASCIICase(t *rapid.T, s, label string) string {
	b := []byte(s)
	for i := range b {
		if (b[i] >= 'a' && b[i] <= 'z') || (b[i] >= 'A' && b[i] <= 'Z') {
			if rapid.Bool().Draw(t, fmt.Sprintf("%s_%d", label, i)) {
				b[i] ^= 0x20
			}
		}
	}
	return string(b)
}

// Covers commit 4afb16f4a (windows-stager-download-origin-redirect-and-proxy-hardening).
func TestPropertyWindowsStagerOriginRedirectAndProxyHardening_4afb16f4a(t *testing.T) {
	t.Parallel()
	t.Run("sameURLOrigin_nil_safety_symmetry_and_case_folding", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			schemeA := rapid.SampledFrom([]string{"http", "https", "HTTP", "HTTPS", "HtTpS"}).Draw(rt, "schemeA")
			schemeB := rapid.SampledFrom([]string{"http", "https", "HTTP", "HTTPS", "HtTpS"}).Draw(rt, "schemeB")
			hostA := rapid.SampledFrom([]string{"updates.example.test", "UPDATES.EXAMPLE.TEST", "other.example.test", "127.0.0.1", "[::1]"}).Draw(rt, "hostA")
			hostB := rapid.SampledFrom([]string{"updates.example.test", "Updates.Example.Test", "other.example.test", "127.0.0.1", "[::1]"}).Draw(rt, "hostB")
			portA := rapid.SampledFrom([]string{"", ":443", ":8443", ":8080"}).Draw(rt, "portA")
			portB := rapid.SampledFrom([]string{"", ":443", ":8443", ":8080"}).Draw(rt, "portB")
			pathA := rapid.SampledFrom([]string{"", "/a", "/install/file.tar.gz"}).Draw(rt, "pathA")
			pathB := rapid.SampledFrom([]string{"", "/b", "/other?x=1"}).Draw(rt, "pathB")

			urlA := &url.URL{Scheme: schemeA, Host: hostA + portA, Path: pathA}
			urlB := &url.URL{Scheme: schemeB, Host: hostB + portB, Path: pathB}

			if sameURLOrigin(nil, nil) || sameURLOrigin(nil, urlA) || sameURLOrigin(urlA, nil) {
				rt.Fatal("sameURLOrigin returned true for nil URL")
			}
			if !sameURLOrigin(urlA, urlA) {
				rt.Fatalf("sameURLOrigin not reflexive for %v", urlA)
			}
			want := strings.EqualFold(urlA.Scheme, urlB.Scheme) && strings.EqualFold(urlA.Host, urlB.Host)
			gotAB := sameURLOrigin(urlA, urlB)
			gotBA := sameURLOrigin(urlB, urlA)
			if gotAB != want || gotBA != want {
				rt.Fatalf("sameURLOrigin(%v, %v) = (%v, %v), want %v", urlA, urlB, gotAB, gotBA, want)
			}
		})
	})

	t.Run("hardenedDownloadClient_clears_proxy_without_mutating_base_and_enforces_redirects", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			srcScheme := rapid.SampledFrom([]string{"https", "HTTPS", "http"}).Draw(rt, "src_scheme")
			srcHost := rapid.SampledFrom([]string{"updates.example.test:443", "127.0.0.1:8080", "localhost:9000"}).Draw(rt, "src_host")
			sourceURL := &url.URL{Scheme: srcScheme, Host: srcHost, Path: "/install/app.tar.gz"}

			baseMode := rapid.IntRange(0, 2).Draw(rt, "base_mode")
			var base *http.Client
			var origTransport *http.Transport
			var origCheckRedirectCalled bool
			origCheckRedirect := func(*http.Request, []*http.Request) error {
				origCheckRedirectCalled = true
				return nil
			}
			switch baseMode {
			case 0:
				base = nil
			case 1:
				base = &http.Client{CheckRedirect: origCheckRedirect}
			case 2:
				origTransport = &http.Transport{Proxy: http.ProxyFromEnvironment}
				base = &http.Client{Transport: origTransport, CheckRedirect: origCheckRedirect}
			}

			hardened := hardenedDownloadClient(base, sourceURL)
			tr, ok := hardened.Transport.(*http.Transport)
			if !ok {
				rt.Fatalf("expected *http.Transport, got %T", hardened.Transport)
			}
			if tr.Proxy != nil {
				rt.Fatal("hardenedDownloadClient left Transport.Proxy non-nil")
			}
			if base != nil {
				if baseMode == 1 && base.Transport != nil {
					rt.Fatal("hardenedDownloadClient mutated nil base.Transport")
				}
				if baseMode == 2 {
					if origTransport.Proxy == nil {
						rt.Fatal("hardenedDownloadClient mutated base Transport.Proxy")
					}
					if tr == origTransport {
						rt.Fatal("hardenedDownloadClient aliased base Transport pointer")
					}
				}
				// Verify base.CheckRedirect was not overwritten.
				if err := base.CheckRedirect(&http.Request{}, nil); err != nil || !origCheckRedirectCalled {
					rt.Fatal("hardenedDownloadClient mutated base.CheckRedirect")
				}
			}

			// Exercise CheckRedirect across hop counts, downgrades, and origin changes.
			viaLen := rapid.IntRange(0, maxSameOriginRedirects+3).Draw(rt, "via_len")
			via := make([]*http.Request, viaLen)
			dstKind := rapid.IntRange(0, 4).Draw(rt, "dst_kind")
			var dstURL *url.URL
			switch dstKind {
			case 0:
				// Same origin with randomized ASCII case and different path.
				dstURL = &url.URL{
					Scheme: propFlipASCIICase(rt, srcScheme, "dst_scheme"),
					Host:   propFlipASCIICase(rt, srcHost, "dst_host"),
					Path:   "/redirect/" + rapid.StringMatching(`^[a-z0-9]{1,8}$`).Draw(rt, "dst_path"),
				}
			case 1:
				// Scheme downgrade / flip.
				altScheme := "http"
				if strings.EqualFold(srcScheme, "http") {
					altScheme = "https"
				}
				dstURL = &url.URL{Scheme: altScheme, Host: srcHost, Path: "/alt"}
			case 2:
				// Different host.
				dstURL = &url.URL{Scheme: srcScheme, Host: "evil.example.test:443", Path: "/evil"}
			case 3:
				// Different port on same host.
				dstURL = &url.URL{Scheme: srcScheme, Host: strings.Split(srcHost, ":")[0] + ":9999", Path: "/alt-port"}
			case 4:
				// Non-HTTP scheme redirect.
				dstURL = &url.URL{Scheme: "ftp", Host: srcHost, Path: "/ftp"}
			}

			req := &http.Request{URL: dstURL}
			err := hardened.CheckRedirect(req, via)
			wantAllow := viaLen < maxSameOriginRedirects &&
				!(strings.EqualFold(sourceURL.Scheme, "https") && !strings.EqualFold(dstURL.Scheme, "https")) &&
				sameURLOrigin(dstURL, sourceURL)
			if (err == nil) != wantAllow {
				rt.Fatalf("CheckRedirect(src=%v, dst=%v, viaLen=%d) err=%v, wantAllow=%v", sourceURL, dstURL, viaLen, err, wantAllow)
			}
		})
	})

	t.Run("download_rejects_malformed_userinfo_and_non_https_remote_urls", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			var hits atomic.Int32
			client := &http.Client{
				Transport: propRoundTripFunc(func(*http.Request) (*http.Response, error) {
					hits.Add(1)
					return nil, errors.New("unexpected network call")
				}),
			}
			kind := rapid.IntRange(0, 2).Draw(rt, "bad_url_kind")
			var rawURL string
			var wantStage string
			switch kind {
			case 0:
				// Malformed URL or missing host.
				rawURL = rapid.SampledFrom([]string{
					"",
					"://missing-scheme",
					"https://",
					"/relative/path",
					"https://updates.example.test/\x7fbad",
				}).Draw(rt, "malformed")
				wantStage = "download"
			case 1:
				// URL with userinfo.
				user := rapid.StringMatching(`^[a-z0-9]{1,8}$`).Draw(rt, "user")
				pass := rapid.SampledFrom([]string{"", ":secret"}).Draw(rt, "pass")
				rawURL = "https://" + user + pass + "@updates.example.test/install/app.tar.gz"
				wantStage = "download"
			case 2:
				// Non-HTTPS non-loopback origin (or disallowed scheme with valid host).
				origin := rapid.SampledFrom([]string{
					"http://updates.example.test",
					"http://10.0.0.5:8080",
					"http://192.168.0.1",
					"http://127.0.0.2:8080",
					"ftp://localhost:8080",
				}).Draw(rt, "bad_origin")
				rawURL = origin + "/install/app.tar.gz"
				wantStage = "verify"
			}

			dest := filepath.Join(t.TempDir(), "out.bin")
			err := download(context.Background(), client, rawURL, dest, 1024, "")
			var stageErr *StageError
			if !errors.As(err, &stageErr) || stageErr.Stage != wantStage {
				rt.Fatalf("download(%q) = %#v, want StageError(%q)", rawURL, err, wantStage)
			}
			if hits.Load() != 0 {
				rt.Fatalf("download(%q) made %d HTTP requests, want 0", rawURL, hits.Load())
			}
		})
	})

	t.Run("download_enforces_redirect_limit_same_origin_and_downgrade_over_http", func(t *testing.T) {
		var otherHits atomic.Int32
		otherServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			otherHits.Add(1)
			_, _ = w.Write([]byte("attacker"))
		}))
		defer otherServer.Close()

		payload := []byte("verified-release-payload-bytes")
		payloadDigest := sha256Hex(payload)

		tlsServer := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasPrefix(r.URL.Path, "/hop/"):
				rem, err := strconv.Atoi(strings.TrimPrefix(r.URL.Path, "/hop/"))
				if err != nil {
					http.Error(w, "bad hop", http.StatusBadRequest)
					return
				}
				if rem > 0 {
					http.Redirect(w, r, fmt.Sprintf("/hop/%d", rem-1), http.StatusFound)
					return
				}
				_, _ = w.Write(payload)
			case r.URL.Path == "/downgrade":
				http.Redirect(w, r, otherServer.URL+"/evil", http.StatusFound)
			case r.URL.Path == "/cross-origin":
				http.Redirect(w, r, "https://other.example.test/evil", http.StatusFound)
			default:
				http.NotFound(w, r)
			}
		}))
		defer tlsServer.Close()

		rapid.Check(t, func(rt *rapid.T) {
			beforeOther := otherHits.Load()
			scenario := rapid.IntRange(0, 3).Draw(rt, "scenario")
			dest := filepath.Join(t.TempDir(), "downloaded.bin")
			switch scenario {
			case 0:
				// Same-origin redirect chain of 0..7 hops.
				hops := rapid.IntRange(0, maxSameOriginRedirects+2).Draw(rt, "hops")
				err := download(context.Background(), tlsServer.Client(), fmt.Sprintf("%s/hop/%d", tlsServer.URL, hops), dest, int64(len(payload)), payloadDigest)
				if hops < maxSameOriginRedirects {
					if err != nil {
						rt.Fatalf("same-origin %d hops failed: %v", hops, err)
					}
					got, readErr := os.ReadFile(dest)
					if readErr != nil || !bytes.Equal(got, payload) {
						rt.Fatalf("downloaded bytes mismatch: err=%v", readErr)
					}
				} else {
					var stageErr *StageError
					if !errors.As(err, &stageErr) || stageErr.Stage != "download" {
						rt.Fatalf("same-origin %d hops err=%#v, want StageError(download)", hops, err)
					}
				}
			case 1:
				// HTTPS -> HTTP downgrade redirect must be blocked.
				err := download(context.Background(), tlsServer.Client(), tlsServer.URL+"/downgrade", dest, 1024, "")
				var stageErr *StageError
				if !errors.As(err, &stageErr) || stageErr.Stage != "download" {
					rt.Fatalf("downgrade redirect err=%#v, want StageError(download)", err)
				}
				if otherHits.Load() != beforeOther {
					rt.Fatalf("downgrade redirect reached HTTP server")
				}
			case 2:
				// Cross-origin HTTPS redirect must be blocked.
				err := download(context.Background(), tlsServer.Client(), tlsServer.URL+"/cross-origin", dest, 1024, "")
				var stageErr *StageError
				if !errors.As(err, &stageErr) || stageErr.Stage != "download" {
					rt.Fatalf("cross-origin redirect err=%#v, want StageError(download)", err)
				}
			case 3:
				// Payload exceeding limit or wrong digest must fail verification.
				tooSmallLimit := rapid.Bool().Draw(rt, "too_small_limit")
				limit := int64(len(payload))
				digest := payloadDigest
				if tooSmallLimit {
					limit = rapid.Int64Range(0, int64(len(payload)-1)).Draw(rt, "limit")
				} else {
					digest = strings.Repeat("0", 64)
				}
				err := download(context.Background(), tlsServer.Client(), tlsServer.URL+"/hop/0", dest, limit, digest)
				var stageErr *StageError
				if !errors.As(err, &stageErr) || stageErr.Stage != "verify" {
					rt.Fatalf("limit/digest failure err=%#v, want StageError(verify)", err)
				}
			}
		})
	})
}

// Covers commit 2b8499941 (selfupdate-bounded-archive-entry-and-stager-origin).
func TestPropertySelfUpdateBoundedArchiveEntryAndStagerOrigin_2b8499941(t *testing.T) {
	t.Parallel()
	t.Run("extractArchiveEntry_enforces_type_and_size_bounds", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			targetEntry := rapid.SampledFrom([]string{installerEntry, windowsInstallerEntry, "dir/entry.txt"}).Draw(rt, "target_entry")
			maxLen := rapid.Int64Range(0, 1024).Draw(rt, "max_len")
			numNoise := rapid.IntRange(0, 4).Draw(rt, "num_noise")

			entries := make([]archiveEntry, 0, numNoise+1)
			for i := range numNoise {
				noiseKind := rapid.IntRange(0, 3).Draw(rt, fmt.Sprintf("noise_kind_%d", i))
				switch noiseKind {
				case 0:
					entries = append(entries, archiveEntry{name: fmt.Sprintf("./noise/dir-%d/", i), typeflag: tar.TypeDir})
				case 1:
					entries = append(entries, archiveEntry{name: fmt.Sprintf("../escape-%d", i), typeflag: tar.TypeSymlink, linkname: "/etc/passwd"})
				case 2:
					entries = append(entries, archiveEntry{name: fmt.Sprintf("/abs/file-%d", i), typeflag: tar.TypeReg, content: "ignored"})
				default:
					entries = append(entries, archiveEntry{name: fmt.Sprintf("other/file-%d.txt", i), typeflag: tar.TypeReg, content: "other"})
				}
			}

			mode := rapid.IntRange(0, 3).Draw(rt, "entry_mode")
			entryName := targetEntry
			if rapid.Bool().Draw(rt, "dot_slash_prefix") {
				entryName = "./" + targetEntry
			}

			var wantBytes []byte
			wantOK := false

			switch mode {
			case 0:
				// Matching regular file with content length <= maxLen.
				size := rapid.IntRange(0, int(maxLen)).Draw(rt, "ok_size")
				wantBytes = rapid.SliceOfN(rapid.Byte(), size, size).Draw(rt, "ok_bytes")
				entries = append(entries, archiveEntry{name: entryName, typeflag: tar.TypeReg, content: string(wantBytes)})
				wantOK = true
			case 1:
				// Matching regular file strictly larger than maxLen.
				extra := rapid.IntRange(1, 256).Draw(rt, "over_extra")
				overBytes := rapid.SliceOfN(rapid.Byte(), int(maxLen)+extra, int(maxLen)+extra).Draw(rt, "over_bytes")
				entries = append(entries, archiveEntry{name: entryName, typeflag: tar.TypeReg, content: string(overBytes)})
			case 2:
				// Matching entry that is NOT a regular file (symlink, dir, hardlink, fifo).
				badType := rapid.SampledFrom([]byte{tar.TypeSymlink, tar.TypeDir, tar.TypeLink, tar.TypeFifo}).Draw(rt, "bad_type")
				linkname := ""
				if badType == tar.TypeSymlink || badType == tar.TypeLink {
					linkname = "/bin/sh"
				}
				entries = append(entries, archiveEntry{name: entryName, typeflag: badType, linkname: linkname})
			case 3:
				// Target entry omitted completely.
			}

			archiveBytes, err := propBuildTarGz(entries)
			if err != nil {
				rt.Fatalf("build tar.gz: %v", err)
			}
			archivePath := filepath.Join(t.TempDir(), "app.tar.gz")
			if err := os.WriteFile(archivePath, archiveBytes, 0o600); err != nil {
				rt.Fatal(err)
			}

			got, err := extractArchiveEntry(archivePath, targetEntry, maxLen)
			if wantOK {
				if err != nil {
					rt.Fatalf("expected success (len=%d, maxLen=%d), got err=%v", len(wantBytes), maxLen, err)
				}
				if !bytes.Equal(got, wantBytes) {
					rt.Fatalf("extracted bytes mismatch: got %d bytes, want %d", len(got), len(wantBytes))
				}
			} else if err == nil {
				rt.Fatalf("mode %d unexpectedly succeeded (maxLen=%d, got %d bytes)", mode, maxLen, len(got))
			}

			// Verify extractInstaller delegates with installerEntry & maxInstallerLen.
			if targetEntry == installerEntry && maxLen <= maxInstallerLen {
				inst, instErr := extractInstaller(archivePath)
				if mode == 0 || mode == 1 {
					if instErr != nil {
						rt.Fatalf("extractInstaller failed on valid regular installer: %v", instErr)
					}
					if mode == 0 && !bytes.Equal(inst, wantBytes) {
						rt.Fatal("extractInstaller bytes mismatch")
					}
				} else if instErr == nil {
					rt.Fatalf("extractInstaller unexpectedly succeeded in mode %d", mode)
				}
			}
		})
	})

	t.Run("extractArchiveEntry_never_panics_on_arbitrary_corrupt_bytes", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			raw := rapid.SliceOfN(rapid.Byte(), 0, 512).Draw(rt, "raw")
			maxLen := rapid.Int64Range(0, 1024).Draw(rt, "max_len")
			archivePath := filepath.Join(t.TempDir(), "corrupt.tar.gz")
			if err := os.WriteFile(archivePath, raw, 0o600); err != nil {
				rt.Fatal(err)
			}
			data, err := extractArchiveEntry(archivePath, installerEntry, maxLen)
			if err == nil && int64(len(data)) > maxLen {
				rt.Fatalf("returned %d bytes exceeding maxLen=%d", len(data), maxLen)
			}
		})
	})

	t.Run("ScriptStager_defaults_to_nil_proxy_and_Prepare_rejects_invalid_origin", func(t *testing.T) {
		stager := ScriptStager{}
		c := stager.client()
		tr, ok := c.Transport.(*http.Transport)
		if !ok || tr.Proxy != nil {
			t.Fatalf("default ScriptStager client must use *http.Transport with Proxy==nil, got %#v", c.Transport)
		}

		rapid.Check(t, func(rt *rapid.T) {
			var hits atomic.Int32
			tripwire := &http.Client{
				Transport: propRoundTripFunc(func(*http.Request) (*http.Response, error) {
					hits.Add(1)
					return nil, errors.New("unexpected network call")
				}),
			}
			req := StageRequest{
				Root:      t.TempDir(),
				WebOrigin: propGenInvalidWebOrigin(rt, "bad_origin"),
				Target:    "linux-x64",
				App:       protocol.ReleaseFile{SHA256: propGenHexDigest(rt, "app_sha"), Size: 128},
				Deps:      protocol.ReleaseFile{SHA256: propGenHexDigest(rt, "deps_sha"), Size: 128},
			}
			_, err := (ScriptStager{HTTPClient: tripwire}).Prepare(context.Background(), req)
			var stageErr *StageError
			if !errors.As(err, &stageErr) || stageErr.Stage != "verify" {
				rt.Fatalf("Prepare(%q) err = %#v, want StageError(verify)", req.WebOrigin, err)
			}
			if hits.Load() != 0 {
				rt.Fatalf("Prepare(%q) made %d HTTP requests, want 0", req.WebOrigin, hits.Load())
			}
		})
	})
}

func propExpectedLoopbackHost(host string) bool {
	switch strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), ".")) {
	case "localhost", "127.0.0.1", "::1":
		return true
	default:
		return false
	}
}

func propExpectedValidWebOrigin(origin string) bool {
	parsed, err := url.Parse(origin)
	if err != nil || parsed.Host == "" || parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" || parsed.User != nil {
		return false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "https" && scheme != "http" {
		return false
	}
	if scheme == "http" && !propExpectedLoopbackHost(parsed.Hostname()) {
		return false
	}
	return true
}

// Covers commit 5b4adc6b7 (selfupdate-web-origin-https-and-loopback-validation).
func TestPropertySelfUpdateWebOriginHTTPSAndLoopbackValidation_5b4adc6b7(t *testing.T) {
	t.Parallel()
	t.Run("isLoopbackWebOriginHost_matches_exact_loopback_set", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			var host string
			if rapid.Bool().Draw(rt, "structured") {
				base := rapid.SampledFrom([]string{
					"localhost", "127.0.0.1", "::1",
					"127.0.0.2", "0.0.0.0", "10.0.0.1", "192.168.1.1",
					"::ffff:127.0.0.1", "[::1]", "localhost.localdomain", "sub.localhost", "updates.example.test", "",
				}).Draw(rt, "base")
				base = propFlipASCIICase(rt, base, "case")
				dots := rapid.SampledFrom([]string{"", ".", ".."}).Draw(rt, "dots")
				lead := rapid.SampledFrom([]string{"", " ", "\t", "\n"}).Draw(rt, "lead")
				trail := rapid.SampledFrom([]string{"", " ", "\r\n"}).Draw(rt, "trail")
				host = lead + base + dots + trail
			} else {
				host = rapid.String().Draw(rt, "raw_host")
			}

			got := isLoopbackWebOriginHost(host)
			want := propExpectedLoopbackHost(host)
			if got != want {
				rt.Fatalf("isLoopbackWebOriginHost(%q) = %v, want %v", host, got, want)
			}
		})
	})

	t.Run("validateWebOrigin_and_readWebOrigin_enforce_https_and_bare_origin", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			var rawOrigin string
			if rapid.Bool().Draw(rt, "structured") {
				scheme := rapid.SampledFrom([]string{"https", "HTTPS", "http", "HTTP", "ftp", "ws", "file", ""}).Draw(rt, "scheme")
				userinfo := rapid.SampledFrom([]string{"", "user@", "user:pass@"}).Draw(rt, "userinfo")
				host := rapid.SampledFrom([]string{
					"localhost", "LOCALHOST", "localhost.", "localhost..",
					"127.0.0.1", "127.0.0.1.", "127.0.0.2",
					"[::1]", "[::2]",
					"updates.example.test", "10.0.0.5", "192.168.1.1", "",
				}).Draw(rt, "host")
				port := rapid.SampledFrom([]string{"", ":80", ":443", ":31037"}).Draw(rt, "port")
				path := rapid.SampledFrom([]string{"", "/", "/install", "/a/b"}).Draw(rt, "path")
				query := rapid.SampledFrom([]string{"", "?a=1"}).Draw(rt, "query")
				frag := rapid.SampledFrom([]string{"", "#sec"}).Draw(rt, "frag")
				if scheme != "" {
					rawOrigin = scheme + "://" + userinfo + host + port + path + query + frag
				} else {
					rawOrigin = host + port + path + query + frag
				}
			} else {
				rawOrigin = rapid.String().Draw(rt, "arbitrary")
			}

			err := validateWebOrigin(rawOrigin)
			wantOK := propExpectedValidWebOrigin(rawOrigin)
			if (err == nil) != wantOK {
				rt.Fatalf("validateWebOrigin(%q) err=%v, wantOK=%v", rawOrigin, err, wantOK)
			}

			// Verify layout.readWebOrigin trims surrounding whitespace and enforces validateWebOrigin.
			if utf8.ValidString(rawOrigin) {
				root := t.TempDir()
				lead := rapid.SampledFrom([]string{"", " ", "\n"}).Draw(rt, "file_lead")
				trail := rapid.SampledFrom([]string{"", "\n", " \r\n"}).Draw(rt, "file_trail")
				fileContent := lead + rawOrigin + trail
				if writeErr := os.WriteFile(filepath.Join(root, webOriginFile), []byte(fileContent), 0o600); writeErr != nil {
					rt.Fatal(writeErr)
				}
				trimmed := strings.TrimSpace(fileContent)
				gotOrigin, readErr := (layout{root: root}).readWebOrigin()
				wantReadOK := propExpectedValidWebOrigin(trimmed)
				if (readErr == nil) != wantReadOK {
					rt.Fatalf("readWebOrigin(%q) = (%q, %v), wantOK=%v", fileContent, gotOrigin, readErr, wantReadOK)
				}
				if wantReadOK && gotOrigin != trimmed {
					rt.Fatalf("readWebOrigin(%q) = %q, want %q", fileContent, gotOrigin, trimmed)
				}
			}
		})
	})
}
