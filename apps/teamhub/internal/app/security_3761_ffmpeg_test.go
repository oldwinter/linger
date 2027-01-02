package app

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
)

func dirTreeTotalBytes(root string) int64 {
	entries, err := os.ReadDir(root)
	if err != nil {
		return 0
	}
	var total int64
	for _, entry := range entries {
		if entry.IsDir() {
			total += dirTreeTotalBytes(filepath.Join(root, entry.Name()))
			continue
		}
		if info, statErr := entry.Info(); statErr == nil {
			total += info.Size()
		}
	}
	return total
}

func TestSecurity3761P1_5FFmpegDecompressionBombBoundedDiskAndCleanup(t *testing.T) {
	// Not parallel because we isolate TMPDIR to measure exact on-disk peak bytes.
	ffmpegPath, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Fatalf("real ffmpeg binary is required for P1-5 decompression bomb test: %v", err)
	}

	// Build a tiny real compressed silent FLAC/OGG file whose decoded 16kHz mono s16le PCM is 3.84 MB (120s).
	srcDir := t.TempDir()
	bombPath := filepath.Join(srcDir, "bomb.flac")
	genCmd := voicemedia.NewCommandContext(
		t.Context(), ffmpegPath,
		"-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono",
		"-t", "120",
		"-c:a", "flac", "-compression_level", "12",
		bombPath,
	)
	if out, genErr := genCmd.CombinedOutput(); genErr != nil {
		t.Fatalf("generate silent compressed flac bomb: %v: %s", genErr, strings.TrimSpace(string(out)))
	}
	bombBytes, err := os.ReadFile(bombPath)
	if err != nil {
		t.Fatal(err)
	}
	if len(bombBytes) == 0 || len(bombBytes) > 128<<10 {
		t.Fatalf("unexpected compressed bomb size: %d bytes (expected compact compressed silence)", len(bombBytes))
	}

	// Isolate TMPDIR so every temp file written by decodeAudioReaderToPCMFile is measured accurately.
	isolatedTmp := t.TempDir()
	t.Setenv("TMPDIR", isolatedTmp)

	const maxPCMBytes int64 = 65_536
	var peakBytes atomic.Int64
	stopMonitor := make(chan struct{})
	monitorDone := make(chan struct{})
	go func() {
		defer close(monitorDone)
		ticker := time.NewTicker(time.Millisecond)
		defer ticker.Stop()
		for {
			cur := dirTreeTotalBytes(isolatedTmp)
			for {
				prev := peakBytes.Load()
				if cur <= prev || peakBytes.CompareAndSwap(prev, cur) {
					break
				}
			}
			select {
			case <-stopMonitor:
				return
			case <-ticker.C:
			}
		}
	}()

	decoded, decErr := decodeAudioReaderToPCMFile(
		t.Context(),
		bytes.NewReader(bombBytes),
		"audio/flac",
		"bomb.flac",
		"",
		1<<20,
		maxPCMBytes,
	)
	close(stopMonitor)
	<-monitorDone
	if decoded != nil {
		decoded.Close()
	}
	if !errors.Is(decErr, errRetainedAudioTruncated) {
		t.Fatalf("P1-5 VIOLATION: decompression bomb returned %v, want errRetainedAudioTruncated", decErr)
	}

	// Total bytes on disk (including the compact compressed input file + output PCM) MUST stay strictly bounded!
	maxAllowedPeak := int64(len(bombBytes)) + maxPCMBytes + (64 << 10)
	if gotPeak := peakBytes.Load(); gotPeak > maxAllowedPeak {
		t.Fatalf("P1-5 VIOLATION: peak temp disk usage %d bytes exceeded cap %d bytes (bomb expanded on disk!)", gotPeak, maxAllowedPeak)
	}

	entries, err := os.ReadDir(isolatedTmp)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("P1-5 VIOLATION: leaked %d temp entries after bomb rejection: %+v", len(entries), entries)
	}

	// Positive sanity check: a small 1s FLAC (32,000 bytes decoded PCM <= 65,536) decodes cleanly!
	smallPath := filepath.Join(srcDir, "small.flac")
	smallCmd := voicemedia.NewCommandContext(
		t.Context(), ffmpegPath,
		"-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono",
		"-t", "1",
		"-c:a", "flac",
		smallPath,
	)
	if out, genErr := smallCmd.CombinedOutput(); genErr != nil {
		t.Fatalf("generate small flac: %v: %s", genErr, strings.TrimSpace(string(out)))
	}
	smallBytes, err := os.ReadFile(smallPath)
	if err != nil {
		t.Fatal(err)
	}
	okPCM, okErr := decodeAudioReaderToPCMFile(
		t.Context(),
		bytes.NewReader(smallBytes),
		"audio/flac",
		"small.flac",
		"",
		1<<20,
		maxPCMBytes,
	)
	if okErr != nil {
		t.Fatalf("valid small flac failed bounded decode: %v", okErr)
	}
	if okPCM.size != 32_000 {
		okPCM.Close()
		t.Fatalf("unexpected decoded small flac PCM size=%d want 32000", okPCM.size)
	}
	okPCM.Close()
}

func TestSecurity3761P2_4DeletedAudioObjectDownloadMapsTo404Not503(t *testing.T) {
	t.Parallel()

	store, err := artifactstore.NewLocalStore(t.TempDir(), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	obj, err := store.Put(context.Background(), strings.NewReader("RIFF\x24\x00\x00\x00WAVEfmt "))
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Delete(context.Background(), obj.Key); err != nil {
		t.Fatal(err)
	}

	app := &App{artifacts: store}
	content := immutableObjectContent{
		filename:  "recording.wav",
		mediaType: "audio/wav",
		objectKey: obj.Key,
		sha256:    hex.EncodeToString(obj.SHA256[:]),
		sizeBytes: obj.Size,
	}

	recVer := httptest.NewRecorder()
	cVer, _ := gin.CreateTestContext(recVer)
	cVer.Request = httptest.NewRequest(http.MethodGet, "/v0/document-versions/dver_1/content", nil)
	app.writeImmutableObjectContent(cVer, content)
	if recVer.Code != http.StatusNotFound || !strings.Contains(recVer.Body.String(), `"NOT_FOUND"`) {
		t.Fatalf("P2-4 VIOLATION: deleted audio version download got status=%d body=%s, want 404 NOT_FOUND", recVer.Code, recVer.Body.String())
	}

	recLatest := httptest.NewRecorder()
	cLatest, _ := gin.CreateTestContext(recLatest)
	cLatest.Request = httptest.NewRequest(http.MethodGet, "/v0/documents/doc_1/downloads", nil)
	app.writeLatestObjectContent(cLatest, content)
	if recLatest.Code != http.StatusNotFound || !strings.Contains(recLatest.Body.String(), `"NOT_FOUND"`) {
		t.Fatalf("P2-4 VIOLATION: deleted audio latest download got status=%d body=%s, want 404 NOT_FOUND", recLatest.Code, recLatest.Body.String())
	}
}
