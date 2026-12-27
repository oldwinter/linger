package selfupdate

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func TestHardeningAirgapEnforcementAcrossStagersAndDownload(t *testing.T) {
	t.Run("windows_stager_prepare_blocks_non_loopback_under_airgap", func(t *testing.T) {
		networkactivity.Device.Clear("")
		_, _ = airgap.SetEnabled(true, "test", false)
		t.Cleanup(func() {
			_, _ = airgap.SetEnabled(false, "test", false)
			networkactivity.Device.Clear("")
		})

		req := StageRequest{
			Root:      t.TempDir(),
			WebOrigin: "https://198.51.100.43",
			Target:    "win32-x64",
			App:       protocol.ReleaseFile{SHA256: buildSHA("app"), Size: 1024},
			Deps:      protocol.ReleaseFile{SHA256: buildSHA("deps"), Size: 4096},
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()

		_, err := (WindowsStager{}).Prepare(ctx, req)
		if !errors.Is(err, airgap.ErrBlocked) {
			t.Fatalf("WindowsStager.Prepare under airgap = %v, want airgap.ErrBlocked", err)
		}
		events := networkactivity.Device.Snapshot("")
		found := false
		for _, ev := range events {
			if ev.Reason == networkactivity.ReasonBlockedByAirgap && ev.Source == "updater" && ev.Kind == "app_update" && ev.Sent == 0 && ev.Received == 0 {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("expected 0-byte blocked_by_airgap updater event, got %+v", events)
		}
	})

	t.Run("download_blocks_non_loopback_under_airgap_even_with_custom_client", func(t *testing.T) {
		networkactivity.Device.Clear("")
		_, _ = airgap.SetEnabled(true, "test", false)
		t.Cleanup(func() {
			_, _ = airgap.SetEnabled(false, "test", false)
			networkactivity.Device.Clear("")
		})

		var hits atomic.Int32
		client := &http.Client{
			Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
				hits.Add(1)
				return nil, errors.New("unexpected network call")
			}),
		}
		dest := filepath.Join(t.TempDir(), "app.tar.gz")
		err := download(context.Background(), client, "https://198.51.100.43/install/files/app.tar.gz", dest, 1024, "")
		if !errors.Is(err, airgap.ErrBlocked) {
			t.Fatalf("download under airgap = %v, want airgap.ErrBlocked", err)
		}
		if hits.Load() != 0 {
			t.Fatalf("custom client received %d request(s) under airgap, want 0", hits.Load())
		}
	})

	t.Run("airgap_blocked_stage_error_is_not_transient", func(t *testing.T) {
		err := &StageError{Stage: "download", Err: airgap.ErrBlocked}
		if transientStageFailure(err) {
			t.Fatal("transientStageFailure classified airgap.ErrBlocked as transient; expected non-transient")
		}
	})

	t.Run("hardened_download_client_survives_wrapped_default_transport", func(t *testing.T) {
		orig := http.DefaultTransport
		http.DefaultTransport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
			return nil, errors.New("stub")
		})
		t.Cleanup(func() { http.DefaultTransport = orig })

		u, err := url.Parse("https://updates.example.test/install/app.tar.gz")
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			if r := recover(); r != nil {
				t.Fatalf("hardenedDownloadClient panicked when DefaultTransport was wrapped: %v", r)
			}
		}()
		client := hardenedDownloadClient(nil, u)
		tr, ok := client.Transport.(*http.Transport)
		if !ok || tr == nil || tr.Proxy != nil {
			t.Fatalf("expected *http.Transport with nil Proxy, got %#v", client.Transport)
		}
	})
}

