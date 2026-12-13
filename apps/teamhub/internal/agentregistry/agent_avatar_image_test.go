package agentregistry

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

func TestResolveAgentAvatarSummaryPreservesPerAgentFallbackForCustomImage(t *testing.T) {
	t.Parallel()

	updatedAt := pgtype.Timestamptz{Time: time.Unix(1_700_000_000, 0).UTC(), Valid: true}
	seeded := CanonicalAvatarKeyFromSeed("actor_anotherme_demo")
	_, expectedFallback, _, ok := ParseCanonicalAgentAvatarKey(seeded)
	if !ok {
		t.Fatalf("failed to parse seeded key %q", seeded)
	}

	summary := ResolveAgentAvatarSummary(
		"tenant_1",
		"actor_anotherme_demo",
		"Linger",
		"anotherme",
		pgtype.Text{String: "image:216A7A", Valid: true},
		updatedAt,
	)
	if summary.AgentType != api.AgentAvatarAgentTypeAnotherMe {
		t.Fatalf("agent_type=%q, want anotherme", summary.AgentType)
	}
	if summary.Kind != api.AgentAvatarKindImage {
		t.Fatalf("kind=%q, want image", summary.Kind)
	}
	if summary.AvatarKey != "image:216A7A" || summary.Color != "#216A7A" {
		t.Fatalf("key=%q color=%q", summary.AvatarKey, summary.Color)
	}
	if summary.Figure != expectedFallback {
		t.Fatalf("fallback figure=%q, want %q", summary.Figure, expectedFallback)
	}
	if !summary.HasAvatarImage || summary.AvatarImageUrl == nil || !strings.Contains(*summary.AvatarImageUrl, "/v0/tenants/tenant_1/agents/actor_anotherme_demo/avatar-image?v=") {
		t.Fatalf("unexpected image fields: has=%v url=%v", summary.HasAvatarImage, summary.AvatarImageUrl)
	}
}

func TestNormalizeUploadedAgentAvatarImageCropsResizesAndExtractsColor(t *testing.T) {
	t.Parallel()

	// Build a 640x480 opaque teal PNG (non-square, larger than 256px target).
	src := image.NewNRGBA(image.Rect(0, 0, 640, 480))
	for y := range 480 {
		for x := range 640 {
			src.SetNRGBA(x, y, color.NRGBA{R: 38, G: 138, B: 146, A: 255})
		}
	}
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, src); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	inputURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(pngBuf.Bytes())

	normalized, dominantHex, err := NormalizeUploadedAgentAvatarImage(inputURL)
	if err != nil {
		t.Fatalf("NormalizeUploadedAgentAvatarImage failed: %v", err)
	}
	if !ValidAgentAvatarImage(normalized) {
		t.Fatalf("normalized image fails ValidAgentAvatarImage (len=%d)", len(normalized))
	}
	if len(dominantHex) != 6 {
		t.Fatalf("expected 6-hex dominant color, got %q", dominantHex)
	}
	// Verify decoded output is a square <= 256px.
	_, rawOut, ok := decodeAgentAvatarImage(normalized)
	if !ok {
		t.Fatalf("could not decode normalized data URL")
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(rawOut))
	if err != nil {
		t.Fatalf("decode output config: %v", err)
	}
	if cfg.Width != cfg.Height || cfg.Width > agentAvatarTargetEdge {
		t.Fatalf("expected square <= %d, got %dx%d", agentAvatarTargetEdge, cfg.Width, cfg.Height)
	}
}

func TestNormalizeUploadedAgentAvatarImagePreservesPNGTransparency(t *testing.T) {
	t.Parallel()

	src := image.NewNRGBA(image.Rect(0, 0, 128, 128))
	for y := 24; y < 104; y++ {
		for x := 24; x < 104; x++ {
			src.SetNRGBA(x, y, color.NRGBA{R: 186, G: 71, B: 52, A: 255})
		}
	}
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, src); err != nil {
		t.Fatalf("encode transparent png: %v", err)
	}
	inputURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(pngBuf.Bytes())

	normalized, dominantHex, err := NormalizeUploadedAgentAvatarImage(inputURL)
	if err != nil {
		t.Fatalf("NormalizeUploadedAgentAvatarImage failed: %v", err)
	}
	if !strings.HasPrefix(normalized, "data:image/png;base64,") {
		t.Fatalf("expected transparent PNG to stay PNG, got prefix %q", normalized[:min(30, len(normalized))])
	}
	if dominantHex == "" {
		t.Fatalf("expected non-empty dominant hex")
	}
}

