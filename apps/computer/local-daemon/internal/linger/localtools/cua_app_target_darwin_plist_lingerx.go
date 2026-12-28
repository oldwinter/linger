package localtools

import (
	"bytes"
	"encoding/binary"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	maxDarwinInfoPlistBytes      = 1 << 20
	maxDarwinStringsFileBytes    = 256 << 10
	maxDarwinStringsDecodedBytes = maxDarwinStringsFileBytes * 2
	maxDarwinPlistDepth          = 64
	maxDarwinPlistTokens         = 50000
	maxDarwinBplistObjects       = 65536
	maxDarwinBplistDictEntries   = 4096
	maxDarwinPlistValueBytes     = 4 << 10
	maxDarwinPlistDecodedBytes   = 32 << 10
	maxDarwinPlistDecodedObjects = 64
	darwinPlistMinDecodeCharge   = 64
	minWantedDarwinPlistKeyLen   = len("CFBundleName")
	maxWantedDarwinPlistKeyLen   = len("CFBundleDisplayName-macos")
)

type darwinPlistDecodeBudget struct {
	decodedObjects int
	decodedBytes   int
}

func (b *darwinPlistDecodeBudget) nextValueLimit() (int, bool) {
	if b.decodedObjects >= maxDarwinPlistDecodedObjects {
		return 0, false
	}
	remaining := maxDarwinPlistDecodedBytes - b.decodedBytes
	if remaining < darwinPlistMinDecodeCharge {
		return 0, false
	}
	return min(maxDarwinPlistValueBytes, remaining), true
}

func (b *darwinPlistDecodeBudget) record(valLen int) bool {
	b.decodedObjects++
	b.decodedBytes += max(valLen, darwinPlistMinDecodeCharge)
	return b.decodedObjects <= maxDarwinPlistDecodedObjects && b.decodedBytes <= maxDarwinPlistDecodedBytes
}

func sanitizeDarwinPlistString(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return ""
		}
	}
	return trimmed
}

func isWantedDarwinPlistKey(key string) bool {
	switch key {
	case "CFBundleIdentifier",
		"CFBundleDisplayName",
		"CFBundleDisplayName-macos",
		"CFBundleName",
		"CFBundleName-macos",
		"CFBundleExecutable":
		return true
	default:
		return false
	}
}

func wantedDarwinPlistKeyBytes(raw []byte) (string, bool) {
	if len(raw) < minWantedDarwinPlistKeyLen || len(raw) > maxWantedDarwinPlistKeyLen {
		return "", false
	}
	switch string(raw) {
	case "CFBundleIdentifier":
		return "CFBundleIdentifier", true
	case "CFBundleDisplayName":
		return "CFBundleDisplayName", true
	case "CFBundleDisplayName-macos":
		return "CFBundleDisplayName-macos", true
	case "CFBundleName":
		return "CFBundleName", true
	case "CFBundleName-macos":
		return "CFBundleName-macos", true
	case "CFBundleExecutable":
		return "CFBundleExecutable", true
	default:
		return "", false
	}
}

func needsDarwinPlutilFallback(data []byte) bool {
	if bytes.HasPrefix(data, []byte("bplist")) && !bytes.HasPrefix(data, []byte("bplist00")) {
		return true
	}
	trimmed := bytes.TrimSpace(bytes.TrimPrefix(data, []byte{0xEF, 0xBB, 0xBF}))
	return bytes.HasPrefix(trimmed, []byte("{"))
}

func parseDarwinPlistStringMap(data []byte) (map[string]string, bool) {
	if len(data) == 0 || int64(len(data)) > maxDarwinInfoPlistBytes {
		return nil, false
	}
	if bytes.HasPrefix(data, []byte("bplist00")) {
		return parseDarwinBinaryPlistStringMap(data)
	}
	return parseDarwinXMLPlistStringMap(data)
}

type bplistStringStatus uint8

const (
	bplistStringNotString bplistStringStatus = iota
	bplistStringMalformed
	bplistStringValid
)

type bplistStringMeta struct {
	kind  byte
	pos   uint64
	count uint64
}

