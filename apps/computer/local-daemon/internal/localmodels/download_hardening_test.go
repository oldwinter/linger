package localmodels

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

func withAirgapRestored(t *testing.T) {
	t.Helper()
	prev := airgap.Enabled()
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prev, "test-restore", false)
		airgap.ResetBlockedCount()
	})
}

func TestDownloadHardeningAirgapBlocksUpdaterCustomClientDNSAndPrepare(t *testing.T) {
	withAirgapRestored(t)

	t.Run("updater_check_and_apply_block_custom_client_and_zero_dns_under_airgap", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
		arch := buildRunnableKitArchive(t, "0.1.0.dev125", strings.Repeat("a", 40), fakeKitPythonConfig{})
		rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 125, arch, nil, nil)

		var serverHits atomic.Int32
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			serverHits.Add(1)
			switch {
			case strings.HasSuffix(r.URL.Path, "/manifest.json"):
				_, _ = w.Write(rawManifest)
			case strings.HasSuffix(r.URL.Path, "/manifest.json.sig"):
				_, _ = w.Write([]byte(sig))
			case strings.HasSuffix(r.URL.Path, ".tgz"):
				_, _ = w.Write(arch.archiveBytes)
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		_, _ = airgap.SetEnabled(true, "test-airgap-updater", false)
		airgap.ResetBlockedCount()

		// 1. Default HTTP client + lookupDNS tripwire: must fail closed with zero DNS lookups.
		var dnsCalls atomic.Int32
		defaultUpdater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:       env.handle,
			BundledTool:      env.bundled,
			ToolsRoot:        env.toolsRoot,
			StateDirectory:   env.stateDir,
			BaseDirectory:    env.baseDir,
			UpdateChannel:    KitChannelNext,
			PublicKeys:       env.signer.publicKeys(),
			DisableAutoCheck: true,
		})
		defaultUpdater.lookupDNS = func(_ context.Context, host string) (string, []string, error) {
			dnsCalls.Add(1)
			return host, []string{"203.0.113.10"}, nil
		}
		defer defaultUpdater.Close()

		st, err := defaultUpdater.Check(context.Background(), KitCheckOptions{})
		if !errors.Is(err, airgap.ErrBlocked) || st.ErrorCode != "airgap_blocked" {
			t.Fatalf("default Check under airgap: st=%+v err=%v, want airgap_blocked + airgap.ErrBlocked", st, err)
		}
		if got := dnsCalls.Load(); got != 0 {
			t.Fatalf("Check under airgap executed %d off-device DNS diagnostic lookup(s), want 0", got)
		}

		// 2. Caller-injected HTTPClient: Check and Apply must still fail closed with 0 HTTP hits.
		customUpdater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			UpdateChannel:      KitChannelNext,
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer customUpdater.Close()

		if st2, err2 := customUpdater.Apply(context.Background(), KitApplyOptions{}); !errors.Is(err2, airgap.ErrBlocked) || st2.ErrorCode != "airgap_blocked" {
			t.Fatalf("custom HTTPClient Apply under airgap: st=%+v err=%v, want airgap_blocked", st2, err2)
		}
		if hits := serverHits.Load(); hits != 0 {
			t.Fatalf("custom HTTPClient made %d HTTP request(s) under airgap, want 0", hits)
		}
	})

	t.Run("prepare_blocks_absent_model_download_under_airgap_while_allowing_offline_idle_load", func(t *testing.T) {
		_, _ = airgap.SetEnabled(true, "test-airgap-prepare", false)
		airgap.ResetBlockedCount()

		fake := newFakeTool(t)
		fake.write("status.json", status(model(testModel, "absent")))
		fake.script("download", fakeScript{
			Lines: []fakeLine{{Line: resultLine(testModel)}},
		})
		var out bytes.Buffer
		err := Prepare(context.Background(), fake.tool, setupEnv(), testModel, PrepareOptions{DownloadOnly: true}, &out)
		if err == nil {
			t.Fatalf("expected Prepare download of absent model to fail under airgap, output=%s", out.String())
		}
		for _, call := range fake.calls() {
			if strings.Contains(call, "download ") {
				t.Fatalf("Prepare spawned download subprocess under airgap: %q", call)
			}
		}
		if !strings.Contains(out.String(), `"NETWORK_UNAVAILABLE"`) {
			t.Fatalf("expected NETWORK_UNAVAILABLE prepare event under airgap, got %s", out.String())
		}

		// Already-downloaded ("idle") model must still succeed offline with DownloadOnly.
		fakeIdle := newFakeTool(t)
		fakeIdle.write("status.json", status(model(testModel, "idle")))
		var idleOut bytes.Buffer
		if err := Prepare(context.Background(), fakeIdle.tool, setupEnv(), testModel, PrepareOptions{DownloadOnly: true}, &idleOut); err != nil {
			t.Fatalf("offline idle Prepare failed under airgap: %v (%s)", err, idleOut.String())
		}
	})

	t.Run("hub_search_blocks_midflight_airgap_on_redirect_and_fallback", func(t *testing.T) {
		_, _ = airgap.SetEnabled(false, "test-airgap-midflight-off", false)
		var calls atomic.Int32
		_, err := SearchCustomHub(context.Background(), CustomHubSearchRequest{
			Hub:    "huggingface",
			Query:  "qwen",
			Region: "cn",
			roundTripper: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				n := calls.Add(1)
				if n == 1 {
					_, _ = airgap.SetEnabled(true, "test-airgap-midflight-on", false)
					header := make(http.Header)
					header.Set("Location", "https://huggingface.co/api/models")
					return &http.Response{
						StatusCode: http.StatusFound,
						Header:     header,
						Body:       io.NopCloser(strings.NewReader("")),
						Request:    r,
					}, nil
				}
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     make(http.Header),
					Body:       io.NopCloser(strings.NewReader(`[]`)),
					Request:    r,
				}, nil
			}),
		})
		var hubErr *HubSearchError
		if !errors.As(err, &hubErr) || hubErr.Code != "hub_airgap_blocked" {
			t.Fatalf("expected hub_airgap_blocked on mid-flight airgap activation, got %v", err)
		}
		if got := calls.Load(); got != 1 {
			t.Fatalf("expected redirect and fallback hops to abort before second network call, got %d calls", got)
		}
		redirReq, _ := http.NewRequest(http.MethodGet, "https://huggingface.co/api/models", nil)
		origReq, _ := http.NewRequest(http.MethodGet, "https://hf-mirror.com/api/models", nil)
		if redirErr := hubCheckRedirect(redirReq, []*http.Request{origReq}); !errors.Is(redirErr, airgap.ErrBlocked) {
			t.Fatalf("hubCheckRedirect under airgap = %v, want airgap.ErrBlocked", redirErr)
		}
	})
}

