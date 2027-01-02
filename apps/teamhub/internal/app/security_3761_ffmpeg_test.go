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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
)

const (
	fakeFFmpegBinEnv       = "LINGER_TEST_FAKE_FFMPEG_BIN"
	fakeFFmpegModeEnv      = "LINGER_TEST_FAKE_FFMPEG_MODE"
	fakeFFmpegStartFileEnv = "LINGER_TEST_FAKE_FFMPEG_STARTFILE"
	fakeFFmpegDoneFileEnv  = "LINGER_TEST_FAKE_FFMPEG_DONEFILE"
	fakeFFmpegArgsFileEnv  = "LINGER_TEST_FAKE_FFMPEG_ARGSFILE"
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
	if argsFile := os.Getenv(fakeFFmpegArgsFileEnv); argsFile != "" {
		if err := os.WriteFile(argsFile, []byte(strings.Join(args, "\n")), 0o600); err != nil {
			_, _ = os.Stderr.WriteString("fake-ffmpeg: write argsfile failed\n")
			os.Exit(3)
		}
	}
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

func TestSecurity3799P1_AFFmpegDemuxerAndProtocolLockoutPortable(t *testing.T) {
	// Always-running portable test (no system ffmpeg required): verifies
	// #EXTM3U/ffconcat/polyglots are rejected BEFORE spawning ffmpeg, and valid
	// containers pass explicit -f <demuxer>, -nostdin, and -protocol_whitelist.
	installFakeFFmpegOnPath(t)
	stateDir := t.TempDir()
	store, err := artifactstore.NewLocalStore(t.TempDir(), 4<<20)
	if err != nil {
		t.Fatal(err)
	}
	app := &App{artifacts: store}

	// 1. Malicious playlist/concat/polyglot payloads MUST fail closed BEFORE spawning ffmpeg!
	rejectedPayloads := map[string][]byte{
		"hls_extm3u":        []byte("#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:1.0,\n/tmp/victim.wav\n#EXT-X-ENDLIST\n"),
		"ffconcat":          []byte("ffconcat version 1.0\nfile '/tmp/victim.wav'\n"),
		"polyglot_id3_hls":  append([]byte("ID3\x03\x00\x00\x00\x00\x00\x00"), []byte("#EXTM3U\n/tmp/victim.wav\n")...),
		"polyglot_ftyp_hls": []byte("\x00\x00\x00\x10ftypM4A \x00\x00\x00\x00#EXTM3U\n/tmp/victim.wav\n"),
		"plain_text":        []byte("this is not audio"),
	}
	for name, payload := range rejectedPayloads {
		startFile := filepath.Join(stateDir, "reject_"+name+".start")
		t.Setenv(fakeFFmpegModeEnv, "small")
		t.Setenv(fakeFFmpegStartFileEnv, startFile)
		t.Setenv(fakeFFmpegArgsFileEnv, "")

		decoded, decErr := decodeAudioReaderToPCMFile(t.Context(), bytes.NewReader(payload), "audio/mp4", name+".m4a", "", 1<<20, 1<<20)
		if decoded != nil {
			decoded.Close()
		}
		if !errors.Is(decErr, meetingworkspace.ErrInvalidInput) || !errors.Is(decErr, voicemedia.ErrUnsupportedAudioContainer) {
			t.Fatalf("decodeAudioReaderToPCMFile(%s) err=%v, want ErrInvalidInput wrapping ErrUnsupportedAudioContainer", name, decErr)
		}
		if _, statErr := os.Stat(startFile); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("P1-A VIOLATION (%s): ffmpeg was spawned for disallowed input on decodeAudioReaderToPCMFile", name)
		}

		obj, putErr := store.Put(t.Context(), bytes.NewReader(payload))
		if putErr != nil {
			t.Fatal(putErr)
		}
		_, sliceErr := app.decodeMeetingAudioSegmentSlice(t.Context(), meetingworkspace.AudioSegmentTrimSlice{
			AudioObjectKey: obj.Key,
			AudioMediaType: "audio/mp4",
			LocalStartMS:   0,
			LocalEndMS:     1000,
		})
		if !errors.Is(sliceErr, meetingworkspace.ErrInvalidInput) || !errors.Is(sliceErr, voicemedia.ErrUnsupportedAudioContainer) {
			t.Fatalf("decodeMeetingAudioSegmentSlice(%s) err=%v, want ErrInvalidInput wrapping ErrUnsupportedAudioContainer", name, sliceErr)
		}
		if _, statErr := os.Stat(startFile); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("P1-A VIOLATION (%s): ffmpeg was spawned for disallowed input on decodeMeetingAudioSegmentSlice", name)
		}
	}

	assertArgPair := func(t *testing.T, args []string, flag, val string) {
		t.Helper()
		idx := slices.Index(args, flag)
		if idx < 0 || idx+1 >= len(args) || args[idx+1] != val {
			t.Fatalf("expected %s %s in ffmpeg args: %v", flag, val, args)
		}
	}

	// 2. Streamable FLAC passes -nostdin, -protocol_whitelist pipe, -f flac, -i pipe:0.
	flacArgsFile := filepath.Join(stateDir, "flac.args")
	t.Setenv(fakeFFmpegModeEnv, "small")
	t.Setenv(fakeFFmpegStartFileEnv, "")
	t.Setenv(fakeFFmpegArgsFileEnv, flacArgsFile)
	pcm, decErr := decodeAudioReaderToPCMFile(t.Context(), bytes.NewReader(bytes.Repeat([]byte("fLaC"), 64)), "audio/flac", "ok.flac", "", 1<<20, 1<<20)
	if decErr != nil {
		t.Fatalf("decodeAudioReaderToPCMFile(flac): %v", decErr)
	}
	pcm.Close()
	flacArgsRaw, err := os.ReadFile(flacArgsFile)
	if err != nil {
		t.Fatal(err)
	}
	flacArgs := strings.Split(strings.TrimSpace(string(flacArgsRaw)), "\n")
	if !slices.Contains(flacArgs, "-nostdin") {
		t.Fatalf("flac missing -nostdin: %v", flacArgs)
	}
	assertArgPair(t, flacArgs, "-protocol_whitelist", "pipe")
	assertArgPair(t, flacArgs, "-f", "flac")
	assertArgPair(t, flacArgs, "-i", "pipe:0")

	// 3. Seekable M4A passes -nostdin, -protocol_whitelist file, -enable_drefs 0, -use_absolute_path 0, -f mov.
	m4aArgsFile := filepath.Join(stateDir, "m4a.args")
	t.Setenv(fakeFFmpegArgsFileEnv, m4aArgsFile)
	m4aObj, err := store.Put(t.Context(), bytes.NewReader([]byte("\x00\x00\x00\x1cftypM4A \x00\x00\x02\x00M4A isomiso2")))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := app.decodeMeetingAudioSegmentSlice(t.Context(), meetingworkspace.AudioSegmentTrimSlice{
		AudioObjectKey: m4aObj.Key,
		AudioMediaType: "audio/mp4",
		LocalStartMS:   0,
		LocalEndMS:     1000,
	}); err != nil {
		t.Fatalf("decodeMeetingAudioSegmentSlice(m4a): %v", err)
	}
	m4aArgsRaw, err := os.ReadFile(m4aArgsFile)
	if err != nil {
		t.Fatal(err)
	}
	m4aArgs := strings.Split(strings.TrimSpace(string(m4aArgsRaw)), "\n")
	if !slices.Contains(m4aArgs, "-nostdin") {
		t.Fatalf("m4a missing -nostdin: %v", m4aArgs)
	}
	assertArgPair(t, m4aArgs, "-protocol_whitelist", "file")
	assertArgPair(t, m4aArgs, "-enable_drefs", "0")
	assertArgPair(t, m4aArgs, "-use_absolute_path", "0")
	assertArgPair(t, m4aArgs, "-f", "mov")
}

