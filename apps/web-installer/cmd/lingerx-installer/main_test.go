package main

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/klauspost/compress/zstd"

	"github.com/simplexai-labs/linger/apps/web-installer/internal/installer"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/manifest"
)

func TestCLIVersionAndInvalidFlags(t *testing.T) {
	var stdout, stderr bytes.Buffer
	code := runCLI(context.Background(), []string{"--version", "--json"}, strings.NewReader(""), &stdout, &stderr)
	if code != 0 {
		t.Fatalf("expected exit 0, got %d (stderr=%s)", code, stderr.String())
	}
	var payload map[string]any
	if err := json.Unmarshal(stdout.Bytes(), &payload); err != nil {
		t.Fatalf("version json invalid: %v (%s)", err, stdout.String())
	}
	if payload["name"] != "lingerx-installer" {
		t.Fatalf("unexpected version payload: %+v", payload)
	}

	stdout.Reset()
	stderr.Reset()
	code = runCLI(context.Background(), []string{"--mode", "invalid"}, strings.NewReader(""), &stdout, &stderr)
	if code != 2 {
		t.Fatalf("expected exit 2 for invalid mode, got %d", code)
	}
}

func TestCLIDryRunAndFullUnattendedInstallJSON(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, _ := x509.MarshalPKIXPublicKey(pub)
	pubPEM := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})
	tmp := t.TempDir()
	pubPath := filepath.Join(tmp, "pub.pem")
	if err := os.WriteFile(pubPath, pubPEM, 0o600); err != nil {
		t.Fatal(err)
	}

	// Build real .tar.zst archive.
	var zstBuf bytes.Buffer
	enc, _ := zstd.NewWriter(&zstBuf)
	tw := tar.NewWriter(enc)
	body := []byte("#!/bin/sh\necho lingerx\n")
	_ = tw.WriteHeader(&tar.Header{Name: "lingerx", Mode: 0o755, Size: int64(len(body)), Typeflag: tar.TypeReg})
	_, _ = tw.Write(body)
	_ = tw.Close()
	_ = enc.Close()
	archiveBytes := zstBuf.Bytes()
	sum := sha256.Sum256(archiveBytes)
	archiveSHA := hex.EncodeToString(sum[:])

	var rawManifest []byte
	var rawSig []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/latest/download/manifest.json":
			_, _ = w.Write(rawManifest)
		case "/latest/download/manifest.json.sig":
			_, _ = w.Write(rawSig)
		case "/download/v0.5.0/LingerX-0.5.0-linux-x64.tar.zst":
			_, _ = w.Write(archiveBytes)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	doc := manifest.ManifestV2{
		Schema:  2,
		Version: "0.5.0",
		Packages: map[string]manifest.PackageV2{
			"linux-x64": {
				File:   "LingerX-0.5.0-linux-x64.tar.zst",
				SHA256: archiveSHA,
				Size:   int64(len(archiveBytes)),
			},
		},
	}
	rawManifest, _ = json.MarshalIndent(doc, "", "  ")
	rawSig = []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(priv, rawManifest)) + "\n")

	installDir := filepath.Join(tmp, "install")
	auditPath := filepath.Join(tmp, "audit.json")

	// Dry-run JSON.
	var outDry, errDry bytes.Buffer
	code := runCLI(context.Background(), []string{
		"--manifest-url", srv.URL + "/latest/download/manifest.json",
		"--public-key-file", pubPath,
		"--target", "linux-x64",
		"--mode", "simple",
		"--mirror", "global",
		"--install-dir", installDir,
		"--audit-file", auditPath,
		"--allow-loopback-http",
		"--no-mirror-probe",
		"--no-shortcuts",
		"--dry-run",
		"--json",
	}, strings.NewReader(""), &outDry, &errDry)
	if code != 0 {
		t.Fatalf("dry-run CLI failed (%d): %s %s", code, outDry.String(), errDry.String())
	}
	var dryRes installer.Result
	if err := json.Unmarshal(outDry.Bytes(), &dryRes); err != nil {
		t.Fatalf("unmarshal dry-run JSON: %v\n%s", err, outDry.String())
	}
	if !dryRes.DryRun || dryRes.Version != "0.5.0" || !dryRes.Plan.Ed25519Verified {
		t.Fatalf("unexpected dry-run output: %+v", dryRes)
	}

	// Unattended real install JSON.
	var outInstall, errInstall bytes.Buffer
	code = runCLI(context.Background(), []string{
		"--manifest-url", srv.URL + "/latest/download/manifest.json",
		"--public-key-file", pubPath,
		"--target", "linux-x64",
		"--mode", "simple",
		"--mirror", "global",
		"--install-dir", installDir,
		"--audit-file", auditPath,
		"--allow-loopback-http",
		"--no-mirror-probe",
		"--no-shortcuts",
		"--yes",
		"--json",
	}, strings.NewReader(""), &outInstall, &errInstall)
	if code != 0 {
		t.Fatalf("install CLI failed (%d): %s %s", code, outInstall.String(), errInstall.String())
	}
	var instRes installer.Result
	if err := json.Unmarshal(outInstall.Bytes(), &instRes); err != nil {
		t.Fatalf("unmarshal install JSON: %v\n%s", err, outInstall.String())
	}
	if instRes.DryRun || instRes.AuditRecord.Status != "installed" {
		t.Fatalf("unexpected install result: %+v", instRes)
	}
	if _, err := os.Stat(filepath.Join(installDir, "lingerx")); err != nil {
		t.Fatalf("expected installed lingerx binary: %v", err)
	}
	if _, err := os.Stat(auditPath); err != nil {
		t.Fatalf("expected audit file written: %v", err)
	}
}
