package downloader

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/web-installer/internal/audit"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/manifest"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/mirror"
)

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func TestDownloadVerifiedRangeResume(t *testing.T) {
	payload := bytes.Repeat([]byte("lingerx-resumable-payload-"), 2000) // ~52 KB
	expectedSHA := sha256Hex(payload)
	splitAt := len(payload) / 2

	var rangeHeaderSeen atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rng := r.Header.Get("Range")
		if strings.HasPrefix(rng, "bytes=") {
			rangeHeaderSeen.Store(true)
			startStr := strings.TrimSuffix(strings.TrimPrefix(rng, "bytes="), "-")
			start, err := strconv.Atoi(startStr)
			if err != nil || start < 0 || start >= len(payload) {
				w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
				return
			}
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, len(payload)-1, len(payload)))
			w.Header().Set("Content-Length", strconv.Itoa(len(payload)-start))
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(payload[start:])
			return
		}
		w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
		_, _ = w.Write(payload)
	}))
	defer srv.Close()

	dir := t.TempDir()
	dest := filepath.Join(dir, "core.tar.zst")
	part := partFilePath(dest, "core", expectedSHA)
	if err := os.WriteFile(part, payload[:splitAt], 0o600); err != nil {
		t.Fatal(err)
	}

	rec := audit.NewRecorder("test", "linux-x64", manifest.ModeSimple, mirror.ModeAuto, dir)
	client := NewClient(true, rec)
	client.RetryDelay = 10 * time.Millisecond

	res, err := client.DownloadVerified(context.Background(), DownloadRequest{
		ComponentID:    "core",
		CandidateURLs:  []string{srv.URL + "/core.tar.zst"},
		DestPath:       dest,
		ExpectedSize:   int64(len(payload)),
		ExpectedSHA256: expectedSHA,
	})
	if err != nil {
		t.Fatalf("DownloadVerified resume failed: %v", err)
	}
	if !rangeHeaderSeen.Load() {
		t.Fatal("expected HTTP Range header during resume")
	}
	if res.ResumedBytes != int64(splitAt) {
		t.Fatalf("expected ResumedBytes=%d, got %d", splitAt, res.ResumedBytes)
	}
	got, err := os.ReadFile(dest)
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("downloaded file contents mismatch (err=%v)", err)
	}
}

func TestDownloadVerifiedMirrorFailoverAfterTruncationAndCorruption(t *testing.T) {
	payload := bytes.Repeat([]byte("lingerx-failover-chunk-"), 1500)
	expectedSHA := sha256Hex(payload)

	// Mirror 1 returns 503.
	m1 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer m1.Close()

	// Mirror 2 returns corrupted bytes with valid Content-Length.
	corrupt := append([]byte(nil), payload...)
	corrupt[0] ^= 0xff
	m2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Length", strconv.Itoa(len(corrupt)))
		_, _ = w.Write(corrupt)
	}))
	defer m2.Close()

	// Mirror 3 serves the authentic payload.
	m3 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
		_, _ = w.Write(payload)
	}))
	defer m3.Close()

	var failovers []FailoverEvent
	client := NewClient(true, nil)
	client.RetryDelay = 10 * time.Millisecond
	client.OnFailover = func(ev FailoverEvent) {
		failovers = append(failovers, ev)
	}

	dest := filepath.Join(t.TempDir(), "core.tar.zst")
	res, err := client.DownloadVerified(context.Background(), DownloadRequest{
		ComponentID: "core",
		CandidateURLs: []string{
			m1.URL + "/core.tar.zst",
			m2.URL + "/core.tar.zst",
			m3.URL + "/core.tar.zst",
		},
		DestPath:       dest,
		ExpectedSize:   int64(len(payload)),
		ExpectedSHA256: expectedSHA,
	})
	if err != nil {
		t.Fatalf("expected failover to m3 to succeed, got: %v", err)
	}
	if res.FinalURL != m3.URL+"/core.tar.zst" {
		t.Fatalf("expected FinalURL=%s, got %s", m3.URL+"/core.tar.zst", res.FinalURL)
	}
	if len(failovers) != 2 {
		t.Fatalf("expected 2 failover events, got %d: %+v", len(failovers), failovers)
	}
	if len(res.Attempts) != 3 || res.Attempts[1].Status != "sha256_mismatch" || res.Attempts[2].Status != "verified" {
		t.Fatalf("unexpected attempts log: %+v", res.Attempts)
	}
}

