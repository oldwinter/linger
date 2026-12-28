package localtools

import (
	"bytes"
	"encoding/binary"
	"encoding/xml"
	"errors"
	"io"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	maxDarwinInfoPlistBytes       = 1 << 20
	maxDarwinStringsFileBytes     = 256 << 10
	maxDarwinStringsDecodedBytes  = maxDarwinStringsFileBytes * 2
	maxDarwinPlistDepth           = 64
	maxDarwinPlistTokens          = 50000
	maxDarwinBplistObjects        = 65536
	maxDarwinBplistDictEntries    = 4096
	maxDarwinPlistValueBytes      = 4 << 10
	maxDarwinPlistDecodedBytes    = 32 << 10
	maxDarwinBplistDecodedObjects = 64
	darwinPlistMinDecodeCharge    = 64
	minWantedDarwinPlistKeyLen    = len("CFBundleName")
	maxWantedDarwinPlistKeyLen    = len("CFBundleDisplayName-macos")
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

type darwinXMLInputEncoding uint8

const (
	darwinXMLInputUTF8 darwinXMLInputEncoding = iota
	darwinXMLInputUTF16BE
	darwinXMLInputUTF16LE
)

var errUnsupportedDarwinXMLCharset = errors.New("unsupported darwin plist XML charset")

type utf16ToUTF8Reader struct {
	src        []byte
	pos        int
	order      binary.ByteOrder
	pending    [utf8.UTFMax]byte
	pendingIdx int
	pendingLen int
}

func (r *utf16ToUTF8Reader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	n := 0
	if r.pendingIdx < r.pendingLen {
		copied := copy(p, r.pending[r.pendingIdx:r.pendingLen])
		r.pendingIdx += copied
		n += copied
		if r.pendingIdx < r.pendingLen {
			return n, nil
		}
	}
	for r.pos+2 <= len(r.src) && n < len(p) {
		u1 := r.order.Uint16(r.src[r.pos : r.pos+2])
		step := 2
		var ch rune
		switch {
		case u1 < 0xD800 || u1 >= 0xE000:
			ch = rune(u1)
		case u1 < 0xDC00 && r.pos+4 <= len(r.src):
			u2 := r.order.Uint16(r.src[r.pos+2 : r.pos+4])
			if u2 >= 0xDC00 && u2 < 0xE000 {
				ch = utf16.DecodeRune(rune(u1), rune(u2))
				step = 4
			} else {
				ch = unicode.ReplacementChar
			}
		default:
			ch = unicode.ReplacementChar
		}
		rLen := utf8.RuneLen(ch)
		if n+rLen <= len(p) {
			n += utf8.EncodeRune(p[n:], ch)
			r.pos += step
			continue
		}
		if n > 0 {
			break
		}
		r.pendingLen = utf8.EncodeRune(r.pending[:], ch)
		r.pendingIdx = copy(p, r.pending[:r.pendingLen])
		r.pos += step
		return r.pendingIdx, nil
	}
	if n == 0 {
		return 0, io.EOF
	}
	return n, nil
}

func openDarwinXMLReader(data []byte) (io.Reader, darwinXMLInputEncoding, bool) {
	if len(data) >= 2 && data[0] == 0xFE && data[1] == 0xFF {
		if (len(data)-2)%2 != 0 {
			return nil, darwinXMLInputUTF8, false
		}
		return &utf16ToUTF8Reader{src: data[2:], order: binary.BigEndian}, darwinXMLInputUTF16BE, true
	}
	if len(data) >= 2 && data[0] == 0xFF && data[1] == 0xFE {
		if (len(data)-2)%2 != 0 {
			return nil, darwinXMLInputUTF8, false
		}
		return &utf16ToUTF8Reader{src: data[2:], order: binary.LittleEndian}, darwinXMLInputUTF16LE, true
	}
	return bytes.NewReader(bytes.TrimPrefix(data, []byte{0xEF, 0xBB, 0xBF})), darwinXMLInputUTF8, true
}

func darwinXMLCharsetReader(inputEncoding darwinXMLInputEncoding) func(charset string, input io.Reader) (io.Reader, error) {
	return func(charset string, input io.Reader) (io.Reader, error) {
		switch strings.ToLower(strings.TrimSpace(charset)) {
		case "utf-16", "utf16":
			if inputEncoding == darwinXMLInputUTF16BE || inputEncoding == darwinXMLInputUTF16LE {
				return input, nil
			}
		case "utf-16be", "utf16be":
			if inputEncoding == darwinXMLInputUTF16BE {
				return input, nil
			}
		case "utf-16le", "utf16le":
			if inputEncoding == darwinXMLInputUTF16LE {
				return input, nil
			}
		case "us-ascii", "ascii":
			if inputEncoding == darwinXMLInputUTF8 {
				return input, nil
			}
		}
		return nil, errUnsupportedDarwinXMLCharset
	}
}

func classifyDarwinStringsXMLPrefix(data []byte) (maybeXML, definiteXML bool) {
	reader, _, ok := openDarwinXMLReader(data)
	if !ok {
		return false, false
	}
	var (
		scratch   [64]byte
		prefixBuf [10]byte
	)
	prefix := prefixBuf[:0]
	for len(prefix) < cap(prefix) {
		n, err := reader.Read(scratch[:])
		for _, b := range scratch[:n] {
			if len(prefix) == 0 {
				if b == ' ' || b == '\t' || b == '\r' || b == '\n' {
					continue
				}
				if b != '<' {
					return false, false
				}
			}
			prefix = append(prefix, b)
			if len(prefix) == cap(prefix) {
				break
			}
		}
		if err != nil {
			break
		}
	}
	if len(prefix) == 0 || prefix[0] != '<' {
		return false, false
	}
	definite := bytes.HasPrefix(prefix, []byte("<?xml")) ||
		bytes.HasPrefix(prefix, []byte("<plist")) ||
		bytes.HasPrefix(prefix, []byte("<!DOCTYPE")) ||
		bytes.HasPrefix(prefix, []byte("<!--"))
	return true, definite
}

func parseDarwinXMLPlistStringMap(data []byte) (map[string]string, bool) {
	if len(data) == 0 || int64(len(data)) > maxDarwinInfoPlistBytes {
		return nil, false
	}
	reader, inputEncoding, ok := openDarwinXMLReader(data)
	if !ok {
		return nil, false
	}
	dec := xml.NewDecoder(reader)
	dec.Strict = true
	dec.CharsetReader = darwinXMLCharsetReader(inputEncoding)

	var (
		values       = make(map[string]string, 6)
		sawPlist     bool
		inRootDict   bool
		rootDictDone bool
		depth        int
		hasKey       bool
		currentKey   string
		tokens       int
		decodedBytes int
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
					wantedKey, ok := readDarwinXMLWantedKey(dec, &tokens)
					if !ok {
						return nil, false
					}
					depth--
					currentKey = wantedKey
					hasKey = true
					continue
				}
				if elem.Name.Local == "string" {
					if currentKey == "" {
						if !skipDarwinXMLElementText(dec, &tokens) {
							return nil, false
						}
						depth--
						hasKey = false
						continue
					}
					text, ok := readDarwinXMLElementText(dec, &tokens, maxDarwinPlistValueBytes)
					if !ok {
						return nil, false
					}
					depth--
					decodedBytes += max(len(text), darwinPlistMinDecodeCharge)
					if decodedBytes > maxDarwinPlistDecodedBytes {
						return nil, false
					}
					values[currentKey] = text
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
			if len(bytes.TrimSpace(elem)) != 0 {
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

func readDarwinXMLWantedKey(dec *xml.Decoder, tokens *int) (string, bool) {
	var (
		buf     [maxWantedDarwinPlistKeyLen]byte
		n       int
		tooLong bool
	)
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
			if tooLong {
				continue
			}
			if n+len(t) > len(buf) {
				tooLong = true
				continue
			}
			n += copy(buf[n:], t)
		case xml.EndElement:
			if tooLong {
				return "", true
			}
			wanted, _ := wantedDarwinPlistKeyBytes(buf[:n])
			return wanted, true
		case xml.StartElement:
			return "", false
		}
	}
}

func skipDarwinXMLElementText(dec *xml.Decoder, tokens *int) bool {
	for {
		tok, err := dec.Token()
		if err != nil {
			return false
		}
		*tokens++
		if *tokens > maxDarwinPlistTokens {
			return false
		}
		switch tok.(type) {
		case xml.EndElement:
			return true
		case xml.StartElement:
			return false
		}
	}
}

func readDarwinXMLElementText(dec *xml.Decoder, tokens *int, maxBytes int) (string, bool) {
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
			if buf.Len()+len(t) > maxBytes {
				return "", false
			}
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
		valCache     map[uint64]string
		decodedBytes int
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
		val, valOK := decodeBplistStringValue(data, valMeta, maxDarwinPlistValueBytes)
		if !valOK {
			return nil, false
		}
		if len(valCache) >= maxDarwinBplistDecodedObjects {
			return nil, false
		}
		decodedBytes += max(len(val), darwinPlistMinDecodeCharge)
		if decodedBytes > maxDarwinPlistDecodedBytes {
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
	if meta.count > uint64(maxBytes) {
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

func parseDarwinStringsFile(data []byte) map[string]string {
	if len(data) == 0 || int64(len(data)) > maxDarwinStringsFileBytes {
		return nil
	}
	if bytes.HasPrefix(data, []byte("bplist")) {
		if !bytes.HasPrefix(data, []byte("bplist00")) {
			return nil
		}
		values, ok := parseDarwinBinaryPlistStringMap(data)
		if !ok {
			return nil
		}
		return values
	}
	if len(data) >= 2 && ((data[0] == 0xFE && data[1] == 0xFF) || (data[0] == 0xFF && data[1] == 0xFE)) && len(data)%2 != 0 {
		return nil
	}
	if maybeXML, definiteXML := classifyDarwinStringsXMLPrefix(data); maybeXML {
		if values, ok := parseDarwinXMLPlistStringMap(data); ok {
			return values
		}
		if definiteXML {
			return nil
		}
	}
	text, ok := decodeDarwinStringsText(data)
	if !ok || text == "" {
		return nil
	}
	values := make(map[string]string, 4)
	pos := 0
	n := len(text)
	decodedBytes := 0
	for pos < n {
		pos = skipDarwinStringsWSAndComments(text, pos)
		if pos >= n {
			break
		}
		key, next, ok := readDarwinStringsWantedKey(text, pos)
		if !ok {
			break
		}
		pos = skipDarwinStringsWSAndComments(text, next)
		if pos >= n || text[pos] != '=' {
			break
		}
		pos = skipDarwinStringsWSAndComments(text, pos+1)
		if key == "" {
			next, ok = skipDarwinStringsToken(text, pos)
			if !ok {
				break
			}
		} else {
			val, valNext, valOK, oversized := readDarwinStringsValue(text, pos, maxDarwinPlistValueBytes)
			if oversized {
				return nil
			}
			if !valOK {
				break
			}
			decodedBytes += max(len(val), darwinPlistMinDecodeCharge)
			if decodedBytes > maxDarwinPlistDecodedBytes {
				return nil
			}
			values[key] = val
			next = valNext
		}
		pos = skipDarwinStringsWSAndComments(text, next)
		if pos < n && text[pos] == ';' {
			pos++
		}
	}
	return values
}

func decodeDarwinStringsText(data []byte) (string, bool) {
	if len(data) >= 2 && data[0] == 0xFE && data[1] == 0xFF {
		if len(data)%2 != 0 {
			return "", false
		}
		return decodeUTF16Bytes(data[2:], binary.BigEndian, maxDarwinStringsDecodedBytes)
	}
	if len(data) >= 2 && data[0] == 0xFF && data[1] == 0xFE {
		if len(data)%2 != 0 {
			return "", false
		}
		return decodeUTF16Bytes(data[2:], binary.LittleEndian, maxDarwinStringsDecodedBytes)
	}
	if bytes.HasPrefix(data, []byte{0xEF, 0xBB, 0xBF}) {
		data = data[3:]
	}
	return string(data), true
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

func decodeDarwinStringsEscape(s string, pos int) (r rune, isByte bool, b byte, nextPos int) {
	switch s[pos] {
	case 'n':
		return 0, true, '\n', pos + 1
	case 'r':
		return 0, true, '\r', pos + 1
	case 't':
		return 0, true, '\t', pos + 1
	case '\\', '"':
		return 0, true, s[pos], pos + 1
	case 'U', 'u':
		if pos+4 < len(s) {
			if code, err := strconv.ParseUint(s[pos+1:pos+5], 16, 16); err == nil {
				return rune(code), false, 0, pos + 5
			}
		}
		return 0, true, s[pos], pos + 1
	default:
		return 0, true, s[pos], pos + 1
	}
}

func readDarwinStringsWantedKey(s string, pos int) (key string, next int, ok bool) {
	n := len(s)
	if pos >= n {
		return "", pos, false
	}
	if s[pos] == '"' {
		pos++
		var (
			buf     [maxWantedDarwinPlistKeyLen]byte
			outLen  int
			tooLong bool
		)
		for pos < n {
			ch := s[pos]
			if ch == '"' {
				if tooLong {
					return "", pos + 1, true
				}
				wanted, _ := wantedDarwinPlistKeyBytes(buf[:outLen])
				return wanted, pos + 1, true
			}
			if ch == '\\' && pos+1 < n {
				r, isByte, b, nextPos := decodeDarwinStringsEscape(s, pos+1)
				if !tooLong {
					if isByte {
						if outLen < len(buf) {
							buf[outLen] = b
							outLen++
						} else {
							tooLong = true
						}
					} else {
						var enc [utf8.UTFMax]byte
						w := utf8.EncodeRune(enc[:], r)
						if outLen+w <= len(buf) {
							copy(buf[outLen:], enc[:w])
							outLen += w
						} else {
							tooLong = true
						}
					}
				}
				pos = nextPos
				continue
			}
			if !tooLong {
				if outLen < len(buf) {
					buf[outLen] = ch
					outLen++
				} else {
					tooLong = true
				}
			}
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
	raw := s[start:pos]
	if isWantedDarwinPlistKey(raw) {
		return raw, pos, true
	}
	return "", pos, true
}

func skipDarwinStringsToken(s string, pos int) (next int, ok bool) {
	n := len(s)
	if pos >= n {
		return pos, false
	}
	if s[pos] == '"' {
		pos++
		for pos < n {
			ch := s[pos]
			if ch == '"' {
				return pos + 1, true
			}
			if ch == '\\' && pos+1 < n {
				pos += 2
				continue
			}
			pos++
		}
		return pos, false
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
		return pos, false
	}
	return pos, true
}

func readDarwinStringsValue(s string, pos, maxBytes int) (val string, next int, ok, oversized bool) {
	n := len(s)
	if pos >= n {
		return "", pos, false, false
	}
	if s[pos] == '"' {
		pos++
		var buf strings.Builder
		for pos < n {
			ch := s[pos]
			if ch == '"' {
				return buf.String(), pos + 1, true, false
			}
			if ch == '\\' && pos+1 < n {
				r, isByte, b, nextPos := decodeDarwinStringsEscape(s, pos+1)
				if isByte {
					if buf.Len()+1 > maxBytes {
						return "", pos, false, true
					}
					buf.WriteByte(b)
				} else {
					rLen := utf8.RuneLen(r)
					if rLen < 0 {
						rLen = utf8.RuneLen(utf8.RuneError)
					}
					if buf.Len()+rLen > maxBytes {
						return "", pos, false, true
					}
					buf.WriteRune(r)
				}
				pos = nextPos
				continue
			}
			if buf.Len()+1 > maxBytes {
				return "", pos, false, true
			}
			buf.WriteByte(ch)
			pos++
		}
		return "", pos, false, false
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
		return "", pos, false, false
	}
	if pos-start > maxBytes {
		return "", pos, false, true
	}
	return s[start:pos], pos, true, false
}
