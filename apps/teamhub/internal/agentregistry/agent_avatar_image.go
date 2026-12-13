package agentregistry

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"math"
	"strings"

	"golang.org/x/image/webp"
)

const (
	// AgentAvatarUploadMaxRawBytes bounds raw avatar image uploads accepted from Agent CLI.
	AgentAvatarUploadMaxRawBytes = 5 << 20
	// AgentAvatarUploadRequestMaxBytes bounds the JSON envelope carrying an Agent CLI avatar upload.
	AgentAvatarUploadRequestMaxBytes = 7 << 20

	agentAvatarTargetEdge   = 256
	agentAvatarMaxDimension = 4096
	agentAvatarMaxPixels    = int64(agentAvatarMaxDimension) * int64(agentAvatarMaxDimension)
	agentAvatarMaxRAMBytes  = 64 << 20
)

var (
	// ErrAgentAvatarInvalid reports a malformed avatar key, figure, color, or image payload.
	ErrAgentAvatarInvalid = errors.New("Agent avatar input is invalid")
	// ErrAgentAvatarImageTooLarge reports an uploaded image that exceeds size limits.
	ErrAgentAvatarImageTooLarge = errors.New("Agent avatar image exceeds size limit")

	pngMagicSignature   = []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}
	webpRIFFSignature   = []byte("RIFF")
	webpFormatSignature = []byte("WEBP")
)

