// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package document

import (
	"bytes"
	"context"
	"encoding/binary"
	stdimage "image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"strings"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
)

const (
	// maxImageHeaderBytes caps the header read for dimension probing so JPEG
	// files with EXIF metadata still resolve without buffering full payloads.
	maxImageHeaderBytes = 64 << 10
	maxGalleryImageDim  = 65536
)

// isGalleryRasterMediaType reports whether mediaType names one of the allowed
// raster image formats included in the Library Image Gallery (excluding SVG).
func isGalleryRasterMediaType(mediaType string) bool {
	base := strings.ToLower(strings.TrimSpace(strings.SplitN(mediaType, ";", 2)[0]))
	switch base {
	case "image/png", "image/jpeg", "image/webp", "image/gif", "image/avif":
		return true
	default:
		return false
	}
}

// probeStoredImageDimensions reads at most 64 KiB from the stored object header
// to extract positive raster dimensions. Any error or unsupported format
// returns (nil, nil) so uploads never fail due to dimension probing.
func (s *Service) probeStoredImageDimensions(
	ctx context.Context,
	mediaType, objectKey string,
) (*int, *int) {
	if s == nil || s.objects == nil || objectKey == "" || !isGalleryRasterMediaType(mediaType) {
		return nil, nil
	}
	var (
		rc  io.ReadCloser
		err error
	)
	if ranged, ok := s.objects.(artifactstore.RangeObjectStore); ok {
		rc, err = ranged.OpenRange(ctx, objectKey, 0, maxImageHeaderBytes)
	} else {
		rc, err = s.objects.Open(ctx, objectKey)
	}
	if err != nil {
		return nil, nil
	}
	defer func() { _ = rc.Close() }()
	return probeImageDimensionsFromReader(rc)
}

// probeImageDimensionsFromReader extracts pixel width and height from a bounded
// image header using the Go standard library (PNG, JPEG, GIF) plus a minimal
// pure-Go RIFF/WebP header parser (VP8, VP8L, VP8X).
func probeImageDimensionsFromReader(r io.Reader) (*int, *int) {
	if r == nil {
		return nil, nil
	}
	header, err := io.ReadAll(io.LimitReader(r, maxImageHeaderBytes))
	if err != nil || len(header) < 10 {
		return nil, nil
	}
	if w, h, ok := parseWebPDimensions(header); ok {
		return validImageDimensions(w, h)
	}
	cfg, _, err := stdimage.DecodeConfig(bytes.NewReader(header))
	if err != nil {
		return nil, nil
	}
	return validImageDimensions(cfg.Width, cfg.Height)
}

func validImageDimensions(w, h int) (*int, *int) {
	if w <= 0 || h <= 0 || w > maxGalleryImageDim || h > maxGalleryImageDim {
		return nil, nil
	}
	width := w
	height := h
	return &width, &height
}

// parseWebPDimensions parses the RIFF WEBP header (VP8X, VP8L, or VP8) in at
// most 30 bytes without third-party dependencies.
func parseWebPDimensions(b []byte) (int, int, bool) {
	if len(b) < 30 || string(b[0:4]) != "RIFF" || string(b[8:12]) != "WEBP" {
		return 0, 0, false
	}
	chunk := string(b[12:16])
	switch chunk {
	case "VP8X":
		// Canvas width minus one at bytes 24..26 (24-bit LE); height minus one at 27..29.
		w := (int(b[24]) | (int(b[25]) << 8) | (int(b[26]) << 16)) + 1
		h := (int(b[27]) | (int(b[28]) << 8) | (int(b[29]) << 16)) + 1
		return w, h, true
	case "VP8L":
		// Signature byte 0x2f at offset 20, followed by 14-bit width-1 and 14-bit height-1.
		if b[20] != 0x2f {
			return 0, 0, false
		}
		bits := binary.LittleEndian.Uint32(b[21:25])
		w := int(bits&0x3fff) + 1
		h := int((bits>>14)&0x3fff) + 1
		return w, h, true
	case "VP8 ":
		// Keyframe start code 0x9d 0x01 0x2a at offsets 23..25, followed by 16-bit LE dims.
		if b[23] != 0x9d || b[24] != 0x01 || b[25] != 0x2a {
			return 0, 0, false
		}
		w := int(binary.LittleEndian.Uint16(b[26:28]) & 0x3fff)
		h := int(binary.LittleEndian.Uint16(b[28:30]) & 0x3fff)
		return w, h, true
	default:
		return 0, 0, false
	}
}