func TestSecurity3799P1_ARealFFmpegMeetingDecodeAndSliceHardening(t *testing.T) {
	t.Parallel()
	ffmpegPath, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skipf("real ffmpeg binary not available on PATH: %v", err)
	}

	tmp := t.TempDir()
	store, err := artifactstore.NewLocalStore(t.TempDir(), 16<<20)
	if err != nil {
		t.Fatal(err)
	}
	app := &App{artifacts: store}

	gen := func(name string, extra ...string) []byte {
		t.Helper()
		dst := filepath.Join(tmp, name)
		args := []string{
			"-nostdin", "-hide_banner", "-loglevel", "error", "-y",
			"-f", "lavfi", "-i", "sine=frequency=520:sample_rate=16000:duration=2",
		}
		args = append(args, extra...)
		args = append(args, dst)
		if out, cmdErr := voicemedia.NewCommandContext(t.Context(), ffmpegPath, args...).CombinedOutput(); cmdErr != nil {
			t.Fatalf("generate %s: %v: %s", name, cmdErr, strings.TrimSpace(string(out)))
		}
		raw, readErr := os.ReadFile(dst)
		if readErr != nil {
			t.Fatal(readErr)
		}
		return raw
	}

	// Secret victim local media files in t.TempDir().
	_ = gen("victim.wav", "-c:a", "pcm_s16le")
	victimWAV := filepath.Join(tmp, "victim.wav")
	_ = gen("victim.m3u8", "-c:a", "aac", "-f", "hls", "-hls_time", "1", "-hls_list_size", "0")
	victimM3U8 := filepath.Join(tmp, "victim.m3u8")

	// Spoofed #EXTM3U pointing to victim.wav and victim.m3u8 MUST fail closed on BOTH decode and slice.
	for name, playlist := range map[string]string{
		"extm3u_wav":  "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXTINF:2.0,\n" + victimWAV + "\n#EXT-X-ENDLIST\n",
		"extm3u_m3u8": "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=64000\n" + victimM3U8 + "\n",
	} {
		if decoded, decErr := decodeAudioReaderToPCMFile(t.Context(), strings.NewReader(playlist), "audio/mp4", name+".m4a", "", 1<<20, 1<<20); decErr == nil {
			decoded.Close()
			t.Fatalf("P1-A VIOLATION (%s): spoofed playlist decoded local media via retranscribe path!", name)
		}
		obj, putErr := store.Put(t.Context(), strings.NewReader(playlist))
		if putErr != nil {
			t.Fatal(putErr)
		}
		if pcm, sliceErr := app.decodeMeetingAudioSegmentSlice(t.Context(), meetingworkspace.AudioSegmentTrimSlice{
			AudioObjectKey: obj.Key,
			AudioMediaType: "audio/mp4",
			LocalStartMS:   0,
			LocalEndMS:     1000,
		}); sliceErr == nil || len(pcm) > 0 {
			t.Fatalf("P1-A VIOLATION (%s): spoofed playlist exfiltrated %d PCM bytes via export path!", name, len(pcm))
		}
	}

	// Legitimate formats decode and slice cleanly with real ffmpeg.
	for _, tc := range []struct {
		name      string
		mediaType string
		data      []byte
	}{
		{"wav44k", "audio/wav", gen("legit44k.wav", "-c:a", "pcm_s16le", "-ar", "44100", "-ac", "2")},
		{"flac", "audio/flac", gen("legit.flac", "-c:a", "flac")},
		{"ogg", "audio/ogg", gen("legit.ogg", "-c:a", "libvorbis")},
		{"mp3", "audio/mpeg", gen("legit.mp3", "-c:a", "libmp3lame")},
		{"m4a_faststart", "audio/mp4", gen("legit_fast.m4a", "-c:a", "aac", "-movflags", "+faststart")},
		{"m4a_nonfaststart", "audio/mp4", gen("legit_slow.m4a", "-c:a", "aac")},
	} {
		decoded, decErr := decodeAudioReaderToPCMFile(t.Context(), bytes.NewReader(tc.data), tc.mediaType, tc.name, "", 2<<20, 2<<20)
		if decErr != nil {
			t.Fatalf("decodeAudioReaderToPCMFile(%s): %v", tc.name, decErr)
		}
		gotSize := decoded.size
		decoded.Close()
		if gotSize < 50_000 {
			t.Fatalf("decodeAudioReaderToPCMFile(%s) size=%d too small", tc.name, gotSize)
		}

		obj, putErr := store.Put(t.Context(), bytes.NewReader(tc.data))
		if putErr != nil {
			t.Fatal(putErr)
		}
		pcm, sliceErr := app.decodeMeetingAudioSegmentSlice(t.Context(), meetingworkspace.AudioSegmentTrimSlice{
			AudioObjectKey: obj.Key,
			AudioMediaType: tc.mediaType,
			LocalStartMS:   500,
			LocalEndMS:     1500,
		})
		if sliceErr != nil || len(pcm) < 28_000 {
			t.Fatalf("decodeMeetingAudioSegmentSlice(%s) len=%d err=%v", tc.name, len(pcm), sliceErr)
		}
	}
}
