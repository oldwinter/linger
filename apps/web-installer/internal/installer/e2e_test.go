package installer

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/web-installer/internal/audit"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/downloader"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/manifest"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/mirror"
)

func makeTarGzBytes(t *testing.T, files map[string]string) ([]byte, string) {
	t.Helper()
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gw)
	for name, body := range files {
		if err := tw.WriteHeader(&tar.Header{
			Name:     name,
			Mode:     0o755,
			Size:     int64(len(body)),
			Typeflag: tar.TypeReg,
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gw.Close(); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(buf.Bytes())
	return buf.Bytes(), hex.EncodeToString(sum[:])
}

func makeZipBytes(t *testing.T, files map[string]string) ([]byte, string) {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(buf.Bytes())
	return buf.Bytes(), hex.EncodeToString(sum[:])
}

// TestE2ESchema3SimpleAndExpertComponentsOverHTTPS exercises the complete
// end-to-end flow over real TLS (mock HTTPS release server):
// signed app-manifest.json + components[] -> Ed25519 verify -> transparent plan
// -> .tar.zst download -> SHA-256 verify -> atomic unpack -> audit JSON log.
func TestE2ESchema3SimpleAndExpertComponentsOverHTTPS(t *testing.T) {
	pubPEM, priv := makeTestKeypair(t)

	coreBytes, coreSHA := makeTarZstBytes(t, map[string]string{
		"LingerX.app/Contents/Info.plist":    "<plist>0.6.0</plist>",
		"LingerX.app/Contents/MacOS/LingerX": "#!/bin/sh\necho LingerX\n",
	})
	voiceBytes, voiceSHA := makeTarZstBytes(t, map[string]string{
		"voice-runtime.bin": "voice-payload-v0.6.0",
	})
	cuaBytes, cuaSHA := makeTarZstBytes(t, map[string]string{
		"cua-driver.bin": "computer-use-payload-v0.6.0",
	})
	webBytes, webSHA := makeTarZstBytes(t, map[string]string{
		"index.html": "<html>LingerX</html>",
	})

	optFalse := false
	optTrue := true

	var rawManifest []byte
	var rawSig []byte

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/channels/stable/app-manifest.json":
			_, _ = w.Write(rawManifest)
		case "/channels/stable/app-manifest.json.sig":
			_, _ = w.Write(rawSig)
		case "/bundles/core/core-darwin-arm64.tar.zst":
			w.Header().Set("Content-Length", strconv.Itoa(len(coreBytes)))
			_, _ = w.Write(coreBytes)
		case "/bundles/voice/voice-darwin-arm64.tar.zst":
			w.Header().Set("Content-Length", strconv.Itoa(len(voiceBytes)))
			_, _ = w.Write(voiceBytes)
		case "/bundles/cua/cua-darwin-arm64.tar.zst":
			w.Header().Set("Content-Length", strconv.Itoa(len(cuaBytes)))
			_, _ = w.Write(cuaBytes)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	doc := manifest.AppManifestV3{
		Schema:      3,
		Channel:     "stable",
		ReleaseID:   "0.6.0-20261213",
		AppVersion:  "0.6.0",
		PublishedAt: "2026-12-13T16:00:00Z",
		Rollout:     manifest.RolloutV3{Percent: 100},
		Compat: manifest.CompatV3{
			MinShellVersion:       "0.5.0",
			MinNativeDepsHash:     "sha256:0123456789abcdef",
			RunnerGatewayProtocol: 1,
			DBSchemaEpoch:         14,
			RollbackSafe:          true,
		},
		Bundles: manifest.BundlesV3{
			Web: manifest.NoarchBundleEntry{
				Arch:             "noarch",
				OriginAppVersion: "0.6.0",
				InputHash:        webSHA,
				Artifact: manifest.ArtifactRef{
					ArtifactID: "web-060",
					Format:     "tar.zst",
					URL:        "bundles/web/web-060.tar.zst",
					SHA256:     webSHA,
					Size:       int64(len(webBytes)),
				},
			},
			Backend: manifest.PlatformBundleEntry{
				Arch:             "per-target",
				OriginAppVersion: "0.6.0",
				InputHash:        coreSHA,
				Targets:          map[string]manifest.ArtifactRef{},
			},
			NodeNativeDeps: manifest.PlatformBundleEntry{
				Arch:             "per-target",
				OriginAppVersion: "0.6.0",
				InputHash:        coreSHA,
				Targets:          map[string]manifest.ArtifactRef{},
			},
		},
		Components: []manifest.ComponentSpec{
			{
				ID:              "core",
				Label:           "LingerX Core (Simple Mode)",
				Mode:            manifest.ModeSimple,
				Required:        true,
				DefaultSelected: &optTrue,
				Targets: map[string]manifest.ComponentTarget{
					"darwin-arm64": {
						URL:       "bundles/core/core-darwin-arm64.tar.zst",
						SizeBytes: int64(len(coreBytes)),
						SHA256:    coreSHA,
						Format:    "tar.zst",
						ExtractTo: ".",
					},
				},
			},
			{
				ID:              "voice",
				Label:           "Local Voice Extension",
				Mode:            manifest.ModeExpert,
				Required:        false,
				DefaultSelected: &optFalse,
				Targets: map[string]manifest.ComponentTarget{
					"darwin-arm64": {
						URL:       "bundles/voice/voice-darwin-arm64.tar.zst",
						SizeBytes: int64(len(voiceBytes)),
						SHA256:    voiceSHA,
						Format:    "tar.zst",
						ExtractTo: "Contents/Resources/extensions/voice",
					},
				},
			},
			{
				ID:              "computer-use",
				Label:           "Computer-Use Toolkit",
				Mode:            manifest.ModeExpert,
				Required:        false,
				DefaultSelected: &optFalse,
				Targets: map[string]manifest.ComponentTarget{
					"darwin-arm64": {
						URL:       "bundles/cua/cua-darwin-arm64.tar.zst",
						SizeBytes: int64(len(cuaBytes)),
						SHA256:    cuaSHA,
						Format:    "tar.zst",
						ExtractTo: "Contents/Resources/extensions/computer-use",
					},
				},
			},
		},
	}
	rawManifest, _ = json.MarshalIndent(doc, "", "  ")
	rawSig = signManifest(priv, rawManifest)

	// Run 1: Simple Mode installs ONLY core.
	tmpSimple := t.TempDir()
	simpleApp := filepath.Join(tmpSimple, "LingerX.app")
	simpleAudit := filepath.Join(tmpSimple, "audit-simple.json")
	dlSimple := &downloader.Client{
		HTTPClient:    srv.Client(),
		AllowLoopback: true,
		RetryRounds:   1,
		RetryDelay:    10 * time.Millisecond,
	}
	resSimple, err := Run(context.Background(), Options{
		InstallerVersion: "0.1.0-test",
		ManifestURL:      srv.URL + "/channels/stable/app-manifest.json",
		Mode:             manifest.ModeSimple,
		MirrorMode:       mirror.ModeGlobal,
		Target:           "darwin-arm64",
		InstallDir:       simpleApp,
		LingerHome:       filepath.Join(tmpSimple, ".lingerx"),
		AuditFile:        simpleAudit,
		PublicKeyPEM:     pubPEM,
		AutoApprove:      true,
		SkipShortcuts:    true,
		AllowLoopback:    true,
		DisableProbe:     true,
		Downloader:       dlSimple,
	})
	if err != nil {
		t.Fatalf("E2E Simple Mode HTTPS install failed: %v", err)
	}
	if resSimple.Version != "0.6.0" || len(resSimple.AuditRecord.Components) != 1 || resSimple.AuditRecord.Components[0].ID != "core" {
		t.Fatalf("expected only core installed in Simple Mode, got %+v", resSimple.AuditRecord.Components)
	}
	if _, err := os.Stat(filepath.Join(simpleApp, "Contents", "MacOS", "LingerX")); err != nil {
		t.Fatalf("expected LingerX.app/Contents/MacOS/LingerX: %v", err)
	}
	if _, err := os.Stat(filepath.Join(simpleApp, "Contents", "Resources", "extensions", "voice")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("Simple Mode must not install optional voice extension")
	}

	// Verify persisted audit JSON.
	rawAudit, err := os.ReadFile(simpleAudit)
	if err != nil {
		t.Fatalf("read audit file: %v", err)
	}
	var parsedAudit audit.Record
	if err := json.Unmarshal(rawAudit, &parsedAudit); err != nil {
		t.Fatalf("unmarshal audit: %v", err)
	}
	if !parsedAudit.Manifest.Ed25519Verified || !parsedAudit.Components[0].SHA256Verified || parsedAudit.Status != "installed" {
		t.Fatalf("unexpected audit verification flags: %+v", parsedAudit)
	}
	if len(parsedAudit.NetworkEvents) < 3 {
		t.Fatalf("expected manifest + signature + component network events, got %d", len(parsedAudit.NetworkEvents))
	}

	// Run 2: Expert Mode installs core + voice + computer-use.
	tmpExpert := t.TempDir()
	expertApp := filepath.Join(tmpExpert, "LingerX.app")
	dlExpert := &downloader.Client{
		HTTPClient:    srv.Client(),
		AllowLoopback: true,
		RetryRounds:   1,
		RetryDelay:    10 * time.Millisecond,
	}
	resExpert, err := Run(context.Background(), Options{
		InstallerVersion: "0.1.0-test",
		ManifestURL:      srv.URL + "/channels/stable/app-manifest.json",
		Mode:             manifest.ModeExpert,
		MirrorMode:       mirror.ModeGlobal,
		Target:           "darwin-arm64",
		InstallDir:       expertApp,
		LingerHome:       filepath.Join(tmpExpert, ".lingerx"),
		AuditFile:        filepath.Join(tmpExpert, "audit-expert.json"),
		PublicKeyPEM:     pubPEM,
		AutoApprove:      true,
		SkipShortcuts:    true,
		AllowLoopback:    true,
		DisableProbe:     true,
		Downloader:       dlExpert,
	})
	if err != nil {
		t.Fatalf("E2E Expert Mode HTTPS install failed: %v", err)
	}
	if len(resExpert.AuditRecord.Components) != 3 {
		t.Fatalf("expected 3 components in Expert Mode, got %d", len(resExpert.AuditRecord.Components))
	}
	if got, err := os.ReadFile(filepath.Join(expertApp, "Contents", "Resources", "extensions", "voice", "voice-runtime.bin")); err != nil || string(got) != "voice-payload-v0.6.0" {
		t.Fatalf("voice extension missing or corrupt: %q (%v)", string(got), err)
	}
	if got, err := os.ReadFile(filepath.Join(expertApp, "Contents", "Resources", "extensions", "computer-use", "cua-driver.bin")); err != nil || string(got) != "computer-use-payload-v0.6.0" {
		t.Fatalf("computer-use extension missing or corrupt: %q (%v)", string(got), err)
	}
}

// TestE2ELegacySchema3WithoutComponents installs a legacy Schema 3 manifest
// (no `components[]` field) containing shell .tar.gz + web/backend/node-native-deps .tar.zst.
func TestE2ELegacySchema3WithoutComponents(t *testing.T) {
	pubPEM, priv := makeTestKeypair(t)

	shellBytes, shellSHA := makeTarGzBytes(t, map[string]string{
		"LingerX-0.5.0-linux-x64/lingerx": "#!/bin/sh\necho shell\n",
	})
	webBytes, webSHA := makeTarZstBytes(t, map[string]string{
		"dist/index.html": "<h1>LingerX Web</h1>",
	})
	backendBytes, backendSHA := makeTarZstBytes(t, map[string]string{
		"teamhub/teamhub": "teamhub-bin",
	})
	depsBytes, depsSHA := makeTarZstBytes(t, map[string]string{
		"node_modules/native.node": "native-module",
	})

	var rawManifest []byte
	var rawSig []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/channels/stable/app-manifest.json":
			_, _ = w.Write(rawManifest)
		case "/channels/stable/app-manifest.json.sig":
			_, _ = w.Write(rawSig)
		case "/shell/LingerX-0.5.0-linux-x64.tar.gz":
			w.Header().Set("Content-Length", strconv.Itoa(len(shellBytes)))
			_, _ = w.Write(shellBytes)
		case "/bundles/web/web-050.tar.zst":
			w.Header().Set("Content-Length", strconv.Itoa(len(webBytes)))
			_, _ = w.Write(webBytes)
		case "/bundles/backend/backend-linux-x64-050.tar.zst":
			w.Header().Set("Content-Length", strconv.Itoa(len(backendBytes)))
			_, _ = w.Write(backendBytes)
		case "/bundles/node-native-deps/deps-linux-x64-050.tar.zst":
			w.Header().Set("Content-Length", strconv.Itoa(len(depsBytes)))
			_, _ = w.Write(depsBytes)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	doc := manifest.AppManifestV3{
		Schema:      3,
		Channel:     "stable",
		ReleaseID:   "0.5.0-20261213",
		AppVersion:  "0.5.0",
		PublishedAt: "2026-12-13T16:00:00Z",
		Rollout:     manifest.RolloutV3{Percent: 100},
		Compat: manifest.CompatV3{
			MinShellVersion:       "0.5.0",
			MinNativeDepsHash:     "sha256:abcdef",
			RunnerGatewayProtocol: 1,
			DBSchemaEpoch:         12,
			RollbackSafe:          true,
		},
		Shell: &manifest.ShellSectionV3{
			Version: "0.5.0",
			Packages: map[string]manifest.ShellPackageV3{
				"linux-x64": {
					File:   "LingerX-0.5.0-linux-x64.tar.gz",
					URL:    srv.URL + "/shell/LingerX-0.5.0-linux-x64.tar.gz",
					SHA256: shellSHA,
					Size:   int64(len(shellBytes)),
				},
			},
		},
		Bundles: manifest.BundlesV3{
			Web: manifest.NoarchBundleEntry{
				Arch:             "noarch",
				OriginAppVersion: "0.5.0",
				InputHash:        webSHA,
				Artifact: manifest.ArtifactRef{
					ArtifactID: "web-050",
					Format:     "tar.zst",
					URL:        "bundles/web/web-050.tar.zst",
					SHA256:     webSHA,
					Size:       int64(len(webBytes)),
				},
			},
			Backend: manifest.PlatformBundleEntry{
				Arch:             "per-target",
				OriginAppVersion: "0.5.0",
				InputHash:        backendSHA,
				Targets: map[string]manifest.ArtifactRef{
					"linux-x64": {
						ArtifactID: "backend-linux-x64-050",
						Format:     "tar.zst",
						URL:        "bundles/backend/backend-linux-x64-050.tar.zst",
						SHA256:     backendSHA,
						Size:       int64(len(backendBytes)),
					},
				},
			},
			NodeNativeDeps: manifest.PlatformBundleEntry{
				Arch:             "per-target",
				OriginAppVersion: "0.5.0",
				InputHash:        depsSHA,
				Targets: map[string]manifest.ArtifactRef{
					"linux-x64": {
						ArtifactID: "deps-linux-x64-050",
						Format:     "tar.zst",
						URL:        "bundles/node-native-deps/deps-linux-x64-050.tar.zst",
						SHA256:     depsSHA,
						Size:       int64(len(depsBytes)),
					},
				},
			},
		},
	}
	rawManifest, _ = json.MarshalIndent(doc, "", "  ")
	rawSig = signManifest(priv, rawManifest)

	tmp := t.TempDir()
	installDir := filepath.Join(tmp, "lingerx")
	res, err := Run(context.Background(), Options{
		ManifestURL:   srv.URL + "/channels/stable/app-manifest.json",
		Mode:          manifest.ModeSimple,
		Target:        "linux-x64",
		InstallDir:    installDir,
		LingerHome:    filepath.Join(tmp, ".lingerx"),
		AuditFile:     filepath.Join(tmp, "audit-legacy-v3.json"),
		PublicKeyPEM:  pubPEM,
		AutoApprove:   true,
		SkipShortcuts: true,
		AllowLoopback: true,
		DisableProbe:  true,
	})
	if err != nil {
		t.Fatalf("legacy Schema 3 E2E install failed: %v", err)
	}
	if len(res.AuditRecord.Components) != 4 {
		t.Fatalf("expected 4 core components installed, got %d", len(res.AuditRecord.Components))
	}
	for _, rel := range []string{
		"lingerx",
		filepath.Join("bundles", "web", "dist", "index.html"),
		filepath.Join("bundles", "backend", "teamhub", "teamhub"),
		filepath.Join("bundles", "node-native-deps", "node_modules", "native.node"),
		ReceiptFilename,
	} {
		if _, err := os.Stat(filepath.Join(installDir, rel)); err != nil {
			t.Errorf("expected installed path %s: %v", rel, err)
		}
	}
}

// TestE2ESchema2WindowsZipMirrorFailoverResumeAndFailedUpgradeRollback verifies:
//  1. Schema 2 portable .zip download truncates mid-transfer on primary mirror,
//     fails over to mirror 2 and resumes with HTTP 206 Partial Content.
//  2. Subsequent upgrade to v0.6.0 with tampered payload SHA-256 fails safely
//     and preserves the working v0.5.0 installation untouched.
func TestE2ESchema2WindowsZipMirrorFailoverResumeAndFailedUpgradeRollback(t *testing.T) {
	pubPEM, priv := makeTestKeypair(t)

	// Make a zip larger than 64 KB so truncation mid-stream is deterministic.
	zipBytes, zipSHA := makeZipBytes(t, map[string]string{
		"LingerX-0.5.0-win32-x64/LingerX.exe":       "MZ-v0.5.0-" + strings.Repeat("X", 90_000),
		"LingerX-0.5.0-win32-x64/resources/ver.txt": "0.5.0",
	})
	cutAt := len(zipBytes) / 2

	// Mirror 2 supports Range resume cleanly.
	var resumed206 atomic.Bool
	mirror2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rng := r.Header.Get("Range")
		if strings.HasPrefix(rng, "bytes=") {
			startStr := strings.TrimSuffix(strings.TrimPrefix(rng, "bytes="), "-")
			start, err := strconv.Atoi(startStr)
			if err == nil && start > 0 && start < len(zipBytes) {
				resumed206.Store(true)
				w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, len(zipBytes)-1, len(zipBytes)))
				w.Header().Set("Content-Length", strconv.Itoa(len(zipBytes)-start))
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(zipBytes[start:])
				return
			}
		}
		w.Header().Set("Content-Length", strconv.Itoa(len(zipBytes)))
		_, _ = w.Write(zipBytes)
	}))
	defer mirror2.Close()

	var rawManifestV5 []byte
	var rawSigV5 []byte
	var rawManifestV6 []byte
	var rawSigV6 []byte

	// Primary server truncates v0.5.0 zip mid-stream, and serves corrupt bytes for v0.6.0.
	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v5/manifest.json":
			_, _ = w.Write(rawManifestV5)
		case "/v5/manifest.json.sig":
			_, _ = w.Write(rawSigV5)
		case "/v5/LingerX-0.5.0-windows-x64-portable.zip":
			// Advertise full Content-Length then close after half to force Range resume on mirror2.
			w.Header().Set("Content-Length", strconv.Itoa(len(zipBytes)))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(zipBytes[:cutAt])
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			if hj, ok := w.(http.Hijacker); ok {
				if conn, _, err := hj.Hijack(); err == nil {
					_ = conn.Close()
				}
			}
		case "/v6/manifest.json":
			_, _ = w.Write(rawManifestV6)
		case "/v6/manifest.json.sig":
			_, _ = w.Write(rawSigV6)
		case "/v6/LingerX-0.6.0-windows-x64-portable.zip":
			bad := bytes.Repeat([]byte("corrupt"), 500)
			w.Header().Set("Content-Length", strconv.Itoa(len(bad)))
			_, _ = w.Write(bad)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer primary.Close()

	docV5 := manifest.ManifestV2{
		Schema:  2,
		Version: "0.5.0",
		Packages: map[string]manifest.PackageV2{
			"win32-x64-archive": {
				File:    "LingerX-0.5.0-windows-x64-portable.zip",
				URL:     primary.URL + "/v5/LingerX-0.5.0-windows-x64-portable.zip",
				Mirrors: []string{mirror2.URL + "/LingerX-0.5.0-windows-x64-portable.zip"},
				SHA256:  zipSHA,
				Size:    int64(len(zipBytes)),
			},
		},
	}
	rawManifestV5, _ = json.MarshalIndent(docV5, "", "  ")
	rawSigV5 = signManifest(priv, rawManifestV5)

	tmp := t.TempDir()
	installDir := filepath.Join(tmp, "Programs", "LingerX")
	auditV5 := filepath.Join(tmp, "audit-v5.json")
	dlV5 := downloader.NewClient(true, nil)
	dlV5.RetryRounds = 1
	dlV5.RetryDelay = 10 * time.Millisecond

	resV5, err := Run(context.Background(), Options{
		ManifestURL:   primary.URL + "/v5/manifest.json",
		Target:        "win32-x64",
		MirrorMode:    mirror.ModeGlobal,
		InstallDir:    installDir,
		LingerHome:    filepath.Join(tmp, ".lingerx"),
		AuditFile:     auditV5,
		PublicKeyPEM:  pubPEM,
		AutoApprove:   true,
		SkipShortcuts: true,
		AllowLoopback: true,
		DisableProbe:  true,
		Downloader:    dlV5,
	})
	if err != nil {
		t.Fatalf("v0.5.0 install with failover+resume failed: %v", err)
	}
	if !resumed206.Load() {
		t.Fatal("expected mirror2 to serve HTTP 206 Partial Content resume")
	}
	if resV5.AuditRecord.Components[0].ResumedBytes <= 0 {
		t.Fatalf("expected audit ResumedBytes > 0, got %+v", resV5.AuditRecord.Components[0])
	}
	verBytes, err := os.ReadFile(filepath.Join(installDir, "resources", "ver.txt"))
	if err != nil || string(verBytes) != "0.5.0" {
		t.Fatalf("expected installed v0.5.0 file, got %q (%v)", string(verBytes), err)
	}

	// Now attempt upgrade to v0.6.0 whose payload fails SHA-256 verification.
	docV6 := manifest.ManifestV2{
		Schema:  2,
		Version: "0.6.0",
		Packages: map[string]manifest.PackageV2{
			"win32-x64-archive": {
				File:   "LingerX-0.6.0-windows-x64-portable.zip",
				URL:    primary.URL + "/v6/LingerX-0.6.0-windows-x64-portable.zip",
				SHA256: strings.Repeat("e", 64),
				Size:   int64(len(bytes.Repeat([]byte("corrupt"), 500))),
			},
		},
	}
	rawManifestV6, _ = json.MarshalIndent(docV6, "", "  ")
	rawSigV6 = signManifest(priv, rawManifestV6)

	dlV6 := downloader.NewClient(true, nil)
	dlV6.RetryRounds = 1
	dlV6.RetryDelay = 10 * time.Millisecond
	_, err = Run(context.Background(), Options{
		ManifestURL:   primary.URL + "/v6/manifest.json",
		Target:        "win32-x64",
		MirrorMode:    mirror.ModeGlobal,
		InstallDir:    installDir,
		LingerHome:    filepath.Join(tmp, ".lingerx"),
		AuditFile:     filepath.Join(tmp, "audit-v6-fail.json"),
		PublicKeyPEM:  pubPEM,
		AutoApprove:   true,
		SkipShortcuts: true,
		AllowLoopback: true,
		DisableProbe:  true,
		Downloader:    dlV6,
	})
	if err == nil {
		t.Fatal("expected corrupt v0.6.0 upgrade to fail SHA-256 verification")
	}

	// Verify v0.5.0 installation and receipt remain completely intact.
	verAfter, err := os.ReadFile(filepath.Join(installDir, "resources", "ver.txt"))
	if err != nil || string(verAfter) != "0.5.0" {
		t.Fatalf("v0.5.0 installation was corrupted by failed v0.6.0 upgrade: %q (%v)", string(verAfter), err)
	}
	recAfter, err := ReadInstalledReceipt(installDir)
	if err != nil || recAfter == nil || recAfter.Version != "0.5.0" {
		t.Fatalf("expected v0.5.0 receipt preserved, got %+v (%v)", recAfter, err)
	}
}
