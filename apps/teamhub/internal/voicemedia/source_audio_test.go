package voicemedia

import (
	"bytes"
	"encoding/binary"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestSecurity3799SniffSingleFileAudioContainerPortable(t *testing.T) {
	t.Parallel()

	allowedCases := []struct {
		name           string
		header         []byte
		wantDemuxer    string
		wantStreamable bool
	}{
		{
			name:           "wav_riff_wave",
			header:         []byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"),
			wantDemuxer:    "wav",
			wantStreamable: true,
		},
		{
			name:           "flac",
			header:         []byte("fLaC\x00\x00\x00\x22\x04\x80"),
			wantDemuxer:    "flac",
			wantStreamable: true,
		},
		{
			name:           "ogg",
			header:         []byte("OggS\x00\x02\x00\x00\x00\x00"),
			wantDemuxer:    "ogg",
			wantStreamable: true,
		},
		{
			name:           "matroska_webm",
			header:         []byte{0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81},
			wantDemuxer:    "matroska",
			wantStreamable: true,
		},
		{
			name:           "mp3_id3v23",
			header:         append([]byte("ID3\x03\x00\x00\x00\x00\x00\x00"), 0xFF, 0xFB, 0x90, 0x00),
			wantDemuxer:    "mp3",
			wantStreamable: true,
		},
		{
			name:           "mp3_id3v24_with_footer",
			header:         append([]byte("ID3\x04\x00\x10\x00\x00\x00\x00"), append(make([]byte, 10), 0xFF, 0xFB, 0x90, 0x00)...),
			wantDemuxer:    "mp3",
			wantStreamable: true,
		},
		{
			name:           "mp3_raw_mpeg_sync",
			header:         []byte{0xFF, 0xFB, 0x90, 0x00, 0x00, 0x00},
			wantDemuxer:    "mp3",
			wantStreamable: true,
		},
		{
			name:           "aac_adts",
			header:         []byte{0xFF, 0xF1, 0x60, 0x40, 0x02, 0x00, 0xFC},
			wantDemuxer:    "aac",
			wantStreamable: true,
		},
		{
			name:           "m4a_ftyp",
			header:         []byte("\x00\x00\x00\x1cftypM4A \x00\x00\x02\x00M4A isomiso2"),
			wantDemuxer:    "mov",
			wantStreamable: false,
		},
		{
			name:           "mp4_isom_ftyp",
			header:         []byte("\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp41"),
			wantDemuxer:    "mov",
			wantStreamable: false,
		},
		{
			name:           "mov_qt_ftyp",
			header:         []byte("\x00\x00\x00\x14ftypqt  \x20\x05\x03\x00qt  "),
			wantDemuxer:    "mov",
			wantStreamable: false,
		},
	}

	for _, tc := range allowedCases {
		t.Run("allow_"+tc.name, func(t *testing.T) {
			t.Parallel()
			got, err := SniffSingleFileAudioContainer(tc.header)
			if err != nil {
				t.Fatalf("SniffSingleFileAudioContainer(%s) err=%v", tc.name, err)
			}
			if got.Demuxer != tc.wantDemuxer || got.Streamable != tc.wantStreamable {
				t.Fatalf("got=%+v want demuxer=%q streamable=%v", got, tc.wantDemuxer, tc.wantStreamable)
			}
		})
	}

	rejectedCases := []struct {
		name   string
		header []byte
	}{
		{name: "empty", header: nil},
		{name: "too_short", header: []byte("fLa")},
		{name: "hls_extm3u", header: []byte("#EXTM3U\n#EXTINF:1.0,\n/tmp/secret.wav\n#EXT-X-ENDLIST\n")},
		{name: "hls_bom_extm3u", header: append([]byte{0xEF, 0xBB, 0xBF}, []byte("#EXTM3U\n/tmp/secret.wav\n")...)},
		{name: "hls_whitespace_extm3u", header: []byte("  \r\n\t#EXTM3U\n/tmp/secret.wav\n")},
		{name: "hls_ext_x_tag", header: []byte("#EXT-X-VERSION:3\n/tmp/secret.ts\n")},
		{name: "ffconcat", header: []byte("ffconcat version 1.0\nfile '/tmp/secret.wav'\n")},
		{name: "file_uri", header: []byte("file:///tmp/secret.wav\n")},
		{name: "http_uri", header: []byte("http://127.0.0.1:8080/secret.wav\n")},
		{name: "https_uri", header: []byte("https://example.invalid/secret.m3u8\n")},
		{name: "sdp", header: []byte("v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n")},
		{name: "html", header: []byte("<!DOCTYPE html><html><body>fake</body></html>")},
		{name: "xml_dash", header: []byte("<?xml version=\"1.0\"?><MPD></MPD>")},
		{name: "pls_playlist", header: []byte("[playlist]\nFile1=/tmp/secret.wav\n")},
		{name: "plain_text", header: []byte("not an audio container at all")},
		{name: "polyglot_id3_extm3u", header: append([]byte("ID3\x03\x00\x00\x00\x00\x00\x00"), []byte("#EXTM3U\n/tmp/secret.wav\n")...)},
		{name: "polyglot_wav_extm3u", header: []byte("RIFF\x24\x00\x00\x00WAVE#EXTM3U\n/tmp/secret.wav\n")},
		{name: "polyglot_flac_ffconcat", header: []byte("fLaCffconcat version 1.0\nfile '/tmp/secret.wav'\n")},
		{name: "polyglot_ftyp_extm3u", header: []byte("\x00\x00\x00\x10ftypM4A \x00\x00\x00\x00#EXTM3U\n/tmp/secret.wav\n")},
		{name: "disallowed_isobmff_brand", header: []byte("\x00\x00\x00\x14ftypEVIL\x00\x00\x00\x00EVIL")},
		{name: "invalid_isobmff_box_size", header: []byte("\x00\x01\x00\x00ftypM4A \x00\x00\x00\x00M4A ")},
	}

	for _, tc := range rejectedCases {
		t.Run("reject_"+tc.name, func(t *testing.T) {
			t.Parallel()
			if got, err := SniffSingleFileAudioContainer(tc.header); !errors.Is(err, ErrUnsupportedAudioContainer) {
				t.Fatalf("SniffSingleFileAudioContainer(%s) = (%+v, %v), want ErrUnsupportedAudioContainer", tc.name, got, err)
			}
		})
	}

	t.Run("hardened_args_streamable_pipe_only", func(t *testing.T) {
		t.Parallel()
		args, err := BuildHardenedSingleFilePCMDecodeArgs(SingleFileAudioContainer{Demuxer: "flac", Streamable: true}, "/ignored", 1500, 2000)
		if err != nil {
			t.Fatalf("BuildHardenedSingleFilePCMDecodeArgs(flac): %v", err)
		}
		if !slices.Contains(args, "-nostdin") {
			t.Fatalf("missing -nostdin: %v", args)
		}
		if idx := slices.Index(args, "-protocol_whitelist"); idx < 0 || idx+1 >= len(args) || args[idx+1] != "pipe" {
			t.Fatalf("expected -protocol_whitelist pipe: %v", args)
		}
		if idx := slices.Index(args, "-f"); idx < 0 || idx+1 >= len(args) || args[idx+1] != "flac" {
			t.Fatalf("expected explicit -f flac: %v", args)
		}
		if idx := slices.Index(args, "-i"); idx < 0 || idx+1 >= len(args) || args[idx+1] != "pipe:0" {
			t.Fatalf("expected -i pipe:0: %v", args)
		}
	})

	t.Run("hardened_args_mov_file_locked_down", func(t *testing.T) {
		t.Parallel()
		args, err := BuildHardenedSingleFilePCMDecodeArgs(SingleFileAudioContainer{Demuxer: "mov", Streamable: false}, "/tmp/input.m4a", 500, 1000)
		if err != nil {
			t.Fatalf("BuildHardenedSingleFilePCMDecodeArgs(mov): %v", err)
		}
		for _, pair := range [][2]string{
			{"-protocol_whitelist", "file"},
			{"-enable_drefs", "0"},
			{"-use_absolute_path", "0"},
			{"-f", "mov"},
			{"-i", "/tmp/input.m4a"},
		} {
			idx := slices.Index(args, pair[0])
			if idx < 0 || idx+1 >= len(args) || args[idx+1] != pair[1] {
				t.Fatalf("expected %s %s in %v", pair[0], pair[1], args)
			}
		}
		if !slices.Contains(args, "-nostdin") {
			t.Fatalf("missing -nostdin: %v", args)
		}
	})

	t.Run("hardened_args_rejects_disallowed_demuxers", func(t *testing.T) {
		t.Parallel()
		for _, demuxer := range []string{"", "hls", "concat", "subfile", "dash", "sdp", "rtsp"} {
			if _, err := BuildHardenedSingleFilePCMDecodeArgs(SingleFileAudioContainer{Demuxer: demuxer, Streamable: true}, "/tmp/x", 0, 0); !errors.Is(err, ErrUnsupportedAudioContainer) {
				t.Fatalf("demuxer %q expected ErrUnsupportedAudioContainer, got %v", demuxer, err)
			}
		}
	})
}

func buildMP4Atom(atomType string, body []byte) []byte {
	out := make([]byte, 8+len(body))
	binary.BigEndian.PutUint32(out[0:4], uint32(len(out)))
	copy(out[4:8], atomType)
	copy(out[8:], body)
	return out
}

// patchMP4ExternalDref replaces the self-contained url atom inside moov with an
// external file reference (url or alis) and removes mdat so the ONLY way ffmpeg
// could decode audio is by opening externalPath.
func patchMP4ExternalDref(t *testing.T, m4aBytes []byte, externalPath string, useAlias bool) []byte {
	t.Helper()
	var ftypBox, moovBox []byte
	for offset := 0; offset+8 <= len(m4aBytes); {
		size := int(binary.BigEndian.Uint32(m4aBytes[offset : offset+4]))
		if size < 8 || offset+size > len(m4aBytes) {
			t.Fatalf("invalid mp4 top-level box size=%d at offset=%d", size, offset)
		}
		typ := string(m4aBytes[offset+4 : offset+8])
		switch typ {
		case "ftyp":
			ftypBox = append([]byte(nil), m4aBytes[offset:offset+size]...)
		case "moov":
			moovBox = append([]byte(nil), m4aBytes[offset:offset+size]...)
		}
		offset += size
	}
	if len(ftypBox) == 0 || len(moovBox) == 0 {
		t.Fatalf("fixture m4a missing ftyp or moov")
	}

	var extEntry []byte
	if useAlias {
		// Minimal QuickTime alis payload containing externalPath.
		alisBody := append([]byte{0x00, 0x00, 0x00, 0x00}, []byte(externalPath)...)
		alisBody = append(alisBody, 0x00)
		extEntry = buildMP4Atom("alis", alisBody)
	} else {
		// External url atom: version=0, flags=0 (NOT self-contained 0x000001).
		urlBody := append([]byte{0x00, 0x00, 0x00, 0x00}, []byte(externalPath)...)
		urlBody = append(urlBody, 0x00)
		extEntry = buildMP4Atom("url ", urlBody)
	}
	newDref := buildMP4Atom("dref", append([]byte{0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01}, extEntry...))

	var rewriteBox func(box []byte) []byte
	rewriteBox = func(box []byte) []byte {
		typ := string(box[4:8])
		if typ == "dref" {
			return newDref
		}
		switch typ {
		case "moov", "trak", "mdia", "minf", "dinf":
			var body bytes.Buffer
			for off := 8; off+8 <= len(box); {
				sz := int(binary.BigEndian.Uint32(box[off : off+4]))
				if sz < 8 || off+sz > len(box) {
					body.Write(box[off:])
					break
				}
				body.Write(rewriteBox(box[off : off+sz]))
				off += sz
			}
			return buildMP4Atom(typ, body.Bytes())
		default:
			return box
		}
	}

	patchedMoov := rewriteBox(moovBox)
	return append(ftypBox, patchedMoov...)
}

func TestSecurity3799RealFFmpegSingleFileAndAttackRejection(t *testing.T) {
	t.Parallel()
	ffmpegPath, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skipf("real ffmpeg binary not available on PATH: %v", err)
	}

	tmp := t.TempDir()
	genAudio := func(name string, durationSec string, extraArgs ...string) string {
		t.Helper()
		dst := filepath.Join(tmp, name)
		args := []string{
			"-nostdin", "-hide_banner", "-loglevel", "error", "-y",
			"-f", "lavfi", "-i", "sine=frequency=660:sample_rate=16000:duration=" + durationSec,
		}
		args = append(args, extraArgs...)
		args = append(args, dst)
		if out, cmdErr := exec.CommandContext(t.Context(), ffmpegPath, args...).CombinedOutput(); cmdErr != nil {
			t.Fatalf("generate %s: %v: %s", name, cmdErr, strings.TrimSpace(string(out)))
		}
		return dst
	}

	// 1. Secret local media fixtures that MUST NEVER be read by crafted playlists or external dref MP4s.
	secretWAV := genAudio("secret.wav", "2", "-c:a", "pcm_s16le")
	secretM4A := genAudio("secret.m4a", "2", "-c:a", "aac")
	secretHLS := genAudio("secret_hls.m3u8", "2", "-c:a", "aac", "-f", "hls", "-hls_time", "1", "-hls_list_size", "0")
	tsFiles, err := filepath.Glob(filepath.Join(tmp, "secret_hls*.ts"))
	if err != nil || len(tsFiles) == 0 {
		t.Fatalf("expected secret HLS .ts segments, got %v err=%v", tsFiles, err)
	}

	// 2. Legitimate single-file containers (including BOTH faststart and non-faststart m4a).
	legitFixtures := []struct {
		name      string
		path      string
		wantDemux string
	}{
		{"wav_44k_stereo", genAudio("ok_44k.wav", "3", "-c:a", "pcm_s16le", "-ar", "44100", "-ac", "2"), "wav"},
		{"flac", genAudio("ok.flac", "3", "-c:a", "flac"), "flac"},
		{"ogg", genAudio("ok.ogg", "3", "-c:a", "libvorbis"), "ogg"},
		{"mp3", genAudio("ok.mp3", "3", "-c:a", "libmp3lame"), "mp3"},
		{"aac_adts", genAudio("ok.aac", "3", "-c:a", "aac", "-f", "adts"), "aac"},
		{"webm_opus", genAudio("ok.webm", "3", "-c:a", "libopus", "-f", "webm"), "matroska"},
		{"m4a_faststart", genAudio("ok_fast.m4a", "3", "-c:a", "aac", "-movflags", "+faststart"), "mov"},
		{"m4a_non_faststart", genAudio("ok_slow.m4a", "3", "-c:a", "aac"), "mov"},
	}

	// Verify faststart has moov before mdat and non-faststart has moov after mdat.
	fastRaw, err := os.ReadFile(filepath.Join(tmp, "ok_fast.m4a"))
	if err != nil {
		t.Fatal(err)
	}
	slowRaw, err := os.ReadFile(filepath.Join(tmp, "ok_slow.m4a"))
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Index(fastRaw, []byte("moov")) >= bytes.Index(fastRaw, []byte("mdat")) {
		t.Fatalf("expected ok_fast.m4a moov before mdat")
	}
	if bytes.Index(slowRaw, []byte("moov")) <= bytes.Index(slowRaw, []byte("mdat")) {
		t.Fatalf("expected ok_slow.m4a moov after mdat")
	}

	for _, fx := range legitFixtures {
		t.Run("decode_legit_"+fx.name, func(t *testing.T) {
			gotContainer, sniffErr := SniffSingleFileAudioContainerFile(fx.path)
			if sniffErr != nil || gotContainer.Demuxer != fx.wantDemux {
				t.Fatalf("sniff %s = (%+v, %v), want demuxer=%q", fx.name, gotContainer, sniffErr, fx.wantDemux)
			}
			fullOut := filepath.Join(tmp, fx.name+".full.pcm")
			nFull, fullErr := DecodeSingleFileAudioToPCMFile(t.Context(), ffmpegPath, fx.path, fullOut, 1<<20, 30*time.Second, 0, 0)
			if fullErr != nil || nFull < 64_000 {
				t.Fatalf("full decode %s failed: n=%d err=%v", fx.name, nFull, fullErr)
			}
			sliceOut := filepath.Join(tmp, fx.name+".slice.pcm")
			nSlice, sliceErr := DecodeSingleFileAudioToPCMFile(t.Context(), ffmpegPath, fx.path, sliceOut, 1<<20, 30*time.Second, 1000, 1000)
			if sliceErr != nil || nSlice < 28_000 || nSlice > 36_000 {
				t.Fatalf("slice decode %s failed: n=%d err=%v", fx.name, nSlice, sliceErr)
			}
		})
	}

	// 3. Crafted attack payloads MUST all fail closed and never exfiltrate secret media.
	secretM4ABytes, err := os.ReadFile(secretM4A)
	if err != nil {
		t.Fatal(err)
	}
	hlsToWAV := "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXTINF:2.0,\n" + secretWAV + "\n#EXT-X-ENDLIST\n"
	hlsToTS := "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXTINF:1.0,\n" + tsFiles[0] + "\n#EXT-X-ENDLIST\n"
	hlsMasterToLocalM3U8 := "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=64000\n" + secretHLS + "\n"
	ffconcatPayload := "ffconcat version 1.0\nfile '" + secretWAV + "'\n"

	attacks := []struct {
		name             string
		payload          []byte
		expectSniffError bool
	}{
		{"hls_to_local_wav", []byte(hlsToWAV), true},
		{"hls_to_local_ts", []byte(hlsToTS), true},
		{"hls_master_to_local_m3u8", []byte(hlsMasterToLocalM3U8), true},
		{"ffconcat_to_local_wav", []byte(ffconcatPayload), true},
		{"polyglot_id3_extm3u", append([]byte("ID3\x03\x00\x00\x00\x00\x00\x00"), []byte(hlsToWAV)...), true},
		{"polyglot_deep_id3_extm3u", append(append([]byte("ID3\x03\x00\x00\x00\x00\x20\x00"), make([]byte, 4096)...), []byte(hlsToWAV)...), false},
		{"polyglot_wav_extm3u", append([]byte("RIFF\x24\x00\x00\x00WAVE"), []byte(hlsToWAV)...), true},
		{"polyglot_flac_extm3u", append([]byte("fLaC"), []byte(hlsToWAV)...), true},
		{"polyglot_ftyp_extm3u", append([]byte("\x00\x00\x00\x10ftypM4A \x00\x00\x00\x00"), []byte(hlsToWAV)...), true},
		{"mp4_external_dref_url", patchMP4ExternalDref(t, secretM4ABytes, secretM4A, false), false},
		{"mp4_external_dref_alis", patchMP4ExternalDref(t, secretM4ABytes, secretM4A, true), false},
	}

	for _, atk := range attacks {
		t.Run("attack_"+atk.name, func(t *testing.T) {
			inPath := filepath.Join(tmp, "atk_"+atk.name+".m4a")
			outPath := filepath.Join(tmp, "atk_"+atk.name+".pcm")
			if writeErr := os.WriteFile(inPath, atk.payload, 0o600); writeErr != nil {
				t.Fatal(writeErr)
			}
			n, decErr := DecodeSingleFileAudioToPCMFile(t.Context(), ffmpegPath, inPath, outPath, 1<<20, 30*time.Second, 0, 0)
			if decErr == nil || n != 0 {
				t.Fatalf("SECURITY VIOLATION (%s): crafted payload succeeded! n=%d err=%v", atk.name, n, decErr)
			}
			if atk.expectSniffError && !errors.Is(decErr, ErrUnsupportedAudioContainer) {
				t.Fatalf("attack %s expected ErrUnsupportedAudioContainer before ffmpeg, got %v", atk.name, decErr)
			}
			if _, statErr := os.Stat(outPath); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("attack %s left behind output PCM file %s", atk.name, outPath)
			}
		})
	}
}