func parseDarwinBinaryPlistStringMap(data []byte) (map[string]string, bool) {
	if len(data) < 40 || int64(len(data)) > maxDarwinInfoPlistBytes || !bytes.HasPrefix(data, []byte("bplist00")) {
		return nil, false
	}
	trailerStart := uint64(len(data) - 32)
	trailer := data[trailerStart:]
	offsetIntSize := int(trailer[6])
	objectRefSize := int(trailer[7])
	if !isValidBplistIntSize(offsetIntSize) || !isValidBplistIntSize(objectRefSize) {
		return nil, false
	}
	numObjects := binary.BigEndian.Uint64(trailer[8:16])
	topObject := binary.BigEndian.Uint64(trailer[16:24])
	offsetTableOffset := binary.BigEndian.Uint64(trailer[24:32])
	if numObjects == 0 || numObjects > maxDarwinBplistObjects || topObject >= numObjects {
		return nil, false
	}
	if offsetTableOffset < 8 || offsetTableOffset > trailerStart {
		return nil, false
	}
	offsetTableBytes := numObjects * uint64(offsetIntSize)
	if offsetTableBytes > trailerStart-offsetTableOffset {
		return nil, false
	}

	rootOff, ok := bplistObjectOffset(data, offsetTableOffset, offsetIntSize, topObject)
	if !ok {
		return nil, false
	}
	marker := data[rootOff]
	if (marker & 0xF0) != 0xD0 {
		return nil, false
	}
	count, pos, ok := readBplistLength(data, rootOff+1, offsetTableOffset, marker&0x0F)
	if !ok || count > maxDarwinBplistDictEntries {
		return nil, false
	}
	refsBytes := count * uint64(objectRefSize)
	if refsBytes > (offsetTableOffset-pos)/2 {
		return nil, false
	}
	keysStart := pos
	valsStart := pos + refsBytes
	values := make(map[string]string, 6)
	var (
		valCache map[uint64]string
		budget   darwinPlistDecodeBudget
	)
	for i := uint64(0); i < count; i++ {
		kPos := keysStart + i*uint64(objectRefSize)
		vPos := valsStart + i*uint64(objectRefSize)
		keyRef := readBplistUintBE(data[kPos : kPos+uint64(objectRefSize)])
		valRef := readBplistUintBE(data[vPos : vPos+uint64(objectRefSize)])
		if keyRef >= numObjects || valRef >= numObjects {
			return nil, false
		}
		keyOff, keyOffOK := bplistObjectOffset(data, offsetTableOffset, offsetIntSize, keyRef)
		if !keyOffOK {
			return nil, false
		}
		keyMeta, keyStatus := inspectBplistString(data, keyOff, offsetTableOffset)
		if keyStatus == bplistStringMalformed {
			return nil, false
		}
		if keyStatus != bplistStringValid {
			continue
		}
		key, wanted := matchBplistWantedKey(data, keyMeta)
		if !wanted {
			continue
		}
		valOff, valOffOK := bplistObjectOffset(data, offsetTableOffset, offsetIntSize, valRef)
		if !valOffOK {
			return nil, false
		}
		if cached, hit := valCache[valOff]; hit {
			values[key] = cached
			continue
		}
		valMeta, valStatus := inspectBplistString(data, valOff, offsetTableOffset)
		if valStatus == bplistStringMalformed {
			return nil, false
		}
		if valStatus != bplistStringValid {
			continue
		}
		maxValBytes, withinBudget := budget.nextValueLimit()
		if !withinBudget {
			return nil, false
		}
		val, valOK := decodeBplistStringValue(data, valMeta, maxValBytes)
		if !valOK {
			return nil, false
		}
		if !budget.record(len(val)) {
			return nil, false
		}
		if valCache == nil {
			valCache = make(map[uint64]string, 6)
		}
		valCache[valOff] = val
		values[key] = val
	}
	return values, true
}

func isValidBplistIntSize(n int) bool {
	return n == 1 || n == 2 || n == 4 || n == 8
}

func readBplistUintBE(b []byte) uint64 {
	var v uint64
	for _, ch := range b {
		v = (v << 8) | uint64(ch)
	}
	return v
}

func bplistObjectOffset(data []byte, offsetTableOffset uint64, offsetIntSize int, objRef uint64) (uint64, bool) {
	pos := offsetTableOffset + objRef*uint64(offsetIntSize)
	off := readBplistUintBE(data[pos : pos+uint64(offsetIntSize)])
	if off < 8 || off >= offsetTableOffset {
		return 0, false
	}
	return off, true
}