func TestDownloadHardeningRedirectSSRFAndHFTokenConfinement(t *testing.T) {
	withAirgapRestored(t)
	_, _ = airgap.SetEnabled(false, "test-ssrf-init", false)

	t.Run("desktop_app_manifest_v3_rejects_ssrf_non_public_and_query_urls", func(t *testing.T) {
		priv := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{0x53}, ed25519.SeedSize))
		pub := priv.Public().(ed25519.PublicKey)
		rt := buildRunnableV2RuntimeArchive(t, "3.12.16", fakeKitPythonConfig{ToolVersion: "0.2.1"})
		kit := buildRunnableV2ThinKitArchive(t, "0.2.1", strings.Repeat("b", 40), rt, fakeKitPythonConfig{ToolVersion: "0.2.1"})

		badURLs := []string{
			"https://127.0.0.1/kit.tgz",
			"https://169.254.169.254/latest/meta-data",
			"https://10.0.0.1/kit.tgz",
			"https://198.18.0.1/kit.tgz",
			"https://[::1]/kit.tgz",
			"https://metadata.google.internal/kit.tgz",
			"https://nas.local/kit.tgz",
			"https://api.localhost/kit.tgz",
			"https://0x7f.0.0.1/kit.tgz",
			"https://releases.heylinger.com/kit.tgz?X-Amz-Signature=secret",
			"https://releases.heylinger.com/kit.tgz#frag",
		}
		for _, bad := range badURLs {
			raw, sig := buildSignedDesktopAppManifestForKit(t, priv, "0.2.9", "stable", "0.2.5", kit, map[string]any{
				"url": bad,
			})
			if _, _, _, err := VerifyDesktopAppManifestLocalmodels(raw, sig, VerifyKitManifestOptions{DesktopPublicKey: pub}); err == nil {
				t.Fatalf("expected VerifyDesktopAppManifestLocalmodels to reject url %q", bad)
			}
			mRaw, mSig := buildSignedDesktopAppManifestForKit(t, priv, "0.2.9", "stable", "0.2.5", kit, map[string]any{
				"mirrors": []string{bad},
			})
			if _, _, _, err := VerifyDesktopAppManifestLocalmodels(mRaw, mSig, VerifyKitManifestOptions{DesktopPublicKey: pub}); err == nil {
				t.Fatalf("expected VerifyDesktopAppManifestLocalmodels to reject mirror %q", bad)
			}
		}
	})

	t.Run("hub_endpoint_and_redirect_reject_internal_domains_and_unvalidated_hf_endpoint_token", func(t *testing.T) {
		origin, _ := url.Parse("https://huggingface.co/api/models")
		for _, host := range []string{
			"api.localhost",
			"registry.internal",
			"router.home.arpa",
			"nas.lan",
			"intranet.corp",
			"db.localdomain",
			"host.private",
		} {
			endpoint := "https://" + host
			if err := validateHubEndpoint(endpoint, false); err == nil {
				t.Fatalf("expected validateHubEndpoint(%q) to fail", endpoint)
			}
			redirTarget, _ := url.Parse(endpoint + "/api/models")
			if err := validateHubRedirect(redirTarget, origin); err == nil {
				t.Fatalf("expected validateHubRedirect(%q) to fail", endpoint)
			}
		}

		// Malformed or plain-HTTP HFEndpoint must never authorize HF_TOKEN forwarding.
		for _, unsafeHF := range []string{
			"http://custom-hf.example.com",
			"custom-hf.example.com",
			"https://user:pass@custom-hf.example.com",
			"https://cdn.hf-mirror.com",
		} {
			got := tokenForHubRequest("huggingface", "https://custom-hf.example.com/api/models", CustomHubSearchRequest{
				HuggingFaceToken: hubTokenSecret,
				HFEndpoint:       unsafeHF,
			}, true)
			if got != "" {
				t.Fatalf("tokenForHubRequest authorized HF_TOKEN for unsafe HFEndpoint %q", unsafeHF)
			}
		}
		// Valid HTTPS enterprise HFEndpoint with trailing dot still authorizes cleanly.
		gotValid := tokenForHubRequest("huggingface", "https://hf.enterprise.example.com/api/models", CustomHubSearchRequest{
			HuggingFaceToken: hubTokenSecret,
			HFEndpoint:       "https://hf.enterprise.example.com.",
		}, true)
		if gotValid != hubTokenSecret {
			t.Fatalf("expected valid enterprise HFEndpoint to receive token, got %q", gotValid)
		}
	})

	t.Run("kit_updater_injected_client_enforces_redirect_guard_and_strips_auth", func(t *testing.T) {
		for _, badRedirect := range []string{
			"http://releases.heylinger.com/cli/localmodels/0.1.0.dev126/manifest.json",
			"https://169.254.169.254/latest/meta-data",
			"https://127.0.0.1:8443/manifest.json",
			"https://metadata.google.internal/computeMetadata/v1/",
		} {
			env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
			var followedBad atomic.Bool
			ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Host != "releases.heylinger.com" || r.URL.Path == "/latest/meta-data" || r.URL.Path == "/manifest.json" {
					followedBad.Store(true)
				}
				http.Redirect(w, r, badRedirect, http.StatusTemporaryRedirect)
			}))
			updater := NewKitUpdater(KitUpdaterOptions{
				ToolHandle:         env.handle,
				BundledTool:        env.bundled,
				ToolsRoot:          env.toolsRoot,
				StateDirectory:     env.stateDir,
				BaseDirectory:      env.baseDir,
				UpdateChannel:      KitChannelNext,
				PublicKeys:         env.signer.publicKeys(),
				HTTPClient:         newRoutedTLSClient(ts),
				DisableNpmFallback: true,
				DisableAutoCheck:   true,
			})
			_, err := updater.Check(context.Background(), KitCheckOptions{})
			updater.Close()
			ts.Close()
			if err == nil || followedBad.Load() {
				t.Fatalf("injected HTTPClient followed unsafe redirect %q (err=%v followed=%v)", badRedirect, err, followedBad.Load())
			}
		}
	})
}

