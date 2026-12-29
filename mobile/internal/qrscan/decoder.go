package qrscan

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"strings"

	"github.com/makiuchi-d/gozxing"
	multiqr "github.com/makiuchi-d/gozxing/multi/qrcode"
	"github.com/makiuchi-d/gozxing/qrcode"
)

var (
	// ErrEmptyFrame indicates a nil or zero-sized image frame was supplied.
	ErrEmptyFrame = errors.New("qrscan: empty image frame")
	// ErrFrameTooLarge indicates an image frame exceeds safe decoding dimensions or byte limits.
	ErrFrameTooLarge = errors.New("qrscan: image frame exceeds safety limits")
	// ErrNoQRCode indicates no decodable QR code was detected in the frame.
	ErrNoQRCode = errors.New("qrscan: no QR code found in frame")
)

const (
	maxQRImageDimension       = 8192
	maxQRImagePixels    int64 = 16 * 1024 * 1024
	maxQREncodedBytes         = 16 * 1024 * 1024
)

func newQRDecodeHints() map[gozxing.DecodeHintType]any {
	return map[gozxing.DecodeHintType]any{
		gozxing.DecodeHintType_TRY_HARDER:    true,
		gozxing.DecodeHintType_CHARACTER_SET: "UTF-8",
		gozxing.DecodeHintType_POSSIBLE_FORMATS: []gozxing.BarcodeFormat{
			gozxing.BarcodeFormat_QR_CODE,
		},
	}
}

func validateFrameDimensions(width, height int) error {
	if width <= 0 || height <= 0 {
		return ErrEmptyFrame
	}
	if width > maxQRImageDimension || height > maxQRImageDimension {
		return ErrFrameTooLarge
	}
	if int64(width)*int64(height) > maxQRImagePixels {
		return ErrFrameTooLarge
	}
	return nil
}

func selectMultiQRText(results []*gozxing.Result) string {
	first := ""
	for _, res := range results {
		if res == nil {
			continue
		}
		raw := res.GetText()
		if raw == "" {
			continue
		}
		low := strings.ToLower(strings.TrimSpace(raw))
		if strings.HasPrefix(low, "lingerx://") || strings.HasPrefix(low, "linger://") {
			return raw
		}
		if first == "" {
			first = raw
		}
	}
	return first
}

// DecodeImage attempts to decode a QR code from img using pure-Go gozxing.
// It tries standard polarity with HybridBinarizer, inverted polarity (for dark-mode
// displays), and GlobalHistogramBinarizer as a fallback for glare/low-contrast frames.
// When single-symbol finder selection hits an interior false-positive finder pattern
// (which can yield an invalid dimension on high-density pairing QRs), it falls back to
// QRCodeMultiReader across all candidate finder triples and finally PURE_BARCODE mode.
// Decoded payload text is returned verbatim without trimming so downstream URI
// validators can inspect raw length, trailing CRLF, and control/BiDi characters.
func DecodeImage(img image.Image) (string, error) {
	if img == nil {
		return "", ErrEmptyFrame
	}
	b := img.Bounds()
	if err := validateFrameDimensions(b.Dx(), b.Dy()); err != nil {
		return "", err
	}

	source := gozxing.NewLuminanceSourceFromImage(img)
	reader := qrcode.NewQRCodeReader()
	hints := newQRDecodeHints()

	attempts := []gozxing.Binarizer{
		gozxing.NewHybridBinarizer(source),
		gozxing.NewHybridBinarizer(source.Invert()),
		gozxing.NewGlobalHistgramBinarizer(source),
	}
	bitmaps := make([]*gozxing.BinaryBitmap, 0, len(attempts))
	for _, bin := range attempts {
		bmp, err := gozxing.NewBinaryBitmap(bin)
		if err != nil {
			continue
		}
		bitmaps = append(bitmaps, bmp)
		res, err := reader.Decode(bmp, hints)
		reader.Reset()
		if err == nil && res != nil {
			if raw := res.GetText(); raw != "" {
				return raw, nil
			}
		}
	}

	// Fallback 1: Multi-QR finder evaluates all valid 3-finder combinations, recovering
	// dense pairing URIs where an interior 1:1:3:1:1 data pattern tricks single-QR finder selection.
	multiReader := multiqr.NewQRCodeMultiReader()
	for _, bmp := range bitmaps {
		results, err := multiReader.DecodeMultiple(bmp, hints)
		if err == nil && len(results) > 0 {
			if txt := selectMultiQRText(results); txt != "" {
				return txt, nil
			}
		}
	}

	// Fallback 2: PURE_BARCODE handles clean full-frame screen captures and synthetic QRs.
	if len(bitmaps) > 0 {
		pureHints := newQRDecodeHints()
		pureHints[gozxing.DecodeHintType_PURE_BARCODE] = true
		res, err := reader.Decode(bitmaps[0], pureHints)
		reader.Reset()
		if err == nil && res != nil {
			if raw := res.GetText(); raw != "" {
				return raw, nil
			}
		}
	}
	return "", ErrNoQRCode
}

// DecodeGray decodes a QR code directly from an 8-bit grayscale luminance buffer
// (such as an Android CameraX Y-plane).
func DecodeGray(width, height int, luma []byte) (string, error) {
	if err := validateFrameDimensions(width, height); err != nil {
		return "", err
	}
	needed := int64(width) * int64(height)
	if int64(len(luma)) < needed {
		return "", ErrEmptyFrame
	}
	gray := &image.Gray{
		Pix:    luma[:int(needed)],
		Stride: width,
		Rect:   image.Rect(0, 0, width, height),
	}
	return DecodeImage(gray)
}

// DecodeBytes decodes a PNG or JPEG image byte slice and extracts any embedded QR code.
func DecodeBytes(encoded []byte) (string, error) {
	if len(encoded) == 0 {
		return "", ErrEmptyFrame
	}
	if len(encoded) > maxQREncodedBytes {
		return "", ErrFrameTooLarge
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(encoded))
	if err != nil {
		return "", fmt.Errorf("qrscan: decode image config: %w", err)
	}
	if err := validateFrameDimensions(cfg.Width, cfg.Height); err != nil {
		return "", err
	}
	img, _, err := image.Decode(bytes.NewReader(encoded))
	if err != nil {
		return "", fmt.Errorf("qrscan: decode image bytes: %w", err)
	}
	return DecodeImage(img)
}

// EncodeQRImage synthesizes a standard ISO/IEC 18004 QR code image containing text,
// primarily used by unit tests and E2E frame-injection harnesses.
func EncodeQRImage(text string, size int) (image.Image, error) {
	if strings.TrimSpace(text) == "" {
		return nil, errors.New("qrscan: cannot encode empty QR text")
	}
	if size <= 0 {
		size = 320
	}
	writer := qrcode.NewQRCodeWriter()
	hints := map[gozxing.EncodeHintType]any{
		gozxing.EncodeHintType_CHARACTER_SET: "UTF-8",
		gozxing.EncodeHintType_MARGIN:        4,
	}
	matrix, err := writer.Encode(text, gozxing.BarcodeFormat_QR_CODE, size, size, hints)
	if err != nil {
		return nil, fmt.Errorf("qrscan: encode QR image: %w", err)
	}
	return matrix, nil
}
