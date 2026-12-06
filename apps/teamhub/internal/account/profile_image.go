package account

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"strings"
)

const (
	maxProfileImageDataURLBytes = 524288
	maxProfileImageDecodedBytes = 393216
	maxProfileImageDim          = 2048
	maxProfileImagePixels       = int64(maxProfileImageDim) * int64(maxProfileImageDim)
	maxProfileImageDecodedRAM   = 16 << 20
	sanitizedJPEGQuality        = 85
)

var pngSignature = []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}

// Profile images are bounded thumbnails, stored with their owner-scoped profile.
func validProfileImage(value string) bool {
	_, ok := normalizeProfileImage(value)
	return ok
}

// normalizeProfileImage validates a profile image data URL against size,
// encoding, magic, pixel-memory, and container-boundary checks, and strips
// embedded EXIF/text/comment metadata by re-encoding when present.
func normalizeProfileImage(value string) (string, bool) {
	if value == "" {
		return "", true
	}
	if len(value) > maxProfileImageDataURLBytes {
		return "", false
	}
	header, encoded, ok := strings.Cut(value, ",")
	if !ok || (header != "data:image/jpeg;base64" && header != "data:image/png;base64") {
		return "", false
	}
	// Go's base64 decoder silently ignores CR/LF even in Strict mode; reject
	// any whitespace or line breaks to block data-URL smuggling.
	if encoded == "" || strings.ContainsAny(encoded, " \t\r\n") {
		return "", false
	}
	data, err := base64.StdEncoding.Strict().DecodeString(encoded)
	if err != nil || len(data) == 0 || len(data) > maxProfileImageDecodedBytes {
		return "", false
	}
	var expectedFormat string
	var hasMetadata bool
	switch header {
	case "data:image/png;base64":
		expectedFormat = "png"
		hasMetadata, ok = inspectPNG(data)
	case "data:image/jpeg;base64":
		expectedFormat = "jpeg"
		hasMetadata, ok = inspectJPEG(data)
	default:
		return "", false
	}
	if !ok {
		return "", false
	}
	config, format, err := image.DecodeConfig(io.LimitReader(bytes.NewReader(data), maxProfileImageDecodedBytes))
	if err != nil || format != expectedFormat {
		return "", false
	}
	if config.Width < 1 || config.Height < 1 || config.Width > maxProfileImageDim || config.Height > maxProfileImageDim {
		return "", false
	}
	pixels := int64(config.Width) * int64(config.Height)
	if pixels > maxProfileImagePixels || pixels*imageColorModelBytesPerPixel(config.ColorModel) > maxProfileImageDecodedRAM {
		return "", false
	}
	decoded, decodedFormat, err := image.Decode(io.LimitReader(bytes.NewReader(data), maxProfileImageDecodedBytes))
	if err != nil || decodedFormat != expectedFormat {
		return "", false
	}
	if !hasMetadata {
		return value, true
	}
	var sanitized bytes.Buffer
	switch expectedFormat {
	case "png":
		if err := png.Encode(&sanitized, decoded); err != nil {
			return "", false
		}
	case "jpeg":
		if err := jpeg.Encode(&sanitized, decoded, &jpeg.Options{Quality: sanitizedJPEGQuality}); err != nil {
			return "", false
		}
	default:
		return "", false
	}
	out := header + "," + base64.StdEncoding.EncodeToString(sanitized.Bytes())
	if len(out) > maxProfileImageDataURLBytes {
		return "", false
	}
	return out, true
}

func imageColorModelBytesPerPixel(cm color.Model) int64 {
	switch cm {
	case color.RGBA64Model, color.NRGBA64Model:
		return 8
	case color.RGBAModel, color.NRGBAModel, color.YCbCrModel, color.NYCbCrAModel, color.CMYKModel:
		return 4
	case color.Gray16Model, color.Alpha16Model:
		return 2
	case color.GrayModel, color.AlphaModel:
		return 1
	}
	if _, isPalette := cm.(color.Palette); isPalette {
		return 1
	}
	return 8
}

// inspectPNG verifies the PNG signature, chunk framing, absence of APNG
// animation chunks, and absence of trailing polyglot bytes after IEND.
func inspectPNG(data []byte) (hasMetadata bool, ok bool) {
	if !bytes.HasPrefix(data, pngSignature) {
		return false, false
	}
	offset := len(pngSignature)
	for offset < len(data) {
		if len(data)-offset < 12 {
			return false, false
		}
		chunkLen := uint64(binary.BigEndian.Uint32(data[offset : offset+4]))
		if chunkLen > uint64(len(data)-offset-12) {
			return false, false
		}
		chunkType := data[offset+4 : offset+8]
		for _, b := range chunkType {
			if (b < 'A' || b > 'Z') && (b < 'a' || b > 'z') {
				return false, false
			}
		}
		name := string(chunkType)
		switch name {
		case "acTL", "fcTL", "fdAT":
			return false, false
		case "tEXt", "zTXt", "iTXt", "eXIf":
			hasMetadata = true
		}
		offset += 12 + int(chunkLen)
		if name == "IEND" {
			return hasMetadata, chunkLen == 0 && offset == len(data)
		}
	}
	return false, false
}

// inspectJPEG verifies JPEG SOI/EOI framing, rejects trailing polyglot bytes
// after EOI, and flags EXIF/XMP/IPTC/comment segments for re-encoding.
func inspectJPEG(data []byte) (hasMetadata bool, ok bool) {
	if len(data) < 4 || data[0] != 0xff || data[1] != 0xd8 || data[2] != 0xff {
		return false, false
	}
	offset := 2
	sawSOS := false
	for offset < len(data) {
		if data[offset] != 0xff {
			return false, false
		}
		for offset < len(data) && data[offset] == 0xff {
			offset++
		}
		if offset >= len(data) {
			return false, false
		}
		marker := data[offset]
		offset++
		if marker == 0x00 || marker == 0xd8 {
			return false, false
		}
		if marker == 0xd9 {
			return hasMetadata, sawSOS && offset == len(data)
		}
		if marker == 0x01 || (marker >= 0xd0 && marker <= 0xd7) {
			continue
		}
		if len(data)-offset < 2 {
			return false, false
		}
		segLen := int(binary.BigEndian.Uint16(data[offset : offset+2]))
		if segLen < 2 || len(data)-offset < segLen {
			return false, false
		}
		if (marker >= 0xe1 && marker <= 0xef) || marker == 0xfe {
			hasMetadata = true
		}
		offset += segLen
		if marker == 0xda {
			sawSOS = true
			for offset < len(data) {
				if data[offset] != 0xff {
					offset++
					continue
				}
				for offset < len(data) && data[offset] == 0xff {
					offset++
				}
				if offset >= len(data) {
					return false, false
				}
				next := data[offset]
				if next == 0x00 || (next >= 0xd0 && next <= 0xd7) {
					offset++
					continue
				}
				offset--
				break
			}
		}
	}
	return false, false
}
