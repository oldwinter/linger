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
	"github.com/makiuchi-d/gozxing/qrcode"
)

var (
	// ErrEmptyFrame indicates a nil or zero-sized image frame was supplied.
	ErrEmptyFrame = errors.New("qrscan: empty image frame")
	// ErrNoQRCode indicates no decodable QR code was detected in the frame.
	ErrNoQRCode = errors.New("qrscan: no QR code found in frame")
)

var qrDecodeHints = map[gozxing.DecodeHintType]any{
	gozxing.DecodeHintType_TRY_HARDER:    true,
	gozxing.DecodeHintType_CHARACTER_SET: "UTF-8",
	gozxing.DecodeHintType_POSSIBLE_FORMATS: []gozxing.BarcodeFormat{
		gozxing.BarcodeFormat_QR_CODE,
	},
}

// DecodeImage attempts to decode a QR code from img using pure-Go gozxing.
// It tries standard polarity with HybridBinarizer, inverted polarity (for dark-mode
// displays), and GlobalHistogramBinarizer as a fallback for glare/low-contrast frames.
func DecodeImage(img image.Image) (string, error) {
	if img == nil {
		return "", ErrEmptyFrame
	}
	b := img.Bounds()
	if b.Dx() <= 0 || b.Dy() <= 0 {
		return "", ErrEmptyFrame
	}

	source := gozxing.NewLuminanceSourceFromImage(img)
	reader := qrcode.NewQRCodeReader()

	attempts := []gozxing.Binarizer{
		gozxing.NewHybridBinarizer(source),
		gozxing.NewHybridBinarizer(source.Invert()),
		gozxing.NewGlobalHistgramBinarizer(source),
	}
	for _, bin := range attempts {
		bmp, err := gozxing.NewBinaryBitmap(bin)
		if err != nil {
			continue
		}
		res, err := reader.Decode(bmp, qrDecodeHints)
		reader.Reset()
		if err == nil && res != nil {
			if txt := strings.TrimSpace(res.GetText()); txt != "" {
				return txt, nil
			}
		}
	}
	return "", ErrNoQRCode
}

// DecodeGray decodes a QR code directly from an 8-bit grayscale luminance buffer
// (such as an Android CameraX Y-plane).
func DecodeGray(width, height int, luma []byte) (string, error) {
	if width <= 0 || height <= 0 || len(luma) < width*height {
		return "", ErrEmptyFrame
	}
	gray := &image.Gray{
		Pix:    luma[:width*height],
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