func readBplistLength(data []byte, pos, limit uint64, lowNibble byte) (length, nextPos uint64, ok bool) {
	if lowNibble < 0x0F {
		return uint64(lowNibble), pos, true
	}
	if pos >= limit {
		return 0, 0, false
	}
	intMarker := data[pos]
	pos++
	if (intMarker & 0xF0) != 0x10 {
		return 0, 0, false
	}
	pow := intMarker & 0x0F
	if pow > 3 {
		return 0, 0, false
	}
	byteLen := uint64(1) << pow
	if byteLen > limit-pos {
		return 0, 0, false
	}
	val := readBplistUintBE(data[pos : pos+byteLen])
	if byteLen == 8 && (val&(1<<63)) != 0 {
		return 0, 0, false
	}
	return val, pos + byteLen, true
}

func inspectBplistString(data []byte, off, limit uint64) (bplistStringMeta, bplistStringStatus) {
	if off >= limit {
		return bplistStringMeta{}, bplistStringMalformed
	}
	marker := data[off]
	kind := marker & 0xF0
	if kind != 0x50 && kind != 0x60 && kind != 0x70 {
		return bplistStringMeta{}, bplistStringNotString
	}
	count, pos, ok := readBplistLength(data, off+1, limit, marker&0x0F)
	if !ok {
		return bplistStringMeta{}, bplistStringMalformed
	}
	switch kind {
	case 0x50, 0x70:
		if count > limit-pos {
			return bplistStringMeta{}, bplistStringMalformed
		}
	case 0x60:
		if count > (limit-pos)/2 {
			return bplistStringMeta{}, bplistStringMalformed
		}
	}
	return bplistStringMeta{kind: kind, pos: pos, count: count}, bplistStringValid
}

func matchBplistWantedKey(data []byte, meta bplistStringMeta) (string, bool) {
	if meta.count < uint64(minWantedDarwinPlistKeyLen) || meta.count > uint64(maxWantedDarwinPlistKeyLen) {
		return "", false
	}
	switch meta.kind {
	case 0x50, 0x70:
		return wantedDarwinPlistKeyBytes(data[meta.pos : meta.pos+meta.count])
	case 0x60:
		var ascii [maxWantedDarwinPlistKeyLen]byte
		raw := data[meta.pos : meta.pos+meta.count*2]
		for i := range int(meta.count) {
			if raw[i*2] != 0 || raw[i*2+1] >= 0x80 {
				return "", false
			}
			ascii[i] = raw[i*2+1]
		}
		return wantedDarwinPlistKeyBytes(ascii[:meta.count])
	default:
		return "", false
	}
}

func decodeBplistStringValue(data []byte, meta bplistStringMeta, maxBytes int) (string, bool) {
	if maxBytes < 0 || meta.count > uint64(maxBytes) {
		return "", false
	}
	switch meta.kind {
	case 0x50, 0x70:
		return string(data[meta.pos : meta.pos+meta.count]), true
	case 0x60:
		return decodeUTF16Bytes(data[meta.pos:meta.pos+meta.count*2], binary.BigEndian, maxBytes)
	default:
		return "", false
	}
}

func decodeUTF16Bytes(b []byte, order binary.ByteOrder, maxOutBytes int) (string, bool) {
	if len(b)%2 != 0 {
		return "", false
	}
	n := len(b)
	if n == 0 {
		return "", true
	}
	if n/2 > maxOutBytes {
		return "", false
	}
	var buf strings.Builder
	buf.Grow(min(n/2, maxOutBytes))
	for i := 0; i < n; i += 2 {
		u1 := order.Uint16(b[i : i+2])
		var r rune
		switch {
		case u1 < 0xD800 || u1 >= 0xE000:
			r = rune(u1)
		case u1 < 0xDC00 && i+2 < n:
			u2 := order.Uint16(b[i+2 : i+4])
			if u2 >= 0xDC00 && u2 < 0xE000 {
				r = utf16.DecodeRune(rune(u1), rune(u2))
				i += 2
			} else {
				r = unicode.ReplacementChar
			}
		default:
			r = unicode.ReplacementChar
		}
		rLen := utf8.RuneLen(r)
		if buf.Len()+rLen > maxOutBytes {
			return "", false
		}
		buf.WriteRune(r)
	}
	return buf.String(), true
}