func TestNormalizeUploadedAgentAvatarImageAcceptsJPEGAndValidWebPAndRejectsUnsafeInputs(t *testing.T) {
	t.Parallel()

	// Valid JPEG
	img := image.NewRGBA(image.Rect(0, 0, 320, 320))
	for y := range 320 {
		for x := range 320 {
			img.SetRGBA(x, y, color.RGBA{R: 61, G: 97, B: 139, A: 255})
		}
	}
	var jpegBuf bytes.Buffer
	if err := jpeg.Encode(&jpegBuf, img, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatalf("encode jpeg: %v", err)
	}
	normJPEG, _, err := NormalizeUploadedAgentAvatarImage("data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(jpegBuf.Bytes()))
	if err != nil || !ValidAgentAvatarImage(normJPEG) {
		t.Fatalf("expected valid JPEG normalization, err=%v", err)
	}

	// Valid static WebP (opaque VP8L, transparent VP8L, lossy VP8) must decode,
	// re-encode to safe static PNG/JPEG (never verbatim passthrough), and compute dominantHex.
	for name, b64 := range map[string]struct {
		raw        string
		wantPrefix string
	}{
		"opaque_vp8l": {testValidOpaqueWebPBase64, "data:image/jpeg;base64,"},
		"alpha_vp8l":  {testValidAlphaWebPBase64, "data:image/png;base64,"},
		"opaque_vp8":  {testValidLossyWebPBase64, "data:image/jpeg;base64,"},
	} {
		inputURL := "data:image/webp;base64," + b64.raw
		normWebP, domHex, err := NormalizeUploadedAgentAvatarImage(inputURL)
		if err != nil {
			t.Fatalf("%s: expected valid static WebP normalization, err=%v", name, err)
		}
		if normWebP == inputURL || !strings.HasPrefix(normWebP, b64.wantPrefix) {
			t.Fatalf("%s: expected re-encoded %s, got prefix %q", name, b64.wantPrefix, normWebP[:min(32, len(normWebP))])
		}
		if len(domHex) != 6 {
			t.Fatalf("%s: expected 6-hex dominant color, got %q", name, domHex)
		}
		if !ValidAgentAvatarImage(normWebP) {
			t.Fatalf("%s: normalized WebP failed ValidAgentAvatarImage", name)
		}
	}

	// Extended VP8X static WebP with EXIF GPS metadata must strip EXIF on re-encode
	// and still compute dominantHex.
	vp8lRaw, err := base64.StdEncoding.DecodeString(testValidOpaqueWebPBase64)
	if err != nil {
		t.Fatalf("decode vp8l fixture: %v", err)
	}
	vp8lChunk := vp8lRaw[12:] // VP8L header + payload + pad
	vp8xWithEXIF := buildTestVP8XWebP(0x08, 16, 16, vp8lChunk, buildRIFFChunk("EXIF", []byte("GPS_LAT=37.7749;GPS_LON=-122.4194")))
	normEXIF, exifDomHex, err := NormalizeUploadedAgentAvatarImage("data:image/webp;base64," + base64.StdEncoding.EncodeToString(vp8xWithEXIF))
	if err != nil {
		t.Fatalf("expected valid VP8X+EXIF static WebP to normalize, err=%v", err)
	}
	_, normEXIFBytes, ok := decodeAgentAvatarImage(normEXIF)
	if !ok || bytes.Contains(normEXIFBytes, []byte("GPS_LAT")) || bytes.Contains(normEXIFBytes, []byte("EXIF")) {
		t.Fatalf("expected EXIF GPS metadata stripped after re-encoding")
	}
	if len(exifDomHex) != 6 {
		t.Fatalf("expected dominant color extracted from VP8X+EXIF WebP, got %q", exifDomHex)
	}

	// Reject malformed / polyglot / animated / decoding-bomb / trailing-byte payloads.
	polyglot12 := append([]byte{'R', 'I', 'F', 'F', 4, 0, 0, 0, 'W', 'E', 'B', 'P'}, []byte("<html><script>alert('xss')</script></html>")...)
	trailingWebP := append(append([]byte(nil), vp8lRaw...), []byte("<script>alert(1)</script>")...)
	unknownChunkWebP := buildTestVP8XWebP(0x00, 16, 16, vp8lChunk, buildRIFFChunk("HTML", []byte("<script>alert(1)</script>")))
	animWebP := buildTestVP8XWebP(0x02, 16, 16, buildRIFFChunk("ANIM", make([]byte, 6)), vp8lChunk)
	bombWebP := buildTestVP8XWebP(0x00, 16384, 16384, vp8lChunk)
	stubWebP16 := []byte{'R', 'I', 'F', 'F', 8, 0, 0, 0, 'W', 'E', 'B', 'P', 'V', 'P', '8', ' '}
	trailingJPEG := append(append([]byte(nil), jpegBuf.Bytes()...), []byte("<script>alert(1)</script>\xff\xd9")...)

	badInputs := map[string]string{
		"svg":                "data:image/svg+xml;base64,PHN2Zz4=",
		"gif":                "data:image/gif;base64,R0lGODlh",
		"invalid_base64":     "data:image/png;base64,not valid base64",
		"newline_base64":     "data:image/png;base64,AAAA\nBBBB",
		"html_as_png":        "data:image/png;base64," + base64.StdEncoding.EncodeToString([]byte("<html><script>alert('xss')</script></html>")),
		"not_webp_header":    "data:image/webp;base64," + base64.StdEncoding.EncodeToString([]byte("NOT_WEBP_HEADER")),
		"webp_16byte_stub":   "data:image/webp;base64," + base64.StdEncoding.EncodeToString(stubWebP16),
		"webp_12b_polyglot":  "data:image/webp;base64," + base64.StdEncoding.EncodeToString(polyglot12),
		"webp_trailing_html": "data:image/webp;base64," + base64.StdEncoding.EncodeToString(trailingWebP),
		"webp_unknown_chunk": "data:image/webp;base64," + base64.StdEncoding.EncodeToString(unknownChunkWebP),
		"webp_animated":      "data:image/webp;base64," + base64.StdEncoding.EncodeToString(animWebP),
		"webp_vp8x_bomb":     "data:image/webp;base64," + base64.StdEncoding.EncodeToString(bombWebP),
		"jpeg_polyglot":      "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(trailingJPEG),
	}
	for name, bad := range badInputs {
		if _, _, err := NormalizeUploadedAgentAvatarImage(bad); err == nil {
			t.Errorf("%s: expected error for invalid payload", name)
		}
	}
}

func buildRIFFChunk(fourCC string, payload []byte) []byte {
	var buf bytes.Buffer
	buf.WriteString(fourCC)
	var size [4]byte
	binary.LittleEndian.PutUint32(size[:], uint32(len(payload)))
	buf.Write(size[:])
	buf.Write(payload)
	if len(payload)&1 == 1 {
		buf.WriteByte(0)
	}
	return buf.Bytes()
}

func buildTestVP8XWebP(flags byte, width, height uint32, chunks ...[]byte) []byte {
	vp8xPayload := make([]byte, 10)
	vp8xPayload[0] = flags
	wMinus1 := width - 1
	hMinus1 := height - 1
	vp8xPayload[4] = byte(wMinus1)
	vp8xPayload[5] = byte(wMinus1 >> 8)
	vp8xPayload[6] = byte(wMinus1 >> 16)
	vp8xPayload[7] = byte(hMinus1)
	vp8xPayload[8] = byte(hMinus1 >> 8)
	vp8xPayload[9] = byte(hMinus1 >> 16)

	var body bytes.Buffer
	body.WriteString("WEBP")
	body.Write(buildRIFFChunk("VP8X", vp8xPayload))
	for _, chunk := range chunks {
		body.Write(chunk)
	}
	var out bytes.Buffer
	out.WriteString("RIFF")
	var riffSize [4]byte
	binary.LittleEndian.PutUint32(riffSize[:], uint32(body.Len()))
	out.Write(riffSize[:])
	out.Write(body.Bytes())
	return out.Bytes()
}

func TestComputeNextAgentAvatarMutationTransitions(t *testing.T) {
	t.Parallel()

	currentFigure := api.AgentAvatarSummary{
		ActorId:        "actor_1",
		Name:           "Scout",
		AgentType:      api.AgentAvatarAgentTypeGeneral,
		AvatarKey:      "figure:fox:356B70",
		Kind:           api.AgentAvatarKindFigure,
		Figure:         "fox",
		Color:          "#356B70",
		HasAvatarImage: false,
	}

	// 1. Upload image with auto_color -> switches to image:<dominantHex>.
	autoColor := true
	img := "data:image/png;base64,AAAA"
	key, mut, err := computeNextAgentAvatarMutation(
		currentFigure,
		api.AgentUpdateAgentAvatarRequest{AutoColor: &autoColor, AvatarImage: &img},
		"", "", "", "AC5E4F", &img,
	)
	if err != nil || key != "image:AC5E4F" || mut.upsert != img || mut.clear {
		t.Fatalf("auto_color upload got key=%q mut=%+v err=%v", key, mut, err)
	}

	// 2. Recolor while custom image is active -> preserves custom image and updates hex.
	currentImage := api.AgentAvatarSummary{
		ActorId:        "actor_1",
		Name:           "Scout",
		AgentType:      api.AgentAvatarAgentTypeGeneral,
		AvatarKey:      "image:AC5E4F",
		Kind:           api.AgentAvatarKindImage,
		Figure:         "fox",
		Color:          "#AC5E4F",
		HasAvatarImage: true,
	}
	newColor := "#216A7A"
	key, mut, err = computeNextAgentAvatarMutation(
		currentImage,
		api.AgentUpdateAgentAvatarRequest{Color: &newColor},
		"", "", "216A7A", "", nil,
	)
	if err != nil || key != "image:216A7A" || mut.clear || mut.upsert != "" {
		t.Fatalf("recolor custom image got key=%q mut=%+v err=%v", key, mut, err)
	}

	// 3. Clear custom image -> falls back to agent's mascot figure on existing color.
	empty := ""
	key, mut, err = computeNextAgentAvatarMutation(
		currentImage,
		api.AgentUpdateAgentAvatarRequest{AvatarImage: &empty},
		"", "", "", "", &empty,
	)
	if err != nil || key != "figure:fox:AC5E4F" || !mut.clear {
		t.Fatalf("clear custom image got key=%q mut=%+v err=%v", key, mut, err)
	}

	// 4. Switch to curated figure -> adopts figure default color and clears custom image.
	fig := "whale"
	key, mut, err = computeNextAgentAvatarMutation(
		currentImage,
		api.AgentUpdateAgentAvatarRequest{Figure: &fig},
		"whale", "216A7A", "", "", nil,
	)
	if err != nil || key != "figure:whale:216A7A" || !mut.clear {
		t.Fatalf("switch to figure got key=%q mut=%+v err=%v", key, mut, err)
	}

	// 5. Reject dangling image:<HEX> key when no avatar image exists and none is uploaded.
	danglingKey := "image:FF00AA"
	if _, _, err := computeNextAgentAvatarMutation(
		currentFigure,
		api.AgentUpdateAgentAvatarRequest{AvatarKey: &danglingKey},
		"", "", "", "", nil,
	); !errors.Is(err, ErrAgentAvatarInvalid) {
		t.Fatalf("expected ErrAgentAvatarInvalid for dangling image key, got %v", err)
	}

	// 6. Allow explicit image:<HEX> key when the Agent already has an uploaded image.
	recolorKey := "image:FF00AA"
	key, mut, err = computeNextAgentAvatarMutation(
		currentImage,
		api.AgentUpdateAgentAvatarRequest{AvatarKey: &recolorKey},
		"", "", "", "", nil,
	)
	if err != nil || key != "image:FF00AA" || mut.clear || mut.upsert != "" {
		t.Fatalf("explicit image key with existing image got key=%q mut=%+v err=%v", key, mut, err)
	}
}
