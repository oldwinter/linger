package agentregistry

import (
	"bytes"
	"encoding/base64"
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

	// Minimal valid WebP RIFF container under limit.
	webpBytes := []byte{'R', 'I', 'F', 'F', 8, 0, 0, 0, 'W', 'E', 'B', 'P', 'V', 'P', '8', ' '}
	webpURL := "data:image/webp;base64," + base64.StdEncoding.EncodeToString(webpBytes)
	normWebP, _, err := NormalizeUploadedAgentAvatarImage(webpURL)
	if err != nil || normWebP != webpURL {
		t.Fatalf("expected valid WebP passthrough, got %q err=%v", normWebP, err)
	}

	// Reject malformed / unsafe payloads.
	badInputs := []string{
		"data:image/svg+xml;base64,PHN2Zz4=",
		"data:image/gif;base64,R0lGODlh",
		"data:image/png;base64,not valid base64",
		"data:image/png;base64,AAAA\nBBBB",
		"data:image/webp;base64," + base64.StdEncoding.EncodeToString([]byte("NOT_WEBP_HEADER")),
	}
	for _, bad := range badInputs {
		if _, _, err := NormalizeUploadedAgentAvatarImage(bad); err == nil {
			t.Errorf("expected error for invalid payload %q", bad)
		}
	}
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
}