// NormalizeUploadedAgentAvatarImage validates an uploaded JPEG, PNG, or WebP
// base64 data URL (up to 5 MiB raw), rejects polyglot/animated/oversized
// containers, decodes pixels to strip all EXIF/metadata, center-crops and
// re-encodes into a bounded static PNG/JPEG data URL (<= 128 KiB), and
// extracts a harmonious dominant primary hex color (without '#').
func NormalizeUploadedAgentAvatarImage(value string) (normalized string, dominantHex string, err error) {
	if value == "" {
		return "", "", nil
	}
	header, payload, ok := strings.Cut(value, ",")
	if !ok {
		return "", "", ErrAgentAvatarInvalid
	}
	var expectedFormat string
	switch header {
	case "data:image/png;base64":
		expectedFormat = "png"
	case "data:image/jpeg;base64":
		expectedFormat = "jpeg"
	case "data:image/webp;base64":
		expectedFormat = "webp"
	default:
		return "", "", ErrAgentAvatarInvalid
	}
	if payload == "" || strings.ContainsAny(payload, " \t\r\n") {
		return "", "", ErrAgentAvatarInvalid
	}
	if base64.StdEncoding.DecodedLen(len(payload)) > AgentAvatarUploadMaxRawBytes+3 {
		return "", "", ErrAgentAvatarImageTooLarge
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(payload)
	if err != nil || len(raw) == 0 {
		return "", "", ErrAgentAvatarInvalid
	}
	if len(raw) > AgentAvatarUploadMaxRawBytes {
		return "", "", ErrAgentAvatarImageTooLarge
	}

	switch expectedFormat {
	case "png":
		if !isSafePNGContainer(raw) {
			return "", "", ErrAgentAvatarInvalid
		}
	case "jpeg":
		if !isSafeJPEGContainer(raw) {
			return "", "", ErrAgentAvatarInvalid
		}
	case "webp":
		if !isSafeStaticWebPContainer(raw) {
			return "", "", ErrAgentAvatarInvalid
		}
	}

	cfg, err := decodeAvatarImageConfig(raw, expectedFormat)
	if err != nil {
		return "", "", ErrAgentAvatarInvalid
	}
	if cfg.Width < 1 || cfg.Height < 1 || cfg.Width > agentAvatarMaxDimension || cfg.Height > agentAvatarMaxDimension {
		return "", "", ErrAgentAvatarInvalid
	}
	pixels := int64(cfg.Width) * int64(cfg.Height)
	if pixels > agentAvatarMaxPixels || pixels*avatarColorModelBytesPerPixel(cfg.ColorModel) > agentAvatarMaxRAMBytes {
		return "", "", ErrAgentAvatarInvalid
	}
	decoded, err := decodeAvatarImage(raw, expectedFormat)
	if err != nil {
		return "", "", ErrAgentAvatarInvalid
	}

	cropped := centerCropSquare(decoded)
	dominantHex = ExtractDominantAvatarColorHex(cropped)

	preserveAlpha := (expectedFormat == "png" || expectedFormat == "webp") && imageHasTransparency(cropped)
	encoded, ok := encodeBoundedAvatarDataURL(cropped, preserveAlpha)
	if !ok {
		return "", "", ErrAgentAvatarImageTooLarge
	}
	return encoded, dominantHex, nil
}

func decodeAvatarImageConfig(raw []byte, expectedFormat string) (image.Config, error) {
	reader := io.LimitReader(bytes.NewReader(raw), AgentAvatarUploadMaxRawBytes)
	if expectedFormat == "webp" {
		return webp.DecodeConfig(reader)
	}
	cfg, format, err := image.DecodeConfig(reader)
	if err != nil || format != expectedFormat {
		return image.Config{}, ErrAgentAvatarInvalid
	}
	return cfg, nil
}

func decodeAvatarImage(raw []byte, expectedFormat string) (image.Image, error) {
	reader := io.LimitReader(bytes.NewReader(raw), AgentAvatarUploadMaxRawBytes)
	if expectedFormat == "webp" {
		return webp.Decode(reader)
	}
	decoded, format, err := image.Decode(reader)
	if err != nil || format != expectedFormat {
		return nil, ErrAgentAvatarInvalid
	}
	return decoded, nil
}

// ExtractDominantAvatarColorHex computes a clean, vibrant 6-digit uppercase hex
// color (without '#') representative of img, suitable for avatar tiles and
// outgoing chat bubbles.
func ExtractDominantAvatarColorHex(img image.Image) string {
	bounds := img.Bounds()
	w, h := bounds.Dx(), bounds.Dy()
	if w <= 0 || h <= 0 {
		return CanonicalAgentFigures[0].DefaultColor
	}
	// Sample a bounded grid across the image so even large images stay fast.
	stepX := max(1, w/48)
	stepY := max(1, h/48)

	// Bucket hues into 18 sectors (20 degrees each) weighted by saturation and
	// mid-range lightness so vivid brand accents win over white/gray backdrops.
	type bucket struct {
		weight float64
		sumR   float64
		sumG   float64
		sumB   float64
	}
	var buckets [18]bucket
	var fallback bucket

	for y := bounds.Min.Y; y < bounds.Max.Y; y += stepY {
		for x := bounds.Min.X; x < bounds.Max.X; x += stepX {
			r16, g16, b16, a16 := img.At(x, y).RGBA()
			if a16 < 0x8000 {
				continue
			}
			// Un-premultiply sRGB channels to [0, 1].
			alpha := float64(a16) / 65535.0
			r := clamp01((float64(r16) / 65535.0) / alpha)
			g := clamp01((float64(g16) / 65535.0) / alpha)
			b := clamp01((float64(b16) / 65535.0) / alpha)

			fallback.weight++
			fallback.sumR += r
			fallback.sumG += g
			fallback.sumB += b

			hue, sat, lit := rgbToHSL(r, g, b)
			if sat < 0.14 || lit < 0.12 || lit > 0.88 {
				continue
			}
			// Favor rich mid-tones (lightness near 0.45) and vivid saturation.
			litScore := 1.0 - math.Abs(lit-0.45)/0.45
			wPix := sat * sat * max(0.15, litScore)
			idx := int(math.Floor(hue/20.0)) % len(buckets)
			if idx < 0 {
				idx += len(buckets)
			}
			buckets[idx].weight += wPix
			buckets[idx].sumR += r * wPix
			buckets[idx].sumG += g * wPix
			buckets[idx].sumB += b * wPix
		}
	}

	best := -1
	var bestWeight float64
	for i := range buckets {
		if buckets[i].weight > bestWeight {
			best = i
			bestWeight = buckets[i].weight
		}
	}
	var chosenR, chosenG, chosenB float64
	switch {
	case best >= 0 && best < len(buckets):
		chosenR = buckets[best].sumR / buckets[best].weight
		chosenG = buckets[best].sumG / buckets[best].weight
		chosenB = buckets[best].sumB / buckets[best].weight
	case fallback.weight > 0:
		chosenR = fallback.sumR / fallback.weight
		chosenG = fallback.sumG / fallback.weight
		chosenB = fallback.sumB / fallback.weight
	default:
		return CanonicalAgentFigures[0].DefaultColor
	}

	// Keep the derived primary color within a comfortable, readable lightness band.
	hue, sat, lit := rgbToHSL(chosenR, chosenG, chosenB)
	if lit < 0.24 {
		lit = 0.24
	} else if lit > 0.62 {
		lit = 0.62
	}
	if sat > 0.72 {
		sat = 0.72
	}
	r, g, b := hslToRGB(hue, sat, lit)
	return fmt.Sprintf("%02X%02X%02X", uint8(math.Round(r*255)), uint8(math.Round(g*255)), uint8(math.Round(b*255)))
}

func encodeBoundedAvatarDataURL(cropped *image.NRGBA, preserveAlpha bool) (string, bool) {
	if preserveAlpha {
		for _, edge := range []int{agentAvatarTargetEdge, 192, 160, 128, 96} {
			resized := resizeSquareBilinear(cropped, min(edge, cropped.Bounds().Dx()))
			var buf bytes.Buffer
			enc := png.Encoder{CompressionLevel: png.BestCompression}
			if err := enc.Encode(&buf, resized); err != nil {
				continue
			}
			url := "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
			if len(url) <= agentAvatarImageMaxLength {
				return url, true
			}
		}
	}

	type jpegAttempt struct {
		edge    int
		quality int
	}
	attempts := []jpegAttempt{
		{agentAvatarTargetEdge, 88},
		{agentAvatarTargetEdge, 76},
		{agentAvatarTargetEdge, 65},
		{192, 75},
		{160, 72},
		{128, 68},
	}
	for _, attempt := range attempts {
		resized := resizeSquareBilinear(cropped, min(attempt.edge, cropped.Bounds().Dx()))
		var buf bytes.Buffer
		if err := jpeg.Encode(&buf, flattenAlphaOnWhite(resized), &jpeg.Options{Quality: attempt.quality}); err != nil {
			continue
		}
		url := "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
		if len(url) <= agentAvatarImageMaxLength {
			return url, true
		}
	}
	return "", false
}

func centerCropSquare(src image.Image) *image.NRGBA {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	side := min(w, h)
	startX := b.Min.X + (w-side)/2
	startY := b.Min.Y + (h-side)/2
	dst := image.NewNRGBA(image.Rect(0, 0, side, side))
	for y := range side {
		for x := range side {
			dst.Set(x, y, color.NRGBAModel.Convert(src.At(startX+x, startY+y)))
		}
	}
	return dst
}

func resizeSquareBilinear(src *image.NRGBA, targetEdge int) *image.NRGBA {
	srcEdge := src.Bounds().Dx()
	if targetEdge <= 0 || targetEdge >= srcEdge {
		return src
	}
	dst := image.NewNRGBA(image.Rect(0, 0, targetEdge, targetEdge))
	scale := float64(srcEdge) / float64(targetEdge)
	maxIdx := srcEdge - 1

	for y := range targetEdge {
		sy := (float64(y)+0.5)*scale - 0.5
		y0 := int(math.Floor(sy))
		y1 := y0 + 1
		fy := sy - float64(y0)
		if y0 < 0 {
			y0, y1, fy = 0, 0, 0
		} else if y1 > maxIdx {
			y0, y1, fy = maxIdx, maxIdx, 0
		}
		for x := range targetEdge {
			sx := (float64(x)+0.5)*scale - 0.5
			x0 := int(math.Floor(sx))
			x1 := x0 + 1
			fx := sx - float64(x0)
			if x0 < 0 {
				x0, x1, fx = 0, 0, 0
			} else if x1 > maxIdx {
				x0, x1, fx = maxIdx, maxIdx, 0
			}
			i00 := src.PixOffset(x0, y0)
			i10 := src.PixOffset(x1, y0)
			i01 := src.PixOffset(x0, y1)
			i11 := src.PixOffset(x1, y1)

			w00 := (1 - fx) * (1 - fy)
			w10 := fx * (1 - fy)
			w01 := (1 - fx) * fy
			w11 := fx * fy

			di := dst.PixOffset(x, y)
			for c := range 4 {
				val := float64(src.Pix[i00+c])*w00 +
					float64(src.Pix[i10+c])*w10 +
					float64(src.Pix[i01+c])*w01 +
					float64(src.Pix[i11+c])*w11
				dst.Pix[di+c] = uint8(math.Round(val))
			}
		}
	}
	return dst
}

func imageHasTransparency(img *image.NRGBA) bool {
	for i := 3; i < len(img.Pix); i += 4 {
		if img.Pix[i] < 0xFE {
			return true
		}
	}
	return false
}

func flattenAlphaOnWhite(src *image.NRGBA) *image.RGBA {
	b := src.Bounds()
	dst := image.NewRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	for y := range b.Dy() {
		for x := range b.Dx() {
			si := src.PixOffset(x, y)
			a := uint32(src.Pix[si+3])
			inv := 255 - a
			di := dst.PixOffset(x, y)
			dst.Pix[di] = uint8((uint32(src.Pix[si])*a + 255*inv) / 255)
			dst.Pix[di+1] = uint8((uint32(src.Pix[si+1])*a + 255*inv) / 255)
			dst.Pix[di+2] = uint8((uint32(src.Pix[si+2])*a + 255*inv) / 255)
			dst.Pix[di+3] = 255
		}
	}
	return dst
}

// isSafeStaticWebPContainer strictly checks RIFF/WEBP chunk boundaries,
// rejects trailing polyglot bytes, unknown chunks, animated WebP (ANIM/ANMF or
// VP8X animation flag), and oversized VP8X canvas declarations, and requires a
// single VP8 or VP8L bitstream chunk.
func isSafeStaticWebPContainer(raw []byte) bool {
	if len(raw) < 20 {
		return false
	}
	if !bytes.Equal(raw[:4], webpRIFFSignature) || !bytes.Equal(raw[8:12], webpFormatSignature) {
		return false
	}
	riffLen := uint64(binary.LittleEndian.Uint32(raw[4:8]))
	if riffLen < 12 || riffLen+8 != uint64(len(raw)) {
		return false
	}
	pos := 12
	chunkIdx := 0
	seenVP8X := false
	seenImage := false
	for pos < len(raw) {
		if len(raw)-pos < 8 {
			return false
		}
		fourCC := string(raw[pos : pos+4])
		chunkLen := uint64(binary.LittleEndian.Uint32(raw[pos+4 : pos+8]))
		bodyStart := pos + 8
		if chunkLen > uint64(len(raw)-bodyStart) {
			return false
		}
		body := raw[bodyStart : bodyStart+int(chunkLen)]
		switch fourCC {
		case "ANIM", "ANMF":
			return false
		case "VP8X":
			if chunkIdx != 0 || seenVP8X || chunkLen != 10 {
				return false
			}
			seenVP8X = true
			if body[0]&0x02 != 0 {
				return false
			}
			w := uint64(uint32(body[4])|uint32(body[5])<<8|uint32(body[6])<<16) + 1
			h := uint64(uint32(body[7])|uint32(body[8])<<8|uint32(body[9])<<16) + 1
			if w > agentAvatarMaxDimension || h > agentAvatarMaxDimension || int64(w)*int64(h) > agentAvatarMaxPixels {
				return false
			}
		case "VP8 ", "VP8L":
			if seenImage || chunkLen == 0 {
				return false
			}
			seenImage = true
		case "ALPH", "ICCP", "EXIF", "XMP ":
			if !seenVP8X {
				return false
			}
		default:
			return false
		}
		next := bodyStart + int(chunkLen)
		if chunkLen&1 == 1 && next < len(raw) {
			if raw[next] != 0 {
				return false
			}
			next++
		}
		pos = next
		chunkIdx++
	}
	return pos == len(raw) && seenImage
}

func isSafePNGContainer(data []byte) bool {
	if !bytes.HasPrefix(data, pngMagicSignature) {
		return false
	}
	offset := len(pngMagicSignature)
	for offset < len(data) {
		if len(data)-offset < 12 {
			return false
		}
		chunkLen := uint64(binary.BigEndian.Uint32(data[offset : offset+4]))
		if chunkLen > uint64(len(data)-offset-12) {
			return false
		}
		name := string(data[offset+4 : offset+8])
		for i := range 4 {
			ch := name[i]
			if (ch < 'A' || ch > 'Z') && (ch < 'a' || ch > 'z') {
				return false
			}
		}
		if name == "acTL" || name == "fcTL" || name == "fdAT" {
			return false
		}
		offset += 12 + int(chunkLen)
		if name == "IEND" {
			return chunkLen == 0 && offset == len(data)
		}
	}
	return false
}

func isSafeJPEGContainer(data []byte) bool {
	if len(data) < 4 || data[0] != 0xFF || data[1] != 0xD8 || data[2] != 0xFF {
		return false
	}
	pos := 2
	hasScan := false
	for pos < len(data) {
		if data[pos] != 0xFF {
			return false
		}
		for pos < len(data) && data[pos] == 0xFF {
			pos++
		}
		if pos >= len(data) {
			return false
		}
		tag := data[pos]
		pos++
		if tag == 0x00 || tag == 0xD8 {
			return false
		}
		if tag == 0xD9 {
			return hasScan && pos == len(data)
		}
		if tag == 0x01 || (tag >= 0xD0 && tag <= 0xD7) {
			continue
		}
		if len(data)-pos < 2 {
			return false
		}
		segSize := int(binary.BigEndian.Uint16(data[pos : pos+2]))
		if segSize < 2 || len(data)-pos < segSize {
			return false
		}
		pos += segSize
		if tag == 0xDA {
			hasScan = true
			pos = scanJPEGEntropy(data, pos)
			if pos < 0 {
				return false
			}
		}
	}
	return false
}

func scanJPEGEntropy(data []byte, start int) int {
	pos := start
	for pos < len(data) {
		if data[pos] != 0xFF {
			pos++
			continue
		}
		for pos < len(data) && data[pos] == 0xFF {
			pos++
		}
		if pos >= len(data) {
			return -1
		}
		m := data[pos]
		if m == 0x00 || (m >= 0xD0 && m <= 0xD7) {
			pos++
			continue
		}
		return pos - 1
	}
	return -1
}

func avatarColorModelBytesPerPixel(cm color.Model) int64 {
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

func clamp01(v float64) float64 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func rgbToHSL(r, g, b float64) (h, s, l float64) {
	maxC := max(r, max(g, b))
	minC := min(r, min(g, b))
	l = (maxC + minC) / 2
	d := maxC - minC
	if d == 0 {
		return 0, 0, l
	}
	if l > 0.5 {
		s = d / (2 - maxC - minC)
	} else {
		s = d / (maxC + minC)
	}
	switch maxC {
	case r:
		h = (g - b) / d
		if g < b {
			h += 6
		}
	case g:
		h = (b-r)/d + 2
	case b:
		h = (r-g)/d + 4
	}
	h *= 60
	return h, s, l
}

func hslToRGB(h, s, l float64) (r, g, b float64) {
	if s == 0 {
		return l, l, l
	}
	var q float64
	if l < 0.5 {
		q = l * (1 + s)
	} else {
		q = l + s - l*s
	}
	p := 2*l - q
	hk := math.Mod(h, 360) / 360
	if hk < 0 {
		hk++
	}
	hueToChannel := func(t float64) float64 {
		if t < 0 {
			t++
		}
		if t > 1 {
			t--
		}
		switch {
		case t < 1.0/6.0:
			return p + (q-p)*6*t
		case t < 0.5:
			return q
		case t < 2.0/3.0:
			return p + (q-p)*(2.0/3.0-t)*6
		default:
			return p
		}
	}
	return hueToChannel(hk + 1.0/3.0), hueToChannel(hk), hueToChannel(hk - 1.0/3.0)
}
