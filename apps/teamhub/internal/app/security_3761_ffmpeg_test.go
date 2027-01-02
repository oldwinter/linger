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
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
)

const (
	fakeFFmpegBinEnv       = "LINGER_TEST_FAKE_FFMPEG_BIN"
	fakeFFmpegModeEnv      = "LINGER_TEST_FAKE_FFMPEG_MODE"
	fakeFFmpegStartFileEnv = "LINGER_TEST_FAKE_FFMPEG_STARTFILE"
	fakeFFmpegDoneFileEnv  = "LINGER_TEST_FAKE_FFMPEG_DONEFILE"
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

func startPeakDiskMonitor(root string) func() int64 {
	var peakBytes atomic.Int64
	stopMonitor := make(chan struct{})
	monitorDone := make(chan struct{})
	go func() {
		defer close(monitorDone)
		ticker := time.NewTicker(time.Millisecond)
		defer ticker.Stop()
		for {
			cur := dirTreeTotalBytes(root)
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
	return func() int64 {
		close(stopMonitor)
		<-monitorDone
		return peakBytes.Load()
	}
}

func isolateTempDir(t *testing.T, dir string) {
	t.Helper()
	t.Setenv("TMPDIR", dir)
	if runtime.GOOS == "windows" {
		t.Setenv("TEMP", dir)
		t.Setenv("TMP", dir)
	}
}

// TestFakeFFmpegHelperProcess is invoked via re-exec by the portable fake
// ffmpeg shim on temp PATH so P1-5 bounded PCM streaming runs on every runner
// even when system ffmpeg is absent.
func TestFakeFFmpegHelperProcess(t *testing.T) {
	mode := os.Getenv(fakeFFmpegModeEnv)
	if mode == "" {
		return
	}

	args := os.Args
	if sep := slices.Index(args, "--"); sep >= 0 {
		args = args[sep+1:]
	}
	hasFormat := false
	for i := 0; i+1 < len(args); i++ {
		if args[i] == "-f" && args[i+1] == "s16le" {
			hasFormat = true
			break
		}
	}
	if !hasFormat || !slices.Contains(args, "pipe:1") {
		_, _ = os.Stderr.WriteString("fake-ffmpeg: expected -f s16le pipe:1 arguments\n")
		os.Exit(2)
	}

	_, _ = os.Stderr.WriteString("fake-ffmpeg: starting deterministic pcm stream\n")
	if startFile := os.Getenv(fakeFFmpegStartFileEnv); startFile != "" {
		if err := os.WriteFile(startFile, []byte(strconv.Itoa(os.Getpid())), 0o600); err != nil {
			_, _ = os.Stderr.WriteString("fake-ffmpeg: write startfile failed\n")
			os.Exit(3)
		}
	}

	switch mode {
	case "bomb":
		const totalBytes = 4 << 20 // 4 MiB decompression bomb stream
		chunk := bytes.Repeat([]byte{0x5A, 0xA5}, 8<<10)
		for written := 0; written < totalBytes; written += len(chunk) {
			n := min(len(chunk), totalBytes-written)
			if _, err := os.Stdout.Write(chunk[:n]); err != nil {
				os.Exit(0)
			}
		}
		if doneFile := os.Getenv(fakeFFmpegDoneFileEnv); doneFile != "" {
			_ = os.WriteFile(doneFile, []byte("completed"), 0o600)
		}
		os.Exit(0)
	case "small":
		pcm := bytes.Repeat([]byte{0x01, 0x02}, 16_000) // 32,000 bytes (1s 16kHz mono s16le)
		if _, err := os.Stdout.Write(pcm); err != nil {
			os.Exit(4)
		}
		os.Exit(0)
	default:
		_, _ = os.Stderr.WriteString("fake-ffmpeg: unknown mode\n")
		os.Exit(5)
	}
}

func installFakeFFmpegOnPath(t *testing.T) string {
	t.Helper()
	exePath, err := os.Executable()
	if err != nil {
		t.Fatalf("resolve test executable path: %v", err)
	}
	binDir := t.TempDir()
	t.Setenv(fakeFFmpegBinEnv, exePath)

	var shimPath string
	if runtime.GOOS == "windows" {
		shimPath = filepath.Join(binDir, "ffmpeg.cmd")
		script := "@echo off\r\n\"%" + fakeFFmpegBinEnv + "%\" \"-test.run=^TestFakeFFmpegHelperProcess$\" -- %*\r\n"
		if err := os.WriteFile(shimPath, []byte(script), 0o700); err != nil {
			t.Fatalf("write windows fake ffmpeg shim: %v", err)
		}
	} else {
		shimPath = filepath.Join(binDir, "ffmpeg")
		script := "#!/bin/sh\nexec \"$" + fakeFFmpegBinEnv + "\" '-test.run=^TestFakeFFmpegHelperProcess$' -- \"$@\"\n"
		if err := os.WriteFile(shimPath, []byte(script), 0o700); err != nil {
			t.Fatalf("write unix fake ffmpeg shim: %v", err)
		}
	}

	origPath := os.Getenv("PATH")
	newPath := binDir
	if origPath != "" {
		newPath = binDir + string(os.PathListSeparator) + origPath
	}
	t.Setenv("PATH", newPath)

	resolved, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Fatalf("fake ffmpeg shim not resolved on PATH: %v", err)
	}
	if filepath.Dir(resolved) != binDir {
		t.Fatalf("expected fake ffmpeg in %q, got %q", binDir, resolved)
	}
	return resolved
}

func TestSecurity3761P1_5BoundedFFmpegPCMStreamPortable(t *testing.T) {
	// Not parallel because we isolate PATH and TMPDIR to verify exact on-disk
	// byte ceilings and zero temp-file leakage without requiring host ffmpeg.
	const maxPCMBytes int64 = 65_536

	fakeFFmpegPath := installFakeFFmpegOnPath(t)
	stateDir := t.TempDir()
	directOutDir := t.TempDir()
	isolatedTmp := t.TempDir()

	// 1. Direct voicemedia.DecodeFFmpegBoundedPCMToFile 4 MiB bomb check:
	// peak bytes on disk must stay strictly <= maxPCMBytes (64 KiB).
	directStartFile := filepath.Join(stateDir, "direct.start")
	directDoneFile := filepath.Join(stateDir, "direct.done")
	t.Setenv(fakeFFmpegModeEnv, "bomb")
	t.Setenv(fakeFFmpegStartFileEnv, directStartFile)
	t.Setenv(fakeFFmpegDoneFileEnv, directDoneFile)

	directOutPath := filepath.Join(directOutDir, "direct.pcm")
	stopDirectMonitor := startPeakDiskMonitor(directOutDir)
	directCtx, directCancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer directCancel()

	_, directErr := voicemedia.DecodeFFmpegBoundedPCMToFile(
		directCtx,
		fakeFFmpegPath,
		directOutPath,
		maxPCMBytes,
		10*time.Second,
		"-hide_banner", "-loglevel", "error",
		"-i", "synthetic.flac", "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-f", "s16le",
	)
	directPeak := stopDirectMonitor()
	if !errors.Is(directErr, voicemedia.ErrDecodedPCMExceedsLimit) {
		t.Fatalf("P1-5 VIOLATION: DecodeFFmpegBoundedPCMToFile returned %v, want ErrDecodedPCMExceedsLimit", directErr)
	}
	if _, statErr := os.Stat(directStartFile); statErr != nil {
		t.Fatalf("fake ffmpeg helper did not start or failed argument check: %v", statErr)
	}
	if _, statErr := os.Stat(directDoneFile); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("P1-5 VIOLATION: fake ffmpeg helper finished emitting full 4 MiB instead of being killed on overflow")
	}
	if directPeak > maxPCMBytes {
		t.Fatalf("P1-5 VIOLATION: direct peak bytes written to disk %d exceeded maxPCMBytes %d", directPeak, maxPCMBytes)
	}
	directEntries, err := os.ReadDir(directOutDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(directEntries) != 0 {
		t.Fatalf("P1-5 VIOLATION: leaked %d partial files in directOutDir: %+v", len(directEntries), directEntries)
	}

	// 2. Full decodeAudioReaderToPCMFile PATH-resolved 4 MiB bomb check.
	isolateTempDir(t, isolatedTmp)
	readerStartFile := filepath.Join(stateDir, "reader.start")
	readerDoneFile := filepath.Join(stateDir, "reader.done")
	t.Setenv(fakeFFmpegModeEnv, "bomb")
	t.Setenv(fakeFFmpegStartFileEnv, readerStartFile)
	t.Setenv(fakeFFmpegDoneFileEnv, readerDoneFile)

	fakeCompressed := bytes.Repeat([]byte("fLaC"), 256) // 1 KiB compact compressed payload
	stopReaderMonitor := startPeakDiskMonitor(isolatedTmp)
	readerCtx, readerCancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer readerCancel()

	decoded, decErr := decodeAudioReaderToPCMFile(
		readerCtx,
		bytes.NewReader(fakeCompressed),
		"audio/flac",
		"bomb.flac",
		"",
		1<<20,
		maxPCMBytes,
	)
	readerPeak := stopReaderMonitor()
	if decoded != nil {
		decoded.Close()
	}
	if !errors.Is(decErr, errRetainedAudioTruncated) || !errors.Is(decErr, voicemedia.ErrDecodedPCMExceedsLimit) {
		t.Fatalf("P1-5 VIOLATION: decodeAudioReaderToPCMFile returned %v, want errRetainedAudioTruncated wrapping ErrDecodedPCMExceedsLimit", decErr)
	}
	if _, statErr := os.Stat(readerStartFile); statErr != nil {
		t.Fatalf("fake ffmpeg helper did not run for decodeAudioReaderToPCMFile: %v", statErr)
	}
	if _, statErr := os.Stat(readerDoneFile); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("P1-5 VIOLATION: fake ffmpeg helper was not killed before finishing 4 MiB stream")
	}
	maxAllowedReaderPeak := int64(len(fakeCompressed)) + maxPCMBytes
	if readerPeak > maxAllowedReaderPeak {
		t.Fatalf("P1-5 VIOLATION: decodeAudioReaderToPCMFile peak disk usage %d exceeded cap %d (4 MiB bomb expanded!)", readerPeak, maxAllowedReaderPeak)
	}
	tmpEntries, err := os.ReadDir(isolatedTmp)
	if err != nil {
		t.Fatal(err)
	}
	if len(tmpEntries) != 0 {
		t.Fatalf("P1-5 VIOLATION: leaked %d temp entries after portable bomb rejection: %+v", len(tmpEntries), tmpEntries)
	}

	// 3. Positive sanity check: bounded 32,000-byte PCM stream succeeds and cleans up on Close.
	t.Setenv(fakeFFmpegModeEnv, "small")
	t.Setenv(fakeFFmpegStartFileEnv, "")
	t.Setenv(fakeFFmpegDoneFileEnv, "")
	okPCM, okErr := decodeAudioReaderToPCMFile(
		t.Context(),
		bytes.NewReader(fakeCompressed),
		"audio/flac",
		"small.flac",
		"",
		1<<20,
		maxPCMBytes,
	)
	if okErr != nil {
		t.Fatalf("valid bounded fake-ffmpeg stream failed: %v", okErr)
	}
	if okPCM.size != 32_000 {
		okPCM.Close()
		t.Fatalf("unexpected decoded PCM size=%d want 32000", okPCM.size)
	}
	okPCM.Close()
	tmpEntries, err = os.ReadDir(isolatedTmp)
	if err != nil {
		t.Fatal(err)
	}
	if len(tmpEntries) != 0 {
		t.Fatalf("expected 0 temp entries after Close(), got %d: %+v", len(tmpEntries), tmpEntries)
	}
}

func TestSecurity3761P1_5FFmpegDecompressionBombBoundedDiskAndCleanup(t *testing.T) {
	// Not parallel because we isolate TMPDIR to measure exact on-disk peak bytes.
	ffmpegPath, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skipf("real ffmpeg binary not available in PATH: %v", err)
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
	isolateTempDir(t, isolatedTmp)

	const maxPCMBytes int64 = 65_536
	stopMonitor := startPeakDiskMonitor(isolatedTmp)

	decoded, decErr := decodeAudioReaderToPCMFile(
		t.Context(),
		bytes.NewReader(bombBytes),
		"audio/flac",
		"bomb.flac",
		"",
		1<<20,
		maxPCMBytes,
	)
	gotPeak := stopMonitor()
	if decoded != nil {
		decoded.Close()
	}
	if !errors.Is(decErr, errRetainedAudioTruncated) {
		t.Fatalf("P1-5 VIOLATION: decompression bomb returned %v, want errRetainedAudioTruncated", decErr)
	}

	// Total bytes on disk (including the compact compressed input file + output PCM) MUST stay strictly bounded!
	maxAllowedPeak := int64(len(bombBytes)) + maxPCMBytes + (64 << 10)
	if gotPeak > maxAllowedPeak {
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
