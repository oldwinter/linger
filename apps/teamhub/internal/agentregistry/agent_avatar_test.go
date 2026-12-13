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
)

func testValidPNGDataURL(t *testing.T) string {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 16, 16))
	for y := range 16 {
		for x := range 16 {
			img.SetNRGBA(x, y, color.NRGBA{R: 38, G: 138, B: 146, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}

func testValidJPEGDataURL(t *testing.T) string {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 16, 16))
	for y := range 16 {
		for x := range 16 {
			img.SetRGBA(x, y, color.RGBA{R: 61, G: 97, B: 139, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 85}); err != nil {
		t.Fatalf("encode jpeg: %v", err)
	}
	return "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}

const (
	// 16x16 opaque teal lossless VP8L WebP generated with cwebp -lossless.
	testValidOpaqueWebPBase64 = "UklGRh4AAABXRUJQVlA4TBEAAAAvD8ADAAdQxZpUsv+BiOh/AAA="
	// 16x16 coral-on-transparent lossless VP8L WebP generated with cwebp -lossless.
	testValidAlphaWebPBase64 = "UklGRiwAAABXRUJQVlA4TCAAAAAvD8ADEA8wR6M7NPMf8CDItpnB/C0vsVwhov8TQM6HBA=="
	// 16x16 opaque teal lossy VP8 WebP generated with cwebp -q 80.
	testValidLossyWebPBase64 = "UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoQABAAAUAmJaACdLoAA5gA/upl/5I7z2Yhf/Rh/+GH/4Yf3hAAAA=="
)

func TestValidAgentAvatarImage(t *testing.T) {
	htmlAsPNG := "data:image/png;base64," + base64.StdEncoding.EncodeToString([]byte("<html><script>alert('xss')</script></html>"))
	webpPolyglot := "data:image/webp;base64," + base64.StdEncoding.EncodeToString(append([]byte{'R', 'I', 'F', 'F', 4, 0, 0, 0, 'W', 'E', 'B', 'P'}, []byte("<html><script>alert(1)</script></html>")...))
	for name, tc := range map[string]struct {
		value string
		valid bool
	}{
		"remove":        {"", true},
		"png":           {testValidPNGDataURL(t), true},
		"jpeg":          {testValidJPEGDataURL(t), true},
		"webp_vp8l":     {"data:image/webp;base64," + testValidOpaqueWebPBase64, true},
		"webp_vp8":      {"data:image/webp;base64," + testValidLossyWebPBase64, true},
		"html_as_png":   {htmlAsPNG, false},
		"png_magic_end": {"data:image/png;base64,iVBORw0KGgo=", false},
		"jpeg_stub":     {"data:image/jpeg;base64,/9j/4AAQ", false},
		"webp_stub":     {"data:image/webp;base64,UklGRg==", false},
		"webp_polyglot": {webpPolyglot, false},
		"gif":           {"data:image/gif;base64,R0lGOD==", false},
		"svg":           {"data:image/svg+xml;base64,PHN2Zz4=", false},
		"no payload":    {"data:image/png;base64,", false},
		"not base64":    {"data:image/png;base64,not base64!", false},
		"plain url":     {"https://example.com/a.png", false},
		"garbage cap":   {"data:image/png;base64," + strings.Repeat("A", (agentAvatarImageMaxLength-len("data:image/png;base64,"))/4*4), false},
		"past cap":      {"data:image/png;base64," + strings.Repeat("A", agentAvatarImageMaxLength), false},
	} {
		if got := ValidAgentAvatarImage(tc.value); got != tc.valid {
			t.Errorf("%s: valid=%v, want %v", name, got, tc.valid)
		}
	}
}

func TestDecodeAgentAvatarImageServesTheStoredMediaType(t *testing.T) {
	contentType, body, ok := decodeAgentAvatarImage("data:image/webp;base64,UklGRg==")
	if !ok || contentType != "image/webp" || string(body) != "RIFF" {
		t.Fatalf("decoded %q %q ok=%v", contentType, body, ok)
	}
	for _, invalid := range []string{"", "data:image/gif;base64,R0lGOD==", "data:image/png;base64,", "data:image/png;base64,!!"} {
		if _, _, ok := decodeAgentAvatarImage(invalid); ok {
			t.Errorf("decoded invalid %q", invalid)
		}
	}
}

func TestAgentAvatarImageURLEscapesAndVersions(t *testing.T) {
	got := agentAvatarImageURL("tenant a", "actor/1", "k2x")
	if got != "/v0/tenants/tenant%20a/agents/actor%2F1/avatar-image?v=k2x" {
		t.Fatalf("url=%q", got)
	}
}

func TestValidAgentAvatarKeyAcceptsProductSelections(t *testing.T) {
	for _, key := range []string{"orb-indigo", "portrait:3:FF63A0", "orb_sky", "figure:owl:E3C3D8"} {
		if !ValidAgentAvatarKey(key) {
			t.Fatalf("want %q accepted", key)
		}
	}
	for _, key := range []string{"", "-leading", "has space", "way-too-long-" + strings.Repeat("x", 80)} {
		if ValidAgentAvatarKey(key) {
			t.Fatalf("want %q rejected", key)
		}
	}
}
