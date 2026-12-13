package installer

import (
	"archive/tar"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/klauspost/compress/zstd"

	"github.com/simplexai-labs/linger/apps/web-installer/internal/audit"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/manifest"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/mirror"
)

func makeTestKeypair(t *testing.T) (string, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})), priv
}

func makeTarZstBytes(t *testing.T, files map[string]string) ([]byte, string) {
	t.Helper()
	tmp := filepath.Join(t.TempDir(), "bundle.tar.zst")
	f, err := os.Create(tmp)
	if err != nil {
		t.Fatal(err)
	}
	enc, err := zstd.NewWriter(f)
	if err != nil {
		t.Fatal(err)
	}
	tw := tar.NewWriter(enc)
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
	if err := enc.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(tmp)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(raw)
	return raw, hex.EncodeToString(sum[:])
}

func signManifest(priv ed25519.PrivateKey, raw []byte) []byte {
	return []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv, raw)) + "\n")
}

func TestAtomicSwapRollbackPreservesExistingInstall(t *testing.T) {
	tmp := t.TempDir()
	installDir := filepath.Join(tmp, "LingerX")
	if err := os.MkdirAll(installDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(installDir, "marker.txt"), []byte("existing-v0.5.0"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Non-existent stageDir triggers rename failure after moving existing aside;
	// atomicSwapDir MUST restore the existing installation cleanly.
	err := atomicSwapDir(filepath.Join(tmp, "missing-stage"), installDir, "test1")
	if err == nil {
		t.Fatal("expected atomicSwapDir to fail for missing stageDir")
	}
	got, readErr := os.ReadFile(filepath.Join(installDir, "marker.txt"))
	if readErr != nil || string(got) != "existing-v0.5.0" {
		t.Fatalf("existing install was not restored intact: %q (err=%v)", string(got), readErr)
	}
}

func TestAntiDowngradeRejectsOlderManifestAndPreservesExisting(t *testing.T) {
	pubPEM, priv := makeTestKeypair(t)
	bundle, bundleSHA := makeTarZstBytes(t, map[string]string{"lingerx": "v0.4.0"})

	doc := manifest.ManifestV2{
		Schema:  2,
		Version: "0.4.0",
		Packages: map[string]manifest.PackageV2{
			"linux-x64": {
				File:   "LingerX-0.4.0-linux-x64.tar.zst",
				SHA256: bundleSHA,
				Size:   int64(len(bundle)),
			},
		},
	}
	rawManifest, _ := json.MarshalIndent(doc, "", "  ")
	sig := signManifest(priv, rawManifest)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/latest/download/manifest.json":
			_, _ = w.Write(rawManifest)
		case "/latest/download/manifest.json.sig":
			_, _ = w.Write(sig)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	tmp := t.TempDir()
	installDir := filepath.Join(tmp, "lingerx")
	if err := os.MkdirAll(installDir, 0o755); err != nil {
		t.Fatal(err)
	}
	existingReceipt := Receipt{
		Schema:  ReceiptSchema,
		Version: "0.5.0",
		Mode:    manifest.ModeSimple,
		Target:  "linux-x64",
	}
	recBytes, _ := json.Marshal(existingReceipt)
	if err := os.WriteFile(filepath.Join(installDir, ReceiptFilename), recBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(installDir, "lingerx"), []byte("v0.5.0"), 0o755); err != nil {
		t.Fatal(err)
	}

	auditPath := filepath.Join(tmp, "audit.json")
	_, err := Run(context.Background(), Options{
		ManifestURL:   srv.URL + "/latest/download/manifest.json",
		Target:        "linux-x64",
		InstallDir:    installDir,
		LingerHome:    filepath.Join(tmp, ".lingerx"),
		AuditFile:     auditPath,
		PublicKeyPEM:  pubPEM,
		AutoApprove:   true,
		SkipShortcuts: true,
		AllowLoopback: true,
		DisableProbe:  true,
	})
	if !errors.Is(err, ErrDowngradeRejected) {
		t.Fatalf("expected ErrDowngradeRejected, got %v", err)
	}
	got, _ := os.ReadFile(filepath.Join(installDir, "lingerx"))
	if string(got) != "v0.5.0" {
		t.Fatalf("existing v0.5.0 binary was altered: %q", string(got))
	}
}

func TestDryRunAndUserCancelNeverDownloadPayloads(t *testing.T) {
	pubPEM, priv := makeTestKeypair(t)
	bundle, bundleSHA := makeTarZstBytes(t, map[string]string{"lingerx": "v0.5.0"})
	payloadFetched := false

	doc := manifest.ManifestV2{
		Schema:  2,
		Version: "0.5.0",
		Packages: map[string]manifest.PackageV2{
			"linux-x64": {
				File:   "LingerX-0.5.0-linux-x64.tar.zst",
				SHA256: bundleSHA,
				Size:   int64(len(bundle)),
			},
		},
	}
	rawManifest, _ := json.MarshalIndent(doc, "", "  ")
	sig := signManifest(priv, rawManifest)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/latest/download/manifest.json":
			_, _ = w.Write(rawManifest)
		case "/latest/download/manifest.json.sig":
			_, _ = w.Write(sig)
		default:
			payloadFetched = true
			_, _ = w.Write(bundle)
		}
	}))
	defer srv.Close()

	tmp := t.TempDir()
	installDir := filepath.Join(tmp, "lingerx")
	var capturedPlan audit.NetworkPlan
	res, err := Run(context.Background(), Options{
		ManifestURL:   srv.URL + "/latest/download/manifest.json",
		Target:        "linux-x64",
		MirrorMode:    mirror.ModeGlobal,
		InstallDir:    installDir,
		LingerHome:    filepath.Join(tmp, ".lingerx"),
		AuditFile:     filepath.Join(tmp, "audit.json"),
		PublicKeyPEM:  pubPEM,
		DryRun:        true,
		SkipShortcuts: true,
		AllowLoopback: true,
		DisableProbe:  true,
		OnPlan:        func(p audit.NetworkPlan) { capturedPlan = p },
	})
	if err != nil {
		t.Fatalf("dry-run failed: %v", err)
	}
	if !res.DryRun || !capturedPlan.Ed25519Verified || len(capturedPlan.Components) != 1 {
		t.Fatalf("unexpected dry-run result: %+v", res)
	}
	if payloadFetched {
		t.Fatal("dry-run must never download component payloads")
	}

	// User declining confirmation must also download nothing.
	_, err = Run(context.Background(), Options{
		ManifestURL:   srv.URL + "/latest/download/manifest.json",
		Target:        "linux-x64",
		InstallDir:    installDir,
		LingerHome:    filepath.Join(tmp, ".lingerx"),
		AuditFile:     filepath.Join(tmp, "audit-cancel.json"),
		PublicKeyPEM:  pubPEM,
		AutoApprove:   false,
		Confirm:       func(audit.NetworkPlan) (bool, error) { return false, nil },
		SkipShortcuts: true,
		AllowLoopback: true,
		DisableProbe:  true,
	})
	if !errors.Is(err, ErrCancelled) {
		t.Fatalf("expected ErrCancelled, got %v", err)
	}
	if payloadFetched {
		t.Fatal("declined installation must never download component payloads")
	}
}