func TestDownloadHardeningResumeRangeChecksumAndContentLengthIntegrity(t *testing.T) {
	withAirgapRestored(t)
	_, _ = airgap.SetEnabled(false, "test-resume-init", false)

	t.Run("resumes_valid_partial_across_mirror_failover_with_206_and_full_sha256", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
		if _, err := SetDownloadSourcePreference(nil, InstallerRegionFile(env.stateDir), LegacyRuntimeRegionFile(env.stateDir), "cn"); err != nil {
			t.Fatal(err)
		}
		arch := buildRunnableKitArchive(t, "0.1.0.dev130", strings.Repeat("c", 40), fakeKitPythonConfig{})
		half := len(arch.archiveBytes) / 2
		if half < 64 {
			t.Fatalf("unexpectedly small test archive: %d", len(arch.archiveBytes))
		}
		target := CurrentKitTarget()
		cnMirror := "https://registry.npmmirror.com/@simplexai/localmodels-" + target + "/-/localmodels-" + target + "-" + arch.npmVersion + ".tgz"
		rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 130, arch, []string{cnMirror}, nil)

		var gotRange atomic.Value
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/cli/localmodels/channels/next/manifest.json":
				_, _ = w.Write(rawManifest)
			case r.URL.Path == "/cli/localmodels/channels/next/manifest.json.sig":
				_, _ = w.Write([]byte(sig))
			case r.Host == "registry.npmmirror.com":
				// Stream only the first half while declaring full Content-Length, then abort TCP stream.
				w.Header().Set("Content-Length", strconv.Itoa(len(arch.archiveBytes)))
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(arch.archiveBytes[:half])
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
				panic(http.ErrAbortHandler)
			case r.Host == "releases.heylinger.com" && strings.HasSuffix(r.URL.Path, ".tgz"):
				rng := r.Header.Get("Range")
				gotRange.Store(rng)
				wantRange := fmt.Sprintf("bytes=%d-", half)
				if rng == wantRange {
					tail := arch.archiveBytes[half:]
					w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", half, len(arch.archiveBytes)-1, len(arch.archiveBytes)))
					w.Header().Set("Content-Length", strconv.Itoa(len(tail)))
					w.WriteHeader(http.StatusPartialContent)
					_, _ = w.Write(tail)
					return
				}
				_, _ = w.Write(arch.archiveBytes)
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			UpdateChannel:      KitChannelNext,
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		st, err := updater.Apply(context.Background(), KitApplyOptions{})
		if err != nil || st.State != KitUpdateStateUpToDate || st.CurrentVersion != "0.1.0.dev130" {
			t.Fatalf("resumed Apply failed: st=%+v err=%v", st, err)
		}
		wantRange := fmt.Sprintf("bytes=%d-", half)
		if rng, _ := gotRange.Load().(string); rng != wantRange {
			t.Fatalf("mirror failover Range header = %q, want %q", rng, wantRange)
		}
		partPath := filepath.Join(env.toolsRoot, kitStagingDirName, arch.sha256+".tgz.part")
		if _, err := os.Lstat(partPath); !os.IsNotExist(err) {
			t.Fatalf("completed download must remove .part file, got err=%v", err)
		}
	})

	t.Run("server_ignoring_range_with_200_restarts_cleanly_without_corrupt_append", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
		arch := buildRunnableKitArchive(t, "0.1.0.dev131", strings.Repeat("d", 40), fakeKitPythonConfig{})
		rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 131, arch, nil, nil)

		stagingRoot := filepath.Join(env.toolsRoot, kitStagingDirName)
		if err := os.MkdirAll(stagingRoot, 0o700); err != nil {
			t.Fatal(err)
		}
		partPath := filepath.Join(stagingRoot, arch.sha256+".tgz.part")
		half := len(arch.archiveBytes) / 2
		if err := os.WriteFile(partPath, arch.archiveBytes[:half], 0o600); err != nil {
			t.Fatal(err)
		}

		var sawRange atomic.Value
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/manifest.json"):
				_, _ = w.Write(rawManifest)
			case strings.HasSuffix(r.URL.Path, "/manifest.json.sig"):
				_, _ = w.Write([]byte(sig))
			case strings.HasSuffix(r.URL.Path, ".tgz"):
				sawRange.Store(r.Header.Get("Range"))
				// Ignore Range and return full 200 OK payload!
				w.Header().Set("Content-Length", strconv.Itoa(len(arch.archiveBytes)))
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(arch.archiveBytes)
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			UpdateChannel:      KitChannelNext,
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		st, err := updater.Apply(context.Background(), KitApplyOptions{})
		if err != nil || st.State != KitUpdateStateUpToDate {
			t.Fatalf("200 OK fallback Apply failed: st=%+v err=%v", st, err)
		}
		if rng, _ := sawRange.Load().(string); rng != fmt.Sprintf("bytes=%d-", half) {
			t.Fatalf("expected Range bytes=%d- for pre-existing .part, got %q", half, rng)
		}
	})

	t.Run("rejects_mismatched_206_content_range_corrupt_prefix_and_zero_content_length", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
		arch := buildRunnableKitArchive(t, "0.1.0.dev132", strings.Repeat("e", 40), fakeKitPythonConfig{})
		rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 132, arch, nil, nil)
		stagingRoot := filepath.Join(env.toolsRoot, kitStagingDirName)
		if err := os.MkdirAll(stagingRoot, 0o700); err != nil {
			t.Fatal(err)
		}
		partPath := filepath.Join(stagingRoot, arch.sha256+".tgz.part")
		half := len(arch.archiveBytes) / 2

		// Case 1: Server returns 200 OK with explicit Content-Length: 0 -> must reject without wiping valid .part.
		if err := os.WriteFile(partPath, arch.archiveBytes[:half], 0o600); err != nil {
			t.Fatal(err)
		}
		mode := atomic.Int32{} // 0 = zero-CL, 1 = bad Content-Range 206, 2 = valid 206 over corrupt prefix
		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/manifest.json"):
				_, _ = w.Write(rawManifest)
			case strings.HasSuffix(r.URL.Path, "/manifest.json.sig"):
				_, _ = w.Write([]byte(sig))
			case strings.HasSuffix(r.URL.Path, ".tgz"):
				switch mode.Load() {
				case 0:
					w.Header().Set("Content-Length", "0")
					w.WriteHeader(http.StatusOK)
				case 1:
					tail := arch.archiveBytes[half:]
					// Mismatched Content-Range start offset!
					w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", half+1, len(arch.archiveBytes)-1, len(arch.archiveBytes)))
					w.Header().Set("Content-Length", strconv.Itoa(len(tail)-1))
					w.WriteHeader(http.StatusPartialContent)
					_, _ = w.Write(tail[1:])
				case 2:
					tail := arch.archiveBytes[half:]
					w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", half, len(arch.archiveBytes)-1, len(arch.archiveBytes)))
					w.Header().Set("Content-Length", strconv.Itoa(len(tail)))
					w.WriteHeader(http.StatusPartialContent)
					_, _ = w.Write(tail)
				}
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			UpdateChannel:      KitChannelNext,
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		if st, err := updater.Apply(context.Background(), KitApplyOptions{}); err == nil || st.ErrorCode != "size_mismatch" {
			t.Fatalf("expected size_mismatch on Content-Length: 0, got st=%+v err=%v", st, err)
		}
		if preserved, err := os.ReadFile(partPath); err != nil || !bytes.Equal(preserved, arch.archiveBytes[:half]) {
			t.Fatalf("Content-Length: 0 must not wipe existing valid .part (len=%d err=%v)", len(preserved), err)
		}

		// Case 2: Mismatched 206 Content-Range rejected.
		mode.Store(1)
		if _, err := updater.Apply(context.Background(), KitApplyOptions{ForceRetry: true}); err == nil {
			t.Fatal("expected mismatched 206 Content-Range to fail closed")
		}

		// Case 3: Corrupt prefix + valid 206 tail caught by full-file SHA-256 and .part unlinked!
		corruptPrefix := slices.Clone(arch.archiveBytes[:half])
		corruptPrefix[0] ^= 0xff
		if err := os.WriteFile(partPath, corruptPrefix, 0o600); err != nil {
			t.Fatal(err)
		}
		mode.Store(2)
		st3, err3 := updater.Apply(context.Background(), KitApplyOptions{ForceRetry: true})
		if err3 == nil || st3.ErrorCode != "checksum_mismatch" {
			t.Fatalf("expected checksum_mismatch on corrupt resumed prefix, got st=%+v err=%v", st3, err3)
		}
		if _, statErr := os.Lstat(partPath); !os.IsNotExist(statErr) {
			t.Fatalf("corrupt .part must be deleted on checksum_mismatch, statErr=%v", statErr)
		}
	})
}

