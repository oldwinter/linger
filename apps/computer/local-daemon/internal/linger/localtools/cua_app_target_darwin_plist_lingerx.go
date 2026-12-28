package localtools

import (
	"bytes"
	"encoding/binary"
	"encoding/xml"
	"errors"
	"io"
	"strconv"
	"strings"
	"unicode/utf16"
)

const (
	maxDarwinInfoPlistBytes    = 1 << 20
	maxDarwinStringsFileBytes  = 256 << 10
	maxDarwinPlistDepth        = 64
	maxDarwinPlistTokens       = 50000
	maxDarwinBplistObjects     = 65536
	maxDarwinBplistDictEntries = 4096
)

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

func parseDarwinXMLPlistStringMap(data []byte) (map[string]string, bool) {
	trimmed := bytes.TrimPrefix(data, []byte{0xEF, 0xBB, 0xBF})
	dec := xml.NewDecoder(bytes.NewReader(trimmed))
	dec.Strict = true

	var (
		values       = make(map[string]string, 6)
		sawPlist     bool
		inRootDict   bool
		rootDictDone bool
		depth        int
		hasKey       bool
		currentKey   string
		tokens       int
	)
	for {
		tok, err := dec.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, false
		}
		tokens++
		if tokens > maxDarwinPlistTokens {
			return nil, false
		}
		switch elem := tok.(type) {
		case xml.StartElement:
			depth++
			if depth > maxDarwinPlistDepth {
				return nil, false
			}
			switch depth {
			case 1:
				if sawPlist || elem.Name.Local != "plist" {
					return nil, false
				}
				sawPlist = true
			case 2:
				if !sawPlist || rootDictDone || elem.Name.Local != "dict" {
					return nil, false
				}
				inRootDict = true
			case 3:
				if !inRootDict {
					return nil, false
				}
				if !hasKey {
					if elem.Name.Local != "key" {
						return nil, false
					}
					text, ok := readDarwinXMLElementText(dec, &tokens)
					if !ok {
						return nil, false
					}
					depth--
					currentKey = text
					hasKey = true
					continue
				}
				if elem.Name.Local == "string" {
					text, ok := readDarwinXMLElementText(dec, &tokens)
					if !ok {
						return nil, false
					}
					depth--
					if isWantedDarwinPlistKey(currentKey) {
						values[currentKey] = text
					}
					currentKey = ""
					hasKey = false
					continue
				}
				if !skipDarwinXMLElement(dec, &depth, &tokens) {
					return nil, false
				}
				currentKey = ""
				hasKey = false
			default:
				return nil, false
			}
		case xml.CharData:
			if strings.TrimSpace(string(elem)) != "" {
				return nil, false
			}
		case xml.EndElement:
			if depth == 2 && inRootDict {
				if hasKey {
					return nil, false
				}
				inRootDict = false
				rootDictDone = true
			}
			depth--
			if depth < 0 {
				return nil, false
			}
		}
	}
	if !sawPlist || !rootDictDone || depth != 0 || hasKey {
		return nil, false
	}
	return values, true
}

func readDarwinXMLElementText(dec *xml.Decoder, tokens *int) (string, bool) {
	var buf strings.Builder
	for {
		tok, err := dec.Token()
		if err != nil {
			return "", false
		}
		*tokens++
		if *tokens > maxDarwinPlistTokens {
			return "", false
		}
		switch t := tok.(type) {
		case xml.CharData:
			buf.Write(t)
		case xml.EndElement:
			return buf.String(), true
		case xml.StartElement:
			return "", false
		}
	}
}

func skipDarwinXMLElement(dec *xml.Decoder, depth, tokens *int) bool {
	targetDepth := *depth - 1
	for *depth > targetDepth {
		tok, err := dec.Token()
		if err != nil {
			return false
		}
		*tokens++
		if *tokens > maxDarwinPlistTokens {
			return false
		}
		switch tok.(type) {
		case xml.StartElement:
			*depth++
			if *depth > maxDarwinPlistDepth {
				return false
			}
		case xml.EndElement:
			*depth--
		}
	}
	return true
}