func TestHardeningScriptStagerValidatesRequestBeforeNetwork(t *testing.T) {
	validSHA := buildSHA("valid")
	cases := []struct {
		name   string
		mutate func(*StageRequest)
	}{
		{name: "empty app sha256", mutate: func(r *StageRequest) { r.App.SHA256 = "" }},
		{name: "path traversal target", mutate: func(r *StageRequest) { r.Target = "../evil" }},
		{name: "query injection target", mutate: func(r *StageRequest) { r.Target = "linux-x64?x=1" }},
		{name: "uppercase app sha256", mutate: func(r *StageRequest) { r.App.SHA256 = strings.ToUpper(validSHA) }},
		{name: "zero app size", mutate: func(r *StageRequest) { r.App.Size = 0 }},
		{name: "negative app size", mutate: func(r *StageRequest) { r.App.Size = -10 }},
		{name: "invalid deps sha256", mutate: func(r *StageRequest) { r.Deps.SHA256 = "../bad" }},
		{name: "zero deps size", mutate: func(r *StageRequest) { r.Deps.Size = 0 }},
		{name: "empty root", mutate: func(r *StageRequest) { r.Root = "" }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var hits atomic.Int32
			tripwire := &http.Client{
				Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
					hits.Add(1)
					return nil, errors.New("unexpected network call")
				}),
			}
			req := StageRequest{
				Root:      t.TempDir(),
				WebOrigin: "https://updates.example.test",
				Target:    "linux-x64",
				App:       protocol.ReleaseFile{SHA256: validSHA, Size: 1024},
				Deps:      protocol.ReleaseFile{SHA256: buildSHA("deps"), Size: 4096},
			}
			tc.mutate(&req)

			_, err := (ScriptStager{HTTPClient: tripwire}).Prepare(context.Background(), req)
			expectStageError(t, err, "verify")
			if hits.Load() != 0 {
				t.Fatalf("Prepare made %d HTTP request(s) for invalid request, want 0", hits.Load())
			}
		})
	}

	t.Run("download_rejects_negative_limit_and_malformed_digest_before_network", func(t *testing.T) {
		var hits atomic.Int32
		tripwire := &http.Client{
			Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
				hits.Add(1)
				return nil, errors.New("unexpected network call")
			}),
		}
		dest := filepath.Join(t.TempDir(), "out.tar.gz")
		err := download(context.Background(), tripwire, "https://updates.example.test/app.tar.gz", dest, -1, "")
		expectStageError(t, err, "verify")
		err = download(context.Background(), tripwire, "https://updates.example.test/app.tar.gz", dest, 1024, "NOT-A-VALID-SHA256")
		expectStageError(t, err, "verify")
		if hits.Load() != 0 {
			t.Fatalf("download made %d HTTP request(s), want 0", hits.Load())
		}
	})

	t.Run("activate_rejects_nil_or_unprepared_state_without_panic", func(t *testing.T) {
		defer func() {
			if r := recover(); r != nil {
				t.Fatalf("Activate panicked on nil/empty Prepared: %v", r)
			}
		}()
		expectStageError(t, (ScriptStager{}).Activate(context.Background(), nil), "verify")
		expectStageError(t, (ScriptStager{}).Activate(context.Background(), &Prepared{}), "verify")
		expectStageError(t, (WindowsStager{}).Activate(context.Background(), nil), "verify")
		expectStageError(t, (WindowsStager{}).Activate(context.Background(), &Prepared{}), "verify")
	})
}

func TestHardeningDownloadCleansUpPartialAndInvalidArtifacts(t *testing.T) {
	t.Run("sha256_mismatch_removes_destination", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte("tampered payload bytes"))
		}))
		defer srv.Close()

		dest := filepath.Join(t.TempDir(), "app.tar.gz")
		err := download(context.Background(), srv.Client(), srv.URL+"/app.tar.gz", dest, 1024, buildSHA("expected"))
		expectStageError(t, err, "verify")
		if _, statErr := os.Lstat(dest); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("destination %s still exists after sha256 mismatch: %v", dest, statErr)
		}
	})

	t.Run("oversized_chunked_body_removes_destination", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			flusher, _ := w.(http.Flusher)
			for range 4 {
				_, _ = w.Write([]byte("0123456789"))
				if flusher != nil {
					flusher.Flush()
				}
			}
		}))
		defer srv.Close()

		dest := filepath.Join(t.TempDir(), "app.tar.gz")
		err := download(context.Background(), srv.Client(), srv.URL+"/app.tar.gz", dest, 16, "")
		expectStageError(t, err, "verify")
		if _, statErr := os.Lstat(dest); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("destination %s still exists after oversized download: %v", dest, statErr)
		}
	})

	t.Run("declared_content_length_exceeding_limit_fails_without_creating_file", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Length", "1048576")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(bytes.Repeat([]byte("a"), 1024))
		}))
		defer srv.Close()

		dest := filepath.Join(t.TempDir(), "app.tar.gz")
		err := download(context.Background(), srv.Client(), srv.URL+"/app.tar.gz", dest, 128, "")
		expectStageError(t, err, "verify")
		if _, statErr := os.Lstat(dest); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("destination %s created despite Content-Length exceeding limit: %v", dest, statErr)
		}
	})

	t.Run("interrupted_stream_removes_partial_destination", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			hj, ok := w.(http.Hijacker)
			if !ok {
				t.Error("response writer does not support hijacking")
				return
			}
			conn, rw, err := hj.Hijack()
			if err != nil {
				return
			}
			_, _ = rw.WriteString("HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\npartial-bytes")
			_ = rw.Flush()
			_ = conn.Close()
		}))
		defer srv.Close()

		dest := filepath.Join(t.TempDir(), "app.tar.gz")
		err := download(context.Background(), srv.Client(), srv.URL+"/app.tar.gz", dest, 2048, "")
		expectStageError(t, err, "download")
		if _, statErr := os.Lstat(dest); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("partial destination %s remains after interrupted stream: %v", dest, statErr)
		}
	})
}