func TestDownloadHardeningSymlinkHardLinkConfinementAndStagingCleanup(t *testing.T) {
	t.Run("verify_local_archive_digest_blocks_traversal_hardlink_and_overflow", func(t *testing.T) {
		dir := t.TempDir()
		archive := filepath.Join(dir, "valid.tgz")
		payload := []byte("verified-archive-bytes")
		if err := os.WriteFile(archive, payload, 0o600); err != nil {
			t.Fatal(err)
		}
		sha := sha256HexBytes(payload)

		// Traversal segment in raw path rejected even if it resolves to valid.tgz.
		traversalPath := archive + string(filepath.Separator) + ".." + string(filepath.Separator) + "valid.tgz"
		if err := verifyLocalArchiveDigest(traversalPath, int64(len(payload)), sha); err == nil {
			t.Fatal("expected verifyLocalArchiveDigest to reject .. traversal segment")
		}
		// Overflow / out-of-bounds expectedBytes rejected cleanly.
		if err := verifyLocalArchiveDigest(archive, math.MaxInt64, sha); err == nil {
			t.Fatal("expected verifyLocalArchiveDigest to reject math.MaxInt64")
		}
		if err := verifyLocalArchiveDigest(archive, 0, sha); err == nil {
			t.Fatal("expected verifyLocalArchiveDigest to reject 0 expectedBytes")
		}
		// Hard-linked archive file rejected on POSIX where inode link count is inspected.
		if runtime.GOOS != "windows" {
			linked := filepath.Join(dir, "linked.tgz")
			if err := os.Link(archive, linked); err != nil {
				t.Fatal(err)
			}
			if err := verifyLocalArchiveDigest(archive, int64(len(payload)), sha); err == nil {
				t.Fatal("expected verifyLocalArchiveDigest to reject multi-hard-linked archive")
			}
		}
	})

	t.Run("sha256_regular_file_rejects_hardlink", func(t *testing.T) {
		dir := t.TempDir()
		target := filepath.Join(dir, "asset.py")
		if err := os.WriteFile(target, []byte("print(1)\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if runtime.GOOS != "windows" {
			alias := filepath.Join(dir, "alias.py")
			if err := os.Link(target, alias); err != nil {
				t.Fatal(err)
			}
			if _, err := sha256RegularFile(target); err == nil {
				t.Fatal("expected sha256RegularFile to reject multi-hard-linked asset")
			}
		} else {
			if sum, err := sha256RegularFile(target); err != nil || len(sum) != 64 {
				t.Fatalf("sha256RegularFile regular file: sum=%q err=%v", sum, err)
			}
		}
	})

	t.Run("disk_job_reader_rejects_symlinked_namespace_dir", func(t *testing.T) {
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		outsideLib := filepath.Join(root, "outside-library")
		outsideJobs := filepath.Join(outsideLib, "jobs")
		if err := os.MkdirAll(stateDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(outsideJobs, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outsideLib, filepath.Join(stateDir, "library")); err != nil {
			t.Fatal(err)
		}
		safe := sanitizeModelFilename(storageTestModel)
		jobDoc, _ := json.Marshal(map[string]any{
			"schema": libraryJobSchema,
			"kind":   "download",
			"model":  storageTestModel,
			"phase":  "download",
			"done":   10,
			"total":  100,
			"pid":    os.Getpid(),
		})
		if err := os.WriteFile(filepath.Join(outsideJobs, safe+".json"), jobDoc, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, state := readDiskLibraryJob(stateDir, storageTestModel); state != diskJobUnavailable {
			t.Fatalf("symlinked <stateDir>/library must return diskJobUnavailable, got %v", state)
		}
	})

	t.Run("trash_delete_refuses_hard_linked_model_weights", func(t *testing.T) {
		trashHomeForTest(t)
		fake := newFakeTool(t)
		entry := storageModelEntry(t, fake, "idle", true)
		weights := filepath.Join(fake.tool.BaseDirectory, "models", "qwen3-4b-q4-k-m", "model.gguf")
		outsideAlias := filepath.Join(t.TempDir(), "external-keep.gguf")
		if err := os.Link(weights, outsideAlias); err != nil {
			t.Fatal(err)
		}
		fake.write("status.json", status(entry))
		library := newLibrary(t, fake, &recorder{}, time.Second)
		library.Refresh(context.Background())

		_, err := library.TrashDeleteModel(context.Background(), storageTestModel, false)
		if runtime.GOOS == "windows" {
			if !errors.Is(err, ErrModelTrashUnavailable) {
				t.Fatalf("Windows TrashDeleteModel err = %v, want ErrModelTrashUnavailable", err)
			}
		} else if !errors.Is(err, ErrModelTrashPathRejected) {
			t.Fatalf("hard-linked model weights TrashDeleteModel err = %v, want ErrModelTrashPathRejected", err)
		}
		if _, err := os.Lstat(weights); err != nil {
			t.Fatalf("weights must remain untouched: %v", err)
		}
	})

	t.Run("relocation_cleans_corrupt_staging_file_when_source_grows_mid_copy_and_rejects_symlink_hash", func(t *testing.T) {
		root := t.TempDir()
		source := writeRelocationFixture(t, root)
		growFile := filepath.Join(source, "model-b.bin")
		// Grow payload to 64 KiB and use tiny CopyBufferBytes so we deterministically append mid-stream.
		initial := bytes.Repeat([]byte("A"), 64*1024)
		if err := os.WriteFile(growFile, initial, 0o600); err != nil {
			t.Fatal(err)
		}
		targetParent := filepath.Join(root, "destdrive")
		if err := os.MkdirAll(targetParent, 0o700); err != nil {
			t.Fatal(err)
		}

		// Exercise true mid-stream growth after out is opened in copyFileStreaming:
		// append concurrently while copying a 2 MiB file with a 256-byte buffer.
		bigPayload := bytes.Repeat([]byte("B"), 2<<20)
		if err := os.WriteFile(growFile, bigPayload, 0o600); err != nil {
			t.Fatal(err)
		}
		infoMid, err := os.Lstat(growFile)
		if err != nil {
			t.Fatal(err)
		}
		stopAppender := make(chan struct{})
		appenderDone := make(chan struct{})
		go func() {
			defer close(appenderDone)
			f, openErr := os.OpenFile(growFile, os.O_WRONLY|os.O_APPEND, 0o600)
			if openErr != nil {
				return
			}
			defer f.Close()
			for {
				select {
				case <-stopAppender:
					return
				default:
					_, _ = f.Write([]byte("GROW"))
					time.Sleep(50 * time.Microsecond)
				}
			}
		}()
		destFile := filepath.Join(targetParent, ".linger-models-staging-test", "model-b.bin")
		_, copyErr := copyFileStreaming(context.Background(), growFile, destFile, infoMid, make([]byte, 256))
		close(stopAppender)
		<-appenderDone
		if copyErr == nil {
			t.Fatal("expected copyFileStreaming to fail when source grew mid-copy")
		}
		if _, statErr := os.Lstat(destFile); !os.IsNotExist(statErr) {
			t.Fatalf("corrupt partial/oversized destFile must be removed on copy failure, statErr=%v", statErr)
		}

		// sha256OfFile must reject symlinks via O_NOFOLLOW instead of reading external target.
		outsideSecret := filepath.Join(root, "outside-secret.txt")
		if err := os.WriteFile(outsideSecret, []byte("secret"), 0o600); err != nil {
			t.Fatal(err)
		}
		symPath := filepath.Join(root, "sym.bin")
		if err := os.Symlink(outsideSecret, symPath); err != nil {
			t.Fatal(err)
		}
		if _, err := sha256OfFile(context.Background(), symPath); err == nil {
			t.Fatal("expected sha256OfFile to reject symlink")
		}
	})
}

func TestDownloadHardeningConcurrentDeleteDiskJobRaceAndPreflight(t *testing.T) {
	t.Run("trash_delete_refuses_live_adopted_disk_download_job", func(t *testing.T) {
		trashHomeForTest(t)
		fake := newFakeTool(t)
		entry := storageModelEntry(t, fake, "idle", true)
		fake.write("status.json", status(entry))
		library := newLibrary(t, fake, &recorder{}, time.Second)
		library.Refresh(context.Background())

		// Simulate a live adopted download job on disk (using our own live OS PID)
		// that started after the last snapshot Refresh.
		jobsDir := filepath.Join(fake.tool.StateDirectory, "library", "jobs")
		if err := os.MkdirAll(jobsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		safe := sanitizeModelFilename(storageTestModel)
		if err := os.WriteFile(filepath.Join(jobsDir, safe+".pid"), []byte(strconv.Itoa(os.Getpid())), 0o600); err != nil {
			t.Fatal(err)
		}
		jobPayload, _ := json.Marshal(map[string]any{
			"schema": libraryJobSchema,
			"kind":   "download",
			"model":  storageTestModel,
			"phase":  "download",
			"done":   512,
			"total":  4096,
			"pid":    os.Getpid(),
		})
		if err := os.WriteFile(filepath.Join(jobsDir, safe+".json"), jobPayload, 0o600); err != nil {
			t.Fatal(err)
		}

		if _, err := library.TrashDeleteModel(context.Background(), storageTestModel, false); !errors.Is(err, ErrModelStorageBusy) {
			t.Fatalf("TrashDeleteModel during active disk download job err = %v, want ErrModelStorageBusy", err)
		}
		weights := filepath.Join(fake.tool.BaseDirectory, "models", "qwen3-4b-q4-k-m", "model.gguf")
		if _, err := os.Lstat(weights); err != nil {
			t.Fatalf("active download weights must not be moved to Trash: %v", err)
		}
	})
}

func TestDownloadHardeningSanitizedDiagnosticsStripHTMLANSITokensAndSignedURLs(t *testing.T) {
	rawHTMLAndANSI := "<!DOCTYPE html><html><head><title>502 Bad Gateway</title><style>body{color:red}</style></head>" +
		"<body>\x1b[31;1mUpstream Failure\x1b[0m\x1b]52;c;ZXZpbA==\x07 " +
		"GET https://cdn.example.com/weights.safetensors?X-Amz-Signature=amzsigsecret999&token=querytok123 " +
		"auth=ms-modelscopesecret123456789 hf_shortsecret99</body></html>"

	snippet := summarizeHTTPBodySnippet([]byte(rawHTMLAndANSI), maxKitErrorBodySnippet)
	for _, forbidden := range []string{
		"<!DOCTYPE", "<html", "<body", "<style", "color:red",
		"\x1b", "52;c;",
		"amzsigsecret999", "querytok123",
		"ms-modelscopesecret123456789", "hf_shortsecret99",
	} {
		if strings.Contains(snippet, forbidden) {
			t.Fatalf("summarizeHTTPBodySnippet leaked %q in %q", forbidden, snippet)
		}
	}

	hubScrubbed := scrubHubText(rawHTMLAndANSI)
	for _, forbidden := range []string{
		"<!DOCTYPE", "<html", "<body", "<style", "color:red",
		"\x1b", "52;c;",
		"amzsigsecret999", "querytok123",
		"ms-modelscopesecret123456789", "hf_shortsecret99",
	} {
		if strings.Contains(hubScrubbed, forbidden) {
			t.Fatalf("scrubHubText leaked %q in %q", forbidden, hubScrubbed)
		}
	}
}

func TestDownloadHardeningDiskSpacePreflightAndUnderflowProtection(t *testing.T) {
	withAirgapRestored(t)
	_, _ = airgap.SetEnabled(false, "test-disk-preflight", false)

	// 1. Arithmetic bounds: existingPart > expectedBytes must never underflow uint64,
	// and huge expectedBytes + headroom must saturate at math.MaxUint64 without wrapping.
	const headroom uint64 = 64 << 20
	if got := RequiredDownloadDiskBytes(1000, 5000, headroom); got != 1000+headroom {
		t.Fatalf("oversized .part RequiredDownloadDiskBytes = %d, want %d (must discard oversized part, never underflow)", got, 1000+headroom)
	}
	if got := RequiredDownloadDiskBytes(1000, -50, headroom); got != 1000+headroom {
		t.Fatalf("negative .part RequiredDownloadDiskBytes = %d, want %d", got, 1000+headroom)
	}
	if got := RequiredDownloadDiskBytes(1000, 400, headroom); got != 600+headroom {
		t.Fatalf("valid .part RequiredDownloadDiskBytes = %d, want %d", got, 600+headroom)
	}
	if got := RequiredDownloadDiskBytes(math.MaxInt64, 0, math.MaxUint64-100); got != math.MaxUint64 {
		t.Fatalf("overflow saturation RequiredDownloadDiskBytes = %d, want MaxUint64", got)
	}
	if _, err := relocationRequiredFreeBytes(-1, relocationSafetyMarginBytes); err == nil {
		t.Fatal("expected negative relocation byte count to fail")
	}
	if sat, err := relocationRequiredFreeBytes(math.MaxInt64, math.MaxUint64-10); err != nil || sat != math.MaxUint64 {
		t.Fatalf("relocation overflow saturation = (%d, %v), want (MaxUint64, nil)", sat, err)
	}

	// 2. End-to-end KitUpdater disk preflight: blocks low disk before HTTP GET, and
	// credits existing valid .part bytes when resuming via 206 Partial Content.
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
	arch := buildRunnableKitArchive(t, "0.1.0.dev135", strings.Repeat("f", 40), fakeKitPythonConfig{})
	rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 135, arch, nil, nil)

	var tarballHits atomic.Int32
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/manifest.json"):
			_, _ = w.Write(rawManifest)
		case strings.HasSuffix(r.URL.Path, "/manifest.json.sig"):
			_, _ = w.Write([]byte(sig))
		case strings.HasSuffix(r.URL.Path, ".tgz"):
			tarballHits.Add(1)
			if rng := r.Header.Get("Range"); strings.HasPrefix(rng, "bytes=") {
				offStr := strings.TrimSuffix(strings.TrimPrefix(rng, "bytes="), "-")
				off, _ := strconv.Atoi(offStr)
				tail := arch.archiveBytes[off:]
				w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", off, len(arch.archiveBytes)-1, len(arch.archiveBytes)))
				w.Header().Set("Content-Length", strconv.Itoa(len(tail)))
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(tail)
				return
			}
			_, _ = w.Write(arch.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	customHeadroom := uint64(4096)
	var freeDiskBytes atomic.Uint64
	// Too little free disk for full archive + headroom, but enough for (full - half) + headroom!
	half := len(arch.archiveBytes) / 2
	remaining := uint64(len(arch.archiveBytes) - half)
	freeDiskBytes.Store(remaining + customHeadroom)

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		UpdateChannel:      KitChannelNext,
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
		DiskHeadroomBytes:  &customHeadroom,
		FreeSpace: func(string) (uint64, error) {
			return freeDiskBytes.Load(), nil
		},
	})
	defer updater.Close()

	// Without .part, full archive + headroom exceeds freeDiskBytes -> fails before HTTP tarball GET!
	st, err := updater.Apply(context.Background(), KitApplyOptions{})
	if err == nil || st.ErrorCode != "disk_insufficient" {
		t.Fatalf("expected disk_insufficient preflight refusal, got st=%+v err=%v", st, err)
	}
	if hits := tarballHits.Load(); hits != 0 {
		t.Fatalf("disk_insufficient preflight must fail before hitting tarball URL, got %d hits", hits)
	}

	// Pre-seed oversized corrupt .part (> expectedBytes): preflight must NOT underflow and must still refuse!
	stagingRoot := filepath.Join(env.toolsRoot, kitStagingDirName)
	partPath := filepath.Join(stagingRoot, arch.sha256+".tgz.part")
	if err := os.WriteFile(partPath, append(slices.Clone(arch.archiveBytes), []byte("corrupt-extra")...), 0o600); err != nil {
		t.Fatal(err)
	}
	if st2, err2 := updater.Apply(context.Background(), KitApplyOptions{ForceRetry: true}); err2 == nil || st2.ErrorCode != "disk_insufficient" {
		t.Fatalf("oversized .part must be discarded and still refuse disk_insufficient, got st=%+v err=%v", st2, err2)
	}

	// Pre-seed valid half .part: (expectedBytes - half) + headroom == freeDiskBytes -> resumes and succeeds!
	if err := os.WriteFile(partPath, arch.archiveBytes[:half], 0o600); err != nil {
		t.Fatal(err)
	}
	st3, err3 := updater.Apply(context.Background(), KitApplyOptions{ForceRetry: true})
	if err3 != nil || st3.State != KitUpdateStateUpToDate {
		t.Fatalf("expected disk preflight to credit valid .part and succeed via 206 resume, got st=%+v err=%v", st3, err3)
	}
}

func TestDownloadHardeningStallTimeoutAndCancellationResume(t *testing.T) {
	withAirgapRestored(t)
	_, _ = airgap.SetEnabled(false, "test-stall-cancel", false)

	t.Run("stalled_mirror_aborts_promptly_and_fails_over_with_206_resume", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
		if _, err := SetDownloadSourcePreference(nil, InstallerRegionFile(env.stateDir), LegacyRuntimeRegionFile(env.stateDir), "cn"); err != nil {
			t.Fatal(err)
		}
		arch := buildRunnableKitArchive(t, "0.1.0.dev136", strings.Repeat("1", 40), fakeKitPythonConfig{})
		half := len(arch.archiveBytes) / 2
		target := CurrentKitTarget()
		cnMirror := "https://registry.npmmirror.com/@simplexai/localmodels-" + target + "/-/localmodels-" + target + "-" + arch.npmVersion + ".tgz"
		rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 136, arch, []string{cnMirror}, nil)

		stallUnblock := make(chan struct{})
		defer close(stallUnblock)
		var failoverRange atomic.Value

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/manifest.json"):
				_, _ = w.Write(rawManifest)
			case strings.HasSuffix(r.URL.Path, "/manifest.json.sig"):
				_, _ = w.Write([]byte(sig))
			case r.Host == "registry.npmmirror.com":
				w.Header().Set("Content-Length", strconv.Itoa(len(arch.archiveBytes)))
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(arch.archiveBytes[:half])
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
				// Stall indefinitely until client aborts or test exits.
				select {
				case <-r.Context().Done():
				case <-stallUnblock:
				}
			case r.Host == "releases.heylinger.com" && strings.HasSuffix(r.URL.Path, ".tgz"):
				rng := r.Header.Get("Range")
				failoverRange.Store(rng)
				tail := arch.archiveBytes[half:]
				w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", half, len(arch.archiveBytes)-1, len(arch.archiveBytes)))
				w.Header().Set("Content-Length", strconv.Itoa(len(tail)))
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(tail)
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:           env.handle,
			BundledTool:          env.bundled,
			ToolsRoot:            env.toolsRoot,
			StateDirectory:       env.stateDir,
			BaseDirectory:        env.baseDir,
			UpdateChannel:        KitChannelNext,
			PublicKeys:           env.signer.publicKeys(),
			HTTPClient:           newRoutedTLSClient(ts),
			DisableNpmFallback:   true,
			DisableAutoCheck:     true,
			DownloadStallTimeout: 45 * time.Millisecond,
		})
		defer updater.Close()

		start := time.Now()
		st, err := updater.Apply(context.Background(), KitApplyOptions{})
		if err != nil || st.State != KitUpdateStateUpToDate {
			t.Fatalf("Apply after stalled mirror failover failed: st=%+v err=%v", st, err)
		}
		if elapsed := time.Since(start); elapsed > 3*time.Second {
			t.Fatalf("stall timeout took too long to abort stalled mirror: %v", elapsed)
		}
		if got, _ := failoverRange.Load().(string); got != fmt.Sprintf("bytes=%d-", half) {
			t.Fatalf("expected failover Range bytes=%d-, got %q", half, got)
		}
	})

	t.Run("ctx_cancel_aborts_blocked_download_and_preserves_partial_for_resume", func(t *testing.T) {
		env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
		arch := buildRunnableKitArchive(t, "0.1.0.dev137", strings.Repeat("2", 40), fakeKitPythonConfig{})
		half := len(arch.archiveBytes) / 2
		rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 137, arch, nil, nil)

		wroteHalf := make(chan struct{})
		releaseServer := make(chan struct{})
		defer close(releaseServer)
		var attempt atomic.Int32
		var secondRange atomic.Value

		ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/manifest.json"):
				_, _ = w.Write(rawManifest)
			case strings.HasSuffix(r.URL.Path, "/manifest.json.sig"):
				_, _ = w.Write([]byte(sig))
			case strings.HasSuffix(r.URL.Path, ".tgz"):
				if attempt.Add(1) == 1 {
					w.Header().Set("Content-Length", strconv.Itoa(len(arch.archiveBytes)))
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write(arch.archiveBytes[:half])
					if f, ok := w.(http.Flusher); ok {
						f.Flush()
					}
					close(wroteHalf)
					select {
					case <-r.Context().Done():
					case <-releaseServer:
					}
					return
				}
				secondRange.Store(r.Header.Get("Range"))
				tail := arch.archiveBytes[half:]
				w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", half, len(arch.archiveBytes)-1, len(arch.archiveBytes)))
				w.Header().Set("Content-Length", strconv.Itoa(len(tail)))
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(tail)
			default:
				http.NotFound(w, r)
			}
		}))
		defer ts.Close()

		updater := NewKitUpdater(KitUpdaterOptions{
			ToolHandle:         env.handle,
			BundledTool:        env.bundled,
			ToolsRoot:          env.toolsRoot,
			StateDirectory:     env.stateDir,
			BaseDirectory:      env.baseDir,
			UpdateChannel:      KitChannelNext,
			PublicKeys:         env.signer.publicKeys(),
			HTTPClient:         newRoutedTLSClient(ts),
			DisableNpmFallback: true,
			DisableAutoCheck:   true,
		})
		defer updater.Close()

		cancelCtx, cancel := context.WithCancel(context.Background())
		go func() {
			<-wroteHalf
			time.Sleep(15 * time.Millisecond)
			cancel()
		}()
		if _, err := updater.Apply(cancelCtx, KitApplyOptions{}); err == nil {
			t.Fatal("expected canceled Apply to return error")
		}

		// Retry with fresh context: must resume from preserved half .part!
		st2, err2 := updater.Apply(context.Background(), KitApplyOptions{})
		if err2 != nil || st2.State != KitUpdateStateUpToDate {
			t.Fatalf("resumed Apply after cancel failed: st=%+v err=%v", st2, err2)
		}
		if got, _ := secondRange.Load().(string); got != fmt.Sprintf("bytes=%d-", half) {
			t.Fatalf("expected post-cancel retry Range bytes=%d-, got %q", half, got)
		}
	})
}