func TestDownloadVerifiedRejectsCorruptPayloadWithoutLeavingArtifacts(t *testing.T) {
	payload := []byte("authentic-content-for-hash")
	corrupt := []byte("tampered!-content-for-hash")
	expectedSHA := sha256Hex(payload)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Length", strconv.Itoa(len(corrupt)))
		_, _ = w.Write(corrupt)
	}))
	defer srv.Close()

	dir := t.TempDir()
	dest := filepath.Join(dir, "pkg.tar.zst")
	client := NewClient(true, nil)
	client.RetryRounds = 1
	client.RetryDelay = 5 * time.Millisecond

	_, err := client.DownloadVerified(context.Background(), DownloadRequest{
		ComponentID:    "pkg",
		CandidateURLs:  []string{srv.URL + "/pkg.tar.zst"},
		DestPath:       dest,
		ExpectedSize:   int64(len(payload)),
		ExpectedSHA256: expectedSHA,
	})
	var intErr *IntegrityError
	if !errors.As(err, &intErr) {
		t.Fatalf("expected IntegrityError, got %v", err)
	}
	if _, statErr := os.Stat(dest); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("corrupt destination file should not exist")
	}
	part := partFilePath(dest, "pkg", expectedSHA)
	if _, statErr := os.Stat(part); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("corrupt .part file should be removed after mismatch")
	}
}

func TestValidateRedirectGuards(t *testing.T) {
	httpsPublic, _ := url.Parse("https://github.com/oldwinter/linger/releases/latest")
	httpPublic, _ := url.Parse("http://github.com/oldwinter/linger/releases/latest")
	httpsLocal, _ := url.Parse("https://127.0.0.1/secret")
	httpsIMDS, _ := url.Parse("https://169.254.169.254/latest/meta-data/")
	httpsCDN, _ := url.Parse("https://objects.githubusercontent.com/file.tar.zst")

	if err := validateRedirect(httpsPublic, httpPublic, false); err == nil {
		t.Error("expected HTTPS->HTTP downgrade to be rejected")
	}
	if err := validateRedirect(httpsPublic, httpsLocal, false); err == nil {
		t.Error("expected public->loopback redirect to be rejected")
	}
	if err := validateRedirect(httpsPublic, httpsIMDS, false); err == nil {
		t.Error("expected public->IMDS redirect to be rejected")
	}
	if err := validateRedirect(httpsPublic, httpsCDN, false); err != nil {
		t.Errorf("expected public HTTPS->CDN HTTPS redirect to pass, got %v", err)
	}
	for _, raw := range []string{
		"https://[64:ff9b::7f00:1]/secret",
		"https://[64:ff9b:1::1]/secret",
		"https://[2002:7f00:1::]/secret",
		"https://[2001::1]/secret",
		"https://[fec0::1]/secret",
		"https://[::ffff:0:127.0.0.1]/secret",
		"https://255.255.255.255/secret",
		"https://metadata.google.internal/computeMetadata/v1/",
		"https://metadata.goog/computeMetadata/v1/",
		"https://instance-data/latest/meta-data/",
	} {
		target, err := url.Parse(raw)
		if err != nil {
			t.Fatalf("parse %q: %v", raw, err)
		}
		if err := validateRedirect(httpsPublic, target, false); err == nil {
			t.Errorf("expected redirect to %q to be rejected", raw)
		}
	}
}