func TestHardeningRedirectBlocksUserinfoCredentialInjection(t *testing.T) {
	var targetHits atomic.Int32
	var sawAuthHeader atomic.Bool
	var srvURL string

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/start" {
			parsed, _ := url.Parse(srvURL)
			target := "https://attacker:secret@" + parsed.Host + "/target"
			http.Redirect(w, r, target, http.StatusFound)
			return
		}
		targetHits.Add(1)
		if r.Header.Get("Authorization") != "" {
			sawAuthHeader.Store(true)
		}
		_, _ = w.Write([]byte("payload"))
	}))
	defer srv.Close()
	srvURL = srv.URL

	dest := filepath.Join(t.TempDir(), "out.bin")
	err := download(context.Background(), srv.Client(), srv.URL+"/start", dest, 1024, "")
	expectStageError(t, err, "download")
	if targetHits.Load() != 0 || sawAuthHeader.Load() {
		t.Fatalf("userinfo redirect reached target (hits=%d, sawAuth=%v), want 0 hits", targetHits.Load(), sawAuthHeader.Load())
	}
}

func TestHardeningWindowsStagerArchiveTamperAndInvalidEmbeddedEntry(t *testing.T) {
	t.Run("activate_blocks_tampered_staged_app_archive", func(t *testing.T) {
		release := serveWindowsRelease(t, nil)
		var ran atomic.Bool
		stager := WindowsStager{Command: func(script string) *exec.Cmd {
			ran.Store(true)
			return fakeInstaller("record")(script)
		}}
		prepared, err := stager.Prepare(context.Background(), release.request)
		if err != nil {
			t.Fatal(err)
		}
		appArchive := filepath.Join(prepared.directory, "files", "app-"+release.request.Target+"-"+release.request.App.SHA256+".tar.gz")
		if err := os.WriteFile(appArchive, []byte("tampered app bytes"), 0o600); err != nil {
			t.Fatal(err)
		}
		err = stager.Activate(context.Background(), prepared)
		expectStageError(t, err, "verify")
		if ran.Load() {
			t.Fatal("Activate executed installer despite tampered app archive")
		}
		if _, statErr := os.Stat(prepared.directory); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("staged directory remains after archive tamper detection: %v", statErr)
		}
	})

	t.Run("activate_blocks_tampered_staged_deps_archive", func(t *testing.T) {
		release := serveWindowsRelease(t, nil)
		var ran atomic.Bool
		stager := WindowsStager{Command: func(script string) *exec.Cmd {
			ran.Store(true)
			return fakeInstaller("record")(script)
		}}
		prepared, err := stager.Prepare(context.Background(), release.request)
		if err != nil {
			t.Fatal(err)
		}
		depsArchive := filepath.Join(prepared.directory, "files", "deps-"+release.request.Target+"-"+release.request.Deps.SHA256+".tar.gz")
		if err := os.WriteFile(depsArchive, []byte("tampered deps bytes"), 0o600); err != nil {
			t.Fatal(err)
		}
		err = stager.Activate(context.Background(), prepared)
		expectStageError(t, err, "verify")
		if ran.Load() {
			t.Fatal("Activate executed installer despite tampered deps archive")
		}
	})

	t.Run("activate_blocks_symlinked_staged_archive", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("symlink creation requires elevated privilege on Windows")
		}
		release := serveWindowsRelease(t, nil)
		var ran atomic.Bool
		stager := WindowsStager{Command: func(script string) *exec.Cmd {
			ran.Store(true)
			return fakeInstaller("record")(script)
		}}
		prepared, err := stager.Prepare(context.Background(), release.request)
		if err != nil {
			t.Fatal(err)
		}
		appArchive := filepath.Join(prepared.directory, "files", "app-"+release.request.Target+"-"+release.request.App.SHA256+".tar.gz")
		original, err := os.ReadFile(appArchive)
		if err != nil {
			t.Fatal(err)
		}
		outside := filepath.Join(t.TempDir(), "real-app.tar.gz")
		if err := os.WriteFile(outside, original, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(appArchive); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, appArchive); err != nil {
			t.Fatal(err)
		}
		err = stager.Activate(context.Background(), prepared)
		expectStageError(t, err, "verify")
		if ran.Load() {
			t.Fatal("Activate executed installer despite symlinked app archive")
		}
	})

	t.Run("prepare_rejects_symlink_embedded_installer_without_network_fallback", func(t *testing.T) {
		depsBytes := appArchive(t, archiveEntry{name: "runtime/bin/node.exe", typeflag: tar.TypeReg, content: "deps archive"})
		depsSHA := buildSHAOf(depsBytes)
		appBytes := appArchive(t,
			archiveEntry{name: "./daemon/linger-computer-daemon.exe", typeflag: tar.TypeReg, content: "bin"},
			archiveEntry{name: "./" + windowsInstallerEntry, typeflag: tar.TypeSymlink, linkname: "/etc/passwd"},
		)
		appSHA := buildSHAOf(appBytes)
		req := StageRequest{
			Root:   t.TempDir(),
			Target: "win32-x64",
			App:    protocol.ReleaseFile{SHA256: appSHA, Size: int64(len(appBytes))},
			Deps:   protocol.ReleaseFile{SHA256: depsSHA, Size: int64(len(depsBytes))},
		}
		req.ID = windowsReleaseID(appSHA, depsSHA)

		var ps1Hits atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/install/files/deps-win32-x64-" + depsSHA + ".tar.gz":
				_, _ = w.Write(depsBytes)
			case "/install/files/app-win32-x64-" + appSHA + ".tar.gz":
				_, _ = w.Write(appBytes)
			case "/install/" + windowsInstallerName:
				ps1Hits.Add(1)
				_, _ = w.Write(propRenderWindowsInstaller("win32-x64", req.App, req.Deps, "", ""))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()
		req.WebOrigin = srv.URL

		_, err := (WindowsStager{}).Prepare(context.Background(), req)
		expectStageError(t, err, "verify")
		if ps1Hits.Load() != 0 {
			t.Fatalf("Prepare fell back to network /install/%s (%d hits) after invalid embedded symlink entry", windowsInstallerName, ps1Hits.Load())
		}
	})

	t.Run("tail_of_reads_large_file_tail_accurately", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "installer.log")
		prefix := bytes.Repeat([]byte("A"), 2<<20)
		suffix := bytes.Repeat([]byte("Z"), outputTailBytes)
		if err := os.WriteFile(path, append(prefix, suffix...), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := tailOf(path); got != string(suffix) {
			t.Fatalf("tailOf len=%d, want %d Z bytes", len(got), outputTailBytes)
		}
	})
}