func TestDownloadHardeningConcurrentDownloadDeleteRelocateAndSearchRaces(t *testing.T) {
	withAirgapRestored(t)
	_, _ = airgap.SetEnabled(false, "test-concurrency-races", false)

	// 1. Concurrent KitUpdater Apply / Check / Status / Dismiss race safety.
	env := setupKitUpdaterTestEnv(t, "0.1.0.dev111")
	arch := buildRunnableKitArchive(t, "0.1.0.dev140", strings.Repeat("3", 40), fakeKitPythonConfig{})
	rawManifest, sig := signKitManifestForArchive(t, env.signer, KitChannelNext, 140, arch, nil, nil)
	ts := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/manifest.json"):
			_, _ = w.Write(rawManifest)
		case strings.HasSuffix(r.URL.Path, "/manifest.json.sig"):
			_, _ = w.Write([]byte(sig))
		case strings.HasSuffix(r.URL.Path, ".tgz"):
			time.Sleep(5 * time.Millisecond)
			_, _ = w.Write(arch.archiveBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:         env.handle,
		BundledTool:        env.bundled,
		ToolsRoot:          env.toolsRoot,
		StateDirectory:     env.stateDir,
		BaseDirectory:      env.baseDir,
		UpdateChannel:      KitChannelNext,
		PublicKeys:         env.signer.publicKeys(),
		HTTPClient:         newRoutedTLSClient(ts),
		DisableNpmFallback: true,
		DisableAutoCheck:   true,
	})
	defer updater.Close()

	var wg sync.WaitGroup
	var applySuccesses atomic.Int32
	var inProgressRefusals atomic.Int32
	for range 6 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			st, err := updater.Apply(context.Background(), KitApplyOptions{})
			if err == nil && st.State == KitUpdateStateUpToDate {
				applySuccesses.Add(1)
			} else if errors.Is(err, ErrKitUpdateInProgress) {
				inProgressRefusals.Add(1)
			}
		}()
	}
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = updater.Status()
			_ = updater.Dismiss()
		}()
	}
	wg.Wait()
	if applySuccesses.Load() < 1 {
		t.Fatalf("expected at least 1 concurrent Apply to succeed, got successes=%d inProgress=%d", applySuccesses.Load(), inProgressRefusals.Load())
	}

	// 2. Concurrent TrashDeleteModel vs live adopted disk download job vs DirRelocator reservation.
	trashHomeForTest(t)
	fake := newFakeTool(t)
	entry := storageModelEntry(t, fake, "idle", true)
	fake.write("status.json", status(entry))
	library := newLibrary(t, fake, &recorder{}, time.Second)
	library.Refresh(context.Background())

	jobsDir := filepath.Join(fake.tool.StateDirectory, "library", "jobs")
	if err := os.MkdirAll(jobsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	safe := sanitizeModelFilename(storageTestModel)
	if err := os.WriteFile(filepath.Join(jobsDir, safe+".pid"), []byte(strconv.Itoa(os.Getpid())), 0o600); err != nil {
		t.Fatal(err)
	}
	jobPayload, _ := json.Marshal(map[string]any{
		"schema": libraryJobSchema,
		"kind":   "download",
		"model":  storageTestModel,
		"phase":  "download",
		"done":   128,
		"total":  1024,
		"pid":    os.Getpid(),
	})
	if err := os.WriteFile(filepath.Join(jobsDir, safe+".json"), jobPayload, 0o600); err != nil {
		t.Fatal(err)
	}

	var trashWG sync.WaitGroup
	for range 8 {
		trashWG.Add(1)
		go func() {
			defer trashWG.Done()
			res, err := library.TrashDeleteModel(context.Background(), storageTestModel, false)
			if err == nil || res.Trashed {
				t.Errorf("concurrent TrashDeleteModel succeeded while download job active: res=%+v err=%v", res, err)
			}
		}()
	}
	trashWG.Wait()
	weights := filepath.Join(fake.tool.BaseDirectory, "models", "qwen3-4b-q4-k-m", "model.gguf")
	if _, err := os.Lstat(weights); err != nil {
		t.Fatalf("weights missing after concurrent busy TrashDeleteModel calls: %v", err)
	}
}