func parseDarwinBinaryPlistStringMap(data []byte) (map[string]string, bool) {
	if len(data) < 40 || !bytes.HasPrefix(data, []byte("bplist00")) {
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
		key, keyOK := readBplistString(data, keyOff, offsetTableOffset)
		if !keyOK || !isWantedDarwinPlistKey(key) {
			continue
		}
		valOff, valOffOK := bplistObjectOffset(data, offsetTableOffset, offsetIntSize, valRef)
		if !valOffOK {
			return nil, false
		}
		if val, valOK := readBplistString(data, valOff, offsetTableOffset); valOK {
			values[key] = val
		}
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

func readBplistString(data []byte, off, limit uint64) (string, bool) {
	if off >= limit {
		return "", false
	}
	marker := data[off]
	kind := marker & 0xF0
	count, pos, ok := readBplistLength(data, off+1, limit, marker&0x0F)
	if !ok || count > maxDarwinInfoPlistBytes {
		return "", false
	}
	switch kind {
	case 0x50, 0x70:
		if count > limit-pos {
			return "", false
		}
		return string(data[pos : pos+count]), true
	case 0x60:
		if count > (limit-pos)/2 {
			return "", false
		}
		units := make([]uint16, count)
		for i := uint64(0); i < count; i++ {
			units[i] = binary.BigEndian.Uint16(data[pos+i*2 : pos+i*2+2])
		}
		return string(utf16.Decode(units)), true
	default:
		return "", false
	}
}

func parseDarwinStringsFile(data []byte) map[string]string {
	if len(data) == 0 || int64(len(data)) > maxDarwinStringsFileBytes {
		return nil
	}
	if values, ok := parseDarwinPlistStringMap(data); ok {
		return values
	}
	text := decodeDarwinStringsText(data)
	if text == "" {
		return nil
	}
	values := make(map[string]string, 4)
	pos := 0
	n := len(text)
	for pos < n {
		pos = skipDarwinStringsWSAndComments(text, pos)
		if pos >= n {
			break
		}
		key, next, ok := readDarwinStringsToken(text, pos)
		if !ok {
			break
		}
		pos = skipDarwinStringsWSAndComments(text, next)
		if pos >= n || text[pos] != '=' {
			break
		}
		pos = skipDarwinStringsWSAndComments(text, pos+1)
		val, next, ok := readDarwinStringsToken(text, pos)
		if !ok {
			break
		}
		pos = skipDarwinStringsWSAndComments(text, next)
		if pos < n && text[pos] == ';' {
			pos++
		}
		if isWantedDarwinPlistKey(key) {
			values[key] = val
		}
	}
	return values
}

func decodeDarwinStringsText(data []byte) string {
	if len(data) >= 2 && data[0] == 0xFE && data[1] == 0xFF {
		return decodeDarwinUTF16(data[2:], binary.BigEndian)
	}
	if len(data) >= 2 && data[0] == 0xFF && data[1] == 0xFE {
		return decodeDarwinUTF16(data[2:], binary.LittleEndian)
	}
	if bytes.HasPrefix(data, []byte{0xEF, 0xBB, 0xBF}) {
		data = data[3:]
	}
	return string(data)
}

func decodeDarwinUTF16(b []byte, order binary.ByteOrder) string {
	count := len(b) / 2
	units := make([]uint16, count)
	for i := range count {
		units[i] = order.Uint16(b[i*2 : i*2+2])
	}
	return string(utf16.Decode(units))
}

func skipDarwinStringsWSAndComments(s string, pos int) int {
	n := len(s)
	for pos < n {
		switch s[pos] {
		case ' ', '\t', '\r', '\n':
			pos++
		case '/':
			if pos+1 < n && s[pos+1] == '/' {
				pos += 2
				for pos < n && s[pos] != '\n' {
					pos++
				}
				continue
			}
			if pos+1 < n && s[pos+1] == '*' {
				pos += 2
				for pos+1 < n && (s[pos] != '*' || s[pos+1] != '/') {
					pos++
				}
				if pos+1 < n {
					pos += 2
				} else {
					pos = n
				}
				continue
			}
			return pos
		default:
			return pos
		}
	}
	return pos
}

func readDarwinStringsToken(s string, pos int) (token string, next int, ok bool) {
	n := len(s)
	if pos >= n {
		return "", pos, false
	}
	if s[pos] == '"' {
		pos++
		var buf strings.Builder
		for pos < n {
			ch := s[pos]
			if ch == '"' {
				return buf.String(), pos + 1, true
			}
			if ch == '\\' && pos+1 < n {
				pos++
				switch s[pos] {
				case 'n':
					buf.WriteByte('\n')
				case 'r':
					buf.WriteByte('\r')
				case 't':
					buf.WriteByte('\t')
				case '\\', '"':
					buf.WriteByte(s[pos])
				case 'U', 'u':
					if pos+4 < n {
						if code, err := strconv.ParseUint(s[pos+1:pos+5], 16, 16); err == nil {
							buf.WriteRune(rune(code))
							pos += 4
						} else {
							buf.WriteByte(s[pos])
						}
					} else {
						buf.WriteByte(s[pos])
					}
				default:
					buf.WriteByte(s[pos])
				}
				pos++
				continue
			}
			buf.WriteByte(ch)
			pos++
		}
		return "", pos, false
	}
	start := pos
	for pos < n {
		ch := s[pos]
		if ch == '=' || ch == ';' || ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' {
			break
		}
		pos++
	}
	if pos == start {
		return "", pos, false
	}
	return s[start:pos], pos, true
}
