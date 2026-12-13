package worldradio

import (
	"bytes"
	"errors"
	"io"
	"net/http"
	"testing"
	"time"
)

func buildICYBlock(payload []byte) []byte {
	if len(payload) == 0 {
		return []byte{0}
	}
	blocks := (len(payload) + 15) / 16
	out := make([]byte, 1+blocks*16)
	out[0] = byte(blocks)
	copy(out[1:], payload)
	return out
}

func TestICYDemuxReaderStripsMetadataAndParsesTitles(t *testing.T) {
	const metaInt = 16
	audio1 := bytes.Repeat([]byte("A"), metaInt)
	audio2 := bytes.Repeat([]byte("B"), metaInt)
	audio3 := bytes.Repeat([]byte("C"), 9)

	// Include apostrophe in title and Latin-1 encoded character (0xe9 -> e-acute).
	meta1 := buildICYBlock([]byte("StreamTitle='Norah Jones - Don't Know Why';StreamUrl='';"))
	meta2 := buildICYBlock(nil) // zero-length unchanged block
	latin1Raw := append([]byte("StreamTitle='Caf"), 0xe9)
	latin1Raw = append(latin1Raw, []byte(" Del Mar - Sunset';")...)
	meta3 := buildICYBlock(latin1Raw)

	var wire bytes.Buffer
	wire.Write(audio1)
	wire.Write(meta1)
	wire.Write(audio2)
	wire.Write(meta2)
	wire.Write(audio1)
	wire.Write(meta3)
	wire.Write(audio3)

	var expectedAudio bytes.Buffer
	expectedAudio.Write(audio1)
	expectedAudio.Write(audio2)
	expectedAudio.Write(audio1)
	expectedAudio.Write(audio3)

	for _, bufSize := range []int{1, 5, 16, 64} {
		var gotMeta []ICYMetadata
		demux := NewICYDemuxReader(bytes.NewReader(wire.Bytes()), metaInt, func(m ICYMetadata) {
			gotMeta = append(gotMeta, m)
		})
		var audioOut bytes.Buffer
		chunk := make([]byte, bufSize)
		for {
			n, err := demux.Read(chunk)
			if n > 0 {
				audioOut.Write(chunk[:n])
			}
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				t.Fatalf("bufSize=%d Read error: %v", bufSize, err)
			}
		}

		if !bytes.Equal(audioOut.Bytes(), expectedAudio.Bytes()) {
			t.Fatalf("bufSize=%d audio mismatch: got %q, want %q", bufSize, audioOut.String(), expectedAudio.String())
		}
		if len(gotMeta) != 2 {
			t.Fatalf("bufSize=%d got %d metadata events, want 2: %+v", bufSize, len(gotMeta), gotMeta)
		}
		if gotMeta[0].Artist != "Norah Jones" || gotMeta[0].Title != "Don't Know Why" {
			t.Fatalf("bufSize=%d meta[0] = %+v", bufSize, gotMeta[0])
		}
		wantLatinArtist := "Caf\u00e9 Del Mar"
		if gotMeta[1].Artist != wantLatinArtist || gotMeta[1].Title != "Sunset" {
			t.Fatalf("bufSize=%d meta[1] = %+v, want artist %q", bufSize, gotMeta[1], wantLatinArtist)
		}
	}
}

func TestParseICYHeaders(t *testing.T) {
	h := http.Header{}
	h.Set("icy-metaint", "16000")
	h.Set("icy-br", "128, 64")
	h.Set("icy-name", "SomaFM Groove Salad")

	metaInt, br, name := ParseICYHeaders(h)
	if metaInt != 16000 || br != 128 || name != "SomaFM Groove Salad" {
		t.Fatalf("got (%d, %d, %q), want (16000, 128, SomaFM Groove Salad)", metaInt, br, name)
	}

	h2 := http.Header{}
	h2.Set("icy-audio-info", "ice-samplerate=44100;ice-bitrate=192;ice-channels=2")
	_, br2, _ := ParseICYHeaders(h2)
	if br2 != 192 {
		t.Fatalf("icy-audio-info bitrate = %d, want 192", br2)
	}
}

