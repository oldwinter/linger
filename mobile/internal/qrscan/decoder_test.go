package qrscan_test

import (
	"bytes"
	"errors"
	"image"
	"image/color"
	"image/png"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/qrscan"
)

func imageToGrayLuma(img image.Image, invert bool) (int, int, []byte) {
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	luma := make([]byte, w*h)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			g := color.GrayModel.Convert(img.At(b.Min.X+x, b.Min.Y+y)).(color.Gray).Y
			if invert {
				g = 255 - g
			}
			luma[y*w+x] = g
		}
	}
	return w, h, luma
}

func TestPureDecoderRoundTripGrayAndInverted(t *testing.T) {
	const want = "lingerx://pair?v=1&host=192.168.1.42&port=48210&tls=1&fp=AA11BB22CC33DD44EE55FF6600112233445566778899AABBCCDDEEFF00112233&code=123456&name=Studio+Mac"
	img, err := qrscan.EncodeQRImage(want, 360)
	if err != nil {
		t.Fatalf("EncodeQRImage: %v", err)
	}

	w, h, luma := imageToGrayLuma(img, false)
	got, err := qrscan.DecodeGray(w, h, luma)
	if err != nil {
		t.Fatalf("DecodeGray normal: %v", err)
	}
	if got != want {
		t.Fatalf("DecodeGray normal = %q, want %q", got, want)
	}

	// Dark-mode inverted luminance must also decode cleanly.
	_, _, inv := imageToGrayLuma(img, true)
	gotInv, err := qrscan.DecodeGray(w, h, inv)
	if err != nil {
		t.Fatalf("DecodeGray inverted: %v", err)
	}
	if gotInv != want {
		t.Fatalf("DecodeGray inverted = %q, want %q", gotInv, want)
	}

	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("png.Encode: %v", err)
	}
	gotPNG, err := qrscan.DecodeBytes(buf.Bytes())
	if err != nil {
		t.Fatalf("DecodeBytes: %v", err)
	}
	if gotPNG != want {
		t.Fatalf("DecodeBytes = %q, want %q", gotPNG, want)
	}
}

func TestPureDecoderRejectsInvalidAndBlankFrames(t *testing.T) {
	if _, err := qrscan.DecodeGray(0, 10, nil); !errors.Is(err, qrscan.ErrEmptyFrame) {
		t.Fatalf("zero width: got %v, want ErrEmptyFrame", err)
	}
	if _, err := qrscan.DecodeGray(16, 16, make([]byte, 10)); !errors.Is(err, qrscan.ErrEmptyFrame) {
		t.Fatalf("short luma: got %v, want ErrEmptyFrame", err)
	}
	if _, err := qrscan.DecodeGray(9000, 16, nil); !errors.Is(err, qrscan.ErrFrameTooLarge) {
		t.Fatalf("oversized dim: got %v, want ErrFrameTooLarge", err)
	}
	blank := make([]byte, 128*128)
	for i := range blank {
		blank[i] = 240
	}
	if _, err := qrscan.DecodeGray(128, 128, blank); !errors.Is(err, qrscan.ErrNoQRCode) {
		t.Fatalf("blank frame: got %v, want ErrNoQRCode", err)
	}
	if _, err := qrscan.DecodeBytes(nil); !errors.Is(err, qrscan.ErrEmptyFrame) {
		t.Fatalf("empty bytes: got %v, want ErrEmptyFrame", err)
	}
}

func TestPureDecoderPreservesRawWhitespaceAndCRLF(t *testing.T) {
	cases := []struct {
		name string
		raw  string
	}{
		{
			name: "trailing_crlf",
			raw:  "lingerx://pair?v=1&host=192.168.1.5&port=48210&tls=0&code=pair_ok\r\n",
		},
		{
			name: "leading_and_trailing_spaces",
			raw:  "  lingerx://pair?v=1&host=192.168.1.5&port=48210&tls=0&code=pair_ok  ",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			img, err := qrscan.EncodeQRImage(tc.raw, 360)
			if err != nil {
				t.Fatalf("EncodeQRImage: %v", err)
			}
			w, h, luma := imageToGrayLuma(img, false)
			gotGray, err := qrscan.DecodeGray(w, h, luma)
			if err != nil {
				t.Fatalf("DecodeGray: %v", err)
			}
			if gotGray != tc.raw {
				t.Fatalf("DecodeGray = %q, want raw %q", gotGray, tc.raw)
			}

			var buf bytes.Buffer
			if err := png.Encode(&buf, img); err != nil {
				t.Fatalf("png.Encode: %v", err)
			}
			gotPNG, err := qrscan.DecodeBytes(buf.Bytes())
			if err != nil {
				t.Fatalf("DecodeBytes: %v", err)
			}
			if gotPNG != tc.raw {
				t.Fatalf("DecodeBytes = %q, want raw %q", gotPNG, tc.raw)
			}
		})
	}
}