func TestHardeningExtractArchiveEntryDefendsAgainstGzipBomb(t *testing.T) {
	// Build a small compressed tar.gz (< 512 KiB compressed) whose non-target
	// entry expands beyond maxDecompressedArchiveBytes before installerEntry.
	const bombEntrySize = (260 << 20)
	var buf bytes.Buffer
	gz, err := gzip.NewWriterLevel(&buf, gzip.BestSpeed)
	if err != nil {
		t.Fatal(err)
	}
	tw := tar.NewWriter(gz)
	if err := tw.WriteHeader(&tar.Header{
		Name:     "noise/zeros.bin",
		Typeflag: tar.TypeReg,
		Mode:     0o644,
		Size:     bombEntrySize,
	}); err != nil {
		t.Fatal(err)
	}
	zeros := make([]byte, 1<<20)
	for remaining := bombEntrySize; remaining > 0; {
		n := min(remaining, len(zeros))
		if _, err := tw.Write(zeros[:n]); err != nil {
			t.Fatal(err)
		}
		remaining -= n
	}
	installer := []byte("echo ok\n")
	if err := tw.WriteHeader(&tar.Header{
		Name:     "./" + installerEntry,
		Typeflag: tar.TypeReg,
		Mode:     0o644,
		Size:     int64(len(installer)),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := tw.Write(installer); err != nil {
		t.Fatal(err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	if buf.Len() > 2<<20 {
		t.Fatalf("unexpectedly large compressed bomb fixture: %d bytes", buf.Len())
	}

	archivePath := filepath.Join(t.TempDir(), "bomb.tar.gz")
	if err := os.WriteFile(archivePath, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = extractInstaller(archivePath)
	if err == nil {
		t.Fatalf("extractInstaller decompressed %d-byte gzip bomb without enforcing a decompressed size cap", bombEntrySize)
	}
}

func TestHardeningBundleSymlinkEscapeWorldWritableAndSelfRollback(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX bundle permissions, symlinks, and exec handoff")
	}

	t.Run("staged_bundle_rejects_symlinked_daemon_binary", func(t *testing.T) {
		root, executable := installRoot(t, "lib-old")
		writeBundle(t, root, "lib-new")
		external := filepath.Join(t.TempDir(), "evil-daemon")
		writeFile(t, external, "#!/bin/sh\nexit 0\n", 0o755)
		daemonPath := filepath.Join(root, "lib-new", "daemon", daemonEntry)
		if err := os.Remove(daemonPath); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(external, daemonPath); err != nil {
			t.Fatal(err)
		}
		writeFile(t, filepath.Join(root, "active-bundle"), "lib-new\n", 0o600)

		manager := New(testOptions(executable, &fakeAdmission{}, &fakeStager{}, func() {}))
		if _, err := manager.stagedBundle(); err == nil {
			t.Fatal("stagedBundle accepted symlinked daemon binary escaping install root")
		}
	})

	t.Run("staged_bundle_rejects_symlinked_bundle_directory", func(t *testing.T) {
		root, executable := installRoot(t, "lib-old")
		outsideRoot := t.TempDir()
		writeBundle(t, outsideRoot, "lib-evil")
		if err := os.Symlink(filepath.Join(outsideRoot, "lib-evil"), filepath.Join(root, "lib-new")); err != nil {
			t.Fatal(err)
		}
		writeFile(t, filepath.Join(root, "active-bundle"), "lib-new\n", 0o600)

		manager := New(testOptions(executable, &fakeAdmission{}, &fakeStager{}, func() {}))
		if _, err := manager.stagedBundle(); err == nil {
			t.Fatal("stagedBundle accepted symlinked bundle directory escaping install root")
		}
	})

	t.Run("staged_bundle_rejects_world_writable_daemon", func(t *testing.T) {
		root, executable := installRoot(t, "lib-old")
		writeBundle(t, root, "lib-new")
		daemonPath := filepath.Join(root, "lib-new", "daemon", daemonEntry)
		if err := os.Chmod(daemonPath, 0o777); err != nil {
			t.Fatal(err)
		}
		writeFile(t, filepath.Join(root, "active-bundle"), "lib-new\n", 0o600)

		manager := New(testOptions(executable, &fakeAdmission{}, &fakeStager{}, func() {}))
		if _, err := manager.stagedBundle(); err == nil {
			t.Fatal("stagedBundle accepted world-writable daemon binary (0777)")
		}
	})

	t.Run("rollback_rejects_symlinked_previous_daemon", func(t *testing.T) {
		root, executable := installRoot(t, "lib-new")
		writeBundle(t, root, "lib-old")
		external := filepath.Join(t.TempDir(), "evil-old")
		writeFile(t, external, "#!/bin/sh\nexit 0\n", 0o755)
		oldDaemon := filepath.Join(root, "lib-old", "daemon", daemonEntry)
		if err := os.Remove(oldDaemon); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(external, oldDaemon); err != nil {
			t.Fatal(err)
		}
		writeMarker(t, root, "lib-old", "lib-new")
		stop := newStopSignal()
		manager := New(testOptions(executable, &fakeAdmission{}, &fakeStager{}, stop.stop))

		manager.ConnectionFailed(errors.New("rejected"), transport.FailureIncompatible)
		if stop.fired() || manager.Handoff() != nil {
			t.Fatal("rollback handed off to a symlinked previous daemon binary")
		}
	})

	t.Run("rollback_rejects_self_referencing_previous_bundle", func(t *testing.T) {
		root, executable := installRoot(t, "lib-new")
		writeMarker(t, root, "lib-new", "lib-new")
		stop := newStopSignal()
		manager := New(testOptions(executable, &fakeAdmission{}, &fakeStager{}, stop.stop))

		manager.ConnectionFailed(errors.New("rejected"), transport.FailureIncompatible)
		if stop.fired() || manager.Handoff() != nil {
			t.Fatal("rollback handed off to the currently running bundle (self-loop)")
		}
		if _, err := os.Stat(filepath.Join(root, upgradePendingFile)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("corrupt self-referencing marker was not removed: %v", err)
		}
	})

	t.Run("kill_installer_group_handles_unstarted_command_without_panic", func(t *testing.T) {
		defer func() {
			if r := recover(); r != nil {
				t.Fatalf("killInstallerGroup panicked on unstarted command: %v", r)
			}
		}()
		killInstallerGroup(nil)
		killInstallerGroup(&exec.Cmd{})
	})
}

func TestHardeningCooldownTargetAbandonsInFlightUpgradeAndSanitizesEnv(t *testing.T) {
	t.Run("cooldown_target_abandons_superseded_in_flight_upgrade", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("POSIX handoff and directory sync are not used by Windows upgrades")
		}
		root, executable := installRoot(t, "lib-old")
		writeFile(t, filepath.Join(root, upgradeFailedFile),
			`{"app_sha256":"`+buildSHA("build-A")+`","failed_at":"`+time.Now().UTC().Format(time.RFC3339)+`"}`+"\n", 0o600)

		prepareStarted := make(chan struct{})
		releasePrepare := make(chan struct{})
		stop := newStopSignal()
		stager := &fakeStager{
			stage: func(_ context.Context, _ StageRequest) error {
				close(prepareStarted)
				<-releasePrepare
				return nil
			},
			activate: switchingActivate(t, root, "lib-new"),
		}
		manager := New(testOptions(executable, &fakeAdmission{}, stager, stop.stop))

		// Start upgrading to build-B while build-A is in rollback cooldown.
		manager.WelcomeAccepted(context.Background(), target("build-B"))
		<-prepareStarted

		// Agent switches target back to build-A (which is in cooldown).
		manager.WelcomeAccepted(context.Background(), target("build-A"))
		close(releasePrepare)

		eventually(t, func() bool {
			manager.mu.Lock()
			defer manager.mu.Unlock()
			return manager.phase == phaseIdle
		})
		if n := stager.activations(); n != 0 {
			t.Fatalf("superseded build-B activated %d time(s) after Agent switched to cooled-down build-A", n)
		}
		if stop.fired() || manager.Handoff() != nil {
			t.Fatal("superseded build-B triggered handoff after Agent switched to cooled-down build-A")
		}
	})

	t.Run("activate_does_not_inherit_poisoned_ambient_installer_env", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("POSIX installer uses bash")
		}
		t.Setenv("LINGER_COMPUTER_APP_ARCHIVE", "/tmp/poisoned.tar.gz")
		t.Setenv("LINGER_COMPUTER_DEPS_SHA256", "poisoned-deps")
		t.Setenv("LINGER_COMPUTER_DEPS_SIZE", "999999")
		t.Setenv("LINGER_COMPUTER_INSTALL_STAGE_ONLY", "poisoned-mode")

		directory := t.TempDir()
		record := filepath.Join(directory, "activate-env")
		installer := `if [ "$LINGER_COMPUTER_INSTALL_STAGE_ONLY" = "activate" ]; then
  printf 'mode=%s\narchive=%s\ndeps=%s\nsize=%s\n' \
    "$LINGER_COMPUTER_INSTALL_STAGE_ONLY" \
    "${LINGER_COMPUTER_APP_ARCHIVE:-}" \
    "${LINGER_COMPUTER_DEPS_SHA256:-}" \
    "${LINGER_COMPUTER_DEPS_SIZE:-}" > '` + record + `'
fi
`
		request, _ := releaseServer(t, directory, installerArchive(t, installer))
		prepared, err := (ScriptStager{}).Prepare(context.Background(), request)
		if err != nil {
			t.Fatal(err)
		}
		if err := (ScriptStager{}).Activate(context.Background(), prepared); err != nil {
			t.Fatal(err)
		}
		got := readFileString(t, record)
		want := "mode=activate\narchive=\ndeps=\nsize=\n"
		if got != want {
			t.Fatalf("activate env = %q, want %q", got, want)
		}
	})
}