func TestParseICYMetadataUnicodeCaseLengthChangingRunes(t *testing.T) {
	cases := []struct {
		name      string
		raw       string
		wantOK    bool
		wantTitle string
		wantArt   string
		wantTrack string
	}{
		{
			name:      "expanding U+023A prefix does not panic",
			raw:       "ȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺStreamTitle='Tokyo Midnight Jazz';",
			wantOK:    true,
			wantTitle: "Tokyo Midnight Jazz",
			wantArt:   "",
			wantTrack: "Tokyo Midnight Jazz",
		},
		{
			name:      "expanding U+023E prefix does not panic",
			raw:       "ȾȾȾȾȾȾȾȾȾȾȾȾȾȾȾȾȾȾȾȾSTREAMTITLE='Bill Evans - Waltz for Debby';",
			wantOK:    true,
			wantTitle: "Bill Evans - Waltz for Debby",
			wantArt:   "Bill Evans",
			wantTrack: "Waltz for Debby",
		},
		{
			name:      "shrinking U+0130 prefix preserves exact title",
			raw:       "İİİİİStreamTitle='Tokyo Midnight Jazz';",
			wantOK:    true,
			wantTitle: "Tokyo Midnight Jazz",
			wantArt:   "",
			wantTrack: "Tokyo Midnight Jazz",
		},
		{
			name:      "mixed runes before and inside title",
			raw:       "prefixȺİȾ;sTrEaMtItLe='Ⱥrtist İ - Ⱦrack';StreamUrl='';",
			wantOK:    true,
			wantTitle: "Ⱥrtist İ - Ⱦrack",
			wantArt:   "Ⱥrtist İ",
			wantTrack: "Ⱦrack",
		},
		{
			name:   "trailing prefix at end of payload",
			raw:    "ȺȺȺStreamTitle='",
			wantOK: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			meta, ok := ParseICYMetadata([]byte(tc.raw))
			if ok != tc.wantOK {
				t.Fatalf("ParseICYMetadata(%q) ok = %v, want %v (meta=%+v)", tc.raw, ok, tc.wantOK, meta)
			}
			if !tc.wantOK {
				return
			}
			if meta.StreamTitle != tc.wantTitle || meta.Artist != tc.wantArt || meta.Title != tc.wantTrack {
				t.Fatalf("ParseICYMetadata(%q) = %+v, want title=%q artist=%q track=%q", tc.raw, meta, tc.wantTitle, tc.wantArt, tc.wantTrack)
			}
		})
	}
}

func TestParseICYHeadersOverflowAndBounds(t *testing.T) {
	badCases := []struct {
		name    string
		headers http.Header
	}{
		{
			name: "int32 overflow values rejected",
			headers: http.Header{
				"Icy-Metaint": {"2147483648"},
				"Icy-Br":      {"2147483648"},
			},
		},
		{
			name: "max int32 exceeds safe cap",
			headers: http.Header{
				"Icy-Metaint": {"2147483647"},
				"Icy-Br":      {"2147483647"},
			},
		},
		{
			name: "negative values rejected",
			headers: http.Header{
				"Icy-Metaint": {"-16"},
				"Icy-Br":      {"-128"},
			},
		},
		{
			name: "int64 overflow values rejected",
			headers: http.Header{
				"Icy-Metaint":    {"99999999999999999999"},
				"Icy-Audio-Info": {"bitrate=2147483648"},
			},
		},
	}

	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			metaInt, br, _ := ParseICYHeaders(tc.headers)
			if metaInt != 0 || br != 0 {
				t.Fatalf("ParseICYHeaders(%v) = (metaInt=%d, br=%d), want (0, 0)", tc.headers, metaInt, br)
			}
		})
	}

	valid := http.Header{}
	valid.Set("icy-metaint", "16777216")
	valid.Set("icy-br", "100000")
	metaInt, br, _ := ParseICYHeaders(valid)
	if metaInt != 16777216 || br != 100000 {
		t.Fatalf("boundary ParseICYHeaders = (%d, %d), want (16777216, 100000)", metaInt, br)
	}
}

func TestSessionEventHubCachesLatestICYForLateJoiner(t *testing.T) {
	hub := NewSessionEventHub(time.Now)
	hub.PublishICYTitle("sess-1", ICYMetadata{
		StreamTitle: "Miles Davis - Blue in Green",
		Artist:      "Miles Davis",
		Title:       "Blue in Green",
	})

	ch, initial, unsub := hub.Subscribe("sess-1")
	defer unsub()
	if initial == nil || initial.Event != "icy_title" {
		t.Fatalf("expected cached icy_title event, got %+v", initial)
	}

	hub.PublishStreamError("sess-1", "AIR_GAPPED", "stopped")
	select {
	case ev := <-ch:
		if ev.Event != "stream_error" {
			t.Fatalf("got event %q, want stream_error", ev.Event)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for stream_error event")
	}
}
