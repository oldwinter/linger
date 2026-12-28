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

func hasDarwinUTF16BOM(data []byte) bool {
	return len(data) >= 2 && ((data[0] == 0xFE && data[1] == 0xFF) || (data[0] == 0xFF && data[1] == 0xFE))
}

func bytesHasNonASCII(b []byte) bool {
	for _, ch := range b {
		if ch >= 0x80 {
			return true
		}
	}
	return false
}

func isDarwinXMLSpace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\r' || b == '\n'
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

func validateDarwinXMLDeclaredEncoding(inputEncoding darwinXMLInputEncoding, rawData []byte, declared string) bool {
	switch strings.ToLower(declared) {
	case "utf-16", "utf16":
		return inputEncoding == darwinXMLInputUTF16BE || inputEncoding == darwinXMLInputUTF16LE
	case "utf-16be", "utf16be":
		return inputEncoding == darwinXMLInputUTF16BE
	case "utf-16le", "utf16le":
		return inputEncoding == darwinXMLInputUTF16LE
	case "utf-8", "utf8":
		return inputEncoding == darwinXMLInputUTF8
	case "us-ascii", "ascii":
		return inputEncoding == darwinXMLInputUTF8 && !bytesHasNonASCII(rawData)
	default:
		return false
	}
}

func parseDarwinXMLDeclAttr(inst []byte, pos int, expectedName string) (val []byte, next int, ok bool) {
	if len(inst)-pos < len(expectedName) || string(inst[pos:pos+len(expectedName)]) != expectedName {
		return nil, pos, false
	}
	i := pos + len(expectedName)
	for i < len(inst) && isDarwinXMLSpace(inst[i]) {
		i++
	}
	if i >= len(inst) || inst[i] != '=' {
		return nil, pos, false
	}
	i++
	for i < len(inst) && isDarwinXMLSpace(inst[i]) {
		i++
	}
	if i >= len(inst) || (inst[i] != '"' && inst[i] != '\'') {
		return nil, pos, false
	}
	quote := inst[i]
	i++
	valStart := i
	for i < len(inst) && inst[i] != quote {
		i++
	}
	if i >= len(inst) {
		return nil, pos, false
	}
	return inst[valStart:i], i + 1, true
}

func isValidDarwinXMLVersionNum(v []byte) bool {
	if len(v) < 3 || v[0] != '1' || v[1] != '.' {
		return false
	}
	for _, b := range v[2:] {
		if b < '0' || b > '9' {
			return false
		}
	}
	return true
}

func isValidDarwinXMLEncName(v []byte) bool {
	if len(v) == 0 {
		return false
	}
	first := v[0]
	if (first < 'A' || first > 'Z') && (first < 'a' || first > 'z') {
		return false
	}
	for _, b := range v[1:] {
		isLetter := (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
		isDigit := b >= '0' && b <= '9'
		if !isLetter && !isDigit && b != '.' && b != '_' && b != '-' {
			return false
		}
	}
	return true
}

func validateDarwinXMLDecl(inst []byte, inputEncoding darwinXMLInputEncoding, rawData []byte) bool {
	ver, pos, ok := parseDarwinXMLDeclAttr(inst, 0, "version")
	if !ok || !isValidDarwinXMLVersionNum(ver) {
		return false
	}

	skipWS := func(p int) (next int, sawSpace bool) {
		for p < len(inst) && isDarwinXMLSpace(inst[p]) {
			p++
			sawSpace = true
		}
		return p, sawSpace
	}

	pos, sawSpace := skipWS(pos)
	if pos == len(inst) {
		return true
	}
	if !sawSpace {
		return false
	}

	if bytes.HasPrefix(inst[pos:], []byte("encoding")) {
		enc, nextPos, encOK := parseDarwinXMLDeclAttr(inst, pos, "encoding")
		if !encOK || !isValidDarwinXMLEncName(enc) {
			return false
		}
		if !validateDarwinXMLDeclaredEncoding(inputEncoding, rawData, string(enc)) {
			return false
		}
		pos, sawSpace = skipWS(nextPos)
		if pos == len(inst) {
			return true
		}
		if !sawSpace {
			return false
		}
	}

	if bytes.HasPrefix(inst[pos:], []byte("standalone")) {
		sd, nextPos, sdOK := parseDarwinXMLDeclAttr(inst, pos, "standalone")
		if !sdOK || (!bytes.Equal(sd, []byte("yes")) && !bytes.Equal(sd, []byte("no"))) {
			return false
		}
		pos, _ = skipWS(nextPos)
		return pos == len(inst)
	}

	return false
}

func darwinXMLCharsetReader(inputEncoding darwinXMLInputEncoding, rawData []byte) func(charset string, input io.Reader) (io.Reader, error) {
	return func(charset string, input io.Reader) (io.Reader, error) {
		if validateDarwinXMLDeclaredEncoding(inputEncoding, rawData, charset) {
			return input, nil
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
				if isDarwinXMLSpace(b) {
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
	definite := (len(prefix) >= 5 && bytes.EqualFold(prefix[:5], []byte("<?xml"))) ||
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
	dec.CharsetReader = darwinXMLCharsetReader(inputEncoding, data)

	var (
		values       = make(map[string]string, 6)
		sawXMLDecl   bool
		sawRootToken bool
		sawPlist     bool
		inRootDict   bool
		rootDictDone bool
		depth        int
		hasKey       bool
		currentKey   string
		tokens       int
		budget       darwinPlistDecodeBudget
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
		case xml.ProcInst:
			if strings.EqualFold(elem.Target, "xml") {
				if elem.Target != "xml" || sawXMLDecl || sawRootToken || sawPlist || depth != 0 || !validateDarwinXMLDecl(elem.Inst, inputEncoding, data) {
					return nil, false
				}
				sawXMLDecl = true
			}
			sawRootToken = true
		case xml.Comment, xml.Directive:
			sawRootToken = true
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
					maxValBytes, withinBudget := budget.nextValueLimit()
					if !withinBudget {
						return nil, false
					}
					text, ok := readDarwinXMLElementText(dec, &tokens, maxValBytes)
					if !ok {
						return nil, false
					}
					depth--
					if !budget.record(len(text)) {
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
		case xml.ProcInst:
			if strings.EqualFold(t.Target, "xml") {
				return "", false
			}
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
		switch t := tok.(type) {
		case xml.EndElement:
			return true
		case xml.StartElement:
			return false
		case xml.ProcInst:
			if strings.EqualFold(t.Target, "xml") {
				return false
			}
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
		case xml.ProcInst:
			if strings.EqualFold(t.Target, "xml") {
				return "", false
			}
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
		switch t := tok.(type) {
		case xml.StartElement:
			*depth++
			if *depth > maxDarwinPlistDepth {
				return false
			}
		case xml.EndElement:
			*depth--
		case xml.ProcInst:
			if strings.EqualFold(t.Target, "xml") {
				return false
			}
		}
	}
	return true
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
	if hasDarwinUTF16BOM(data) && len(data)%2 != 0 {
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
	var budget darwinPlistDecodeBudget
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
			maxValBytes, withinBudget := budget.nextValueLimit()
			if !withinBudget {
				return nil
			}
			val, valNext, valOK, oversized := readDarwinStringsValue(text, pos, maxValBytes)
			if oversized {
				return nil
			}
			if !valOK {
				break
			}
			if !budget.record(len(val)) {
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
		if ch == '=' || ch == ';' || isDarwinXMLSpace(ch) {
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
		if ch == '=' || ch == ';' || isDarwinXMLSpace(ch) {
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
		if ch == '=' || ch == ';' || isDarwinXMLSpace(ch) {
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
