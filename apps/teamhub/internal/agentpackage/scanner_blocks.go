package agentpackage

import (
	"bytes"
	"compress/zlib"
	"errors"
	"io"
	"path"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/ledongthuc/pdf"
)

const (
	maxPDFZlibStreams       = 64
	maxPDFStreamDecodedSize = 512 * 1024
	maxPDFTotalDecodedSize  = 2 * 1024 * 1024
	maxPDFExtractedPages    = 50
)

var (
	pemPrivateKeyBeginPattern  = regexp.MustCompile(`(?i)-----BEGIN [A-Z0-9 _-]*(?:PRIVATE KEY|OPENSSH PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----`)
	pemPrivateKeyEndPattern    = regexp.MustCompile(`(?i)-----END [A-Z0-9 _-]*(?:PRIVATE KEY|OPENSSH PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----`)
	puttyPrivateKeyPattern     = regexp.MustCompile(`(?i)PuTTY-User-Key-File-[23]:`)
	pemHeaderLinePattern       = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9-]{0,31}:(?:\s.*)?$`)
	pemBase64BodyLinePattern   = regexp.MustCompile(`^[A-Za-z0-9+/=_-]+$`)
	pemUnterminatedBodyPattern = regexp.MustCompile(`^(?:[A-Za-z0-9+/=]{4,}|[A-Za-z0-9+/]*={1,2})$`)
	pgpChecksumLinePattern     = regexp.MustCompile(`^=[A-Za-z0-9+/]{4}$`)
	puttyHeaderLinePattern     = regexp.MustCompile(`^(?:Encryption|Comment|Public-Lines|Private-Lines|Private-MAC|Private-Hash|Key-Derivation|Argon2-[A-Za-z]+):`)
)

type pemPrivateKeyBlock struct {
	startLine int // 0-based inclusive
	endLine   int // 0-based inclusive
	startCol  int // byte offset on startLine
	endCol    int // byte offset on endLine
	length    int
}

func isPEMCommentPrefix(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return true
	}
	for _, ch := range trimmed {
		switch ch {
		case '#', '>', '/', '*', ' ', '\t':
		default:
			return false
		}
	}
	return true
}

func stripPEMLinePrefix(line, prefix string) string {
	trimmed := strings.TrimSpace(line)
	if prefix == "" {
		return trimmed
	}
	cleanPrefix := strings.TrimSpace(prefix)
	if cleanPrefix != "" && strings.HasPrefix(trimmed, cleanPrefix) {
		return strings.TrimSpace(strings.TrimPrefix(trimmed, cleanPrefix))
	}
	return trimmed
}

func findPEMPrivateKeyBlocks(lines []string) []pemPrivateKeyBlock {
	var blocks []pemPrivateKeyBlock
	for idx := 0; idx < len(lines); {
		line := lines[idx]
		if beginLoc := pemPrivateKeyBeginPattern.FindStringIndex(line); beginLoc != nil {
			// Single-line BEGIN ... END block.
			if endRel := pemPrivateKeyEndPattern.FindStringIndex(line[beginLoc[1]:]); endRel != nil {
				endCol := beginLoc[1] + endRel[1]
				blocks = append(blocks, pemPrivateKeyBlock{
					startLine: idx,
					endLine:   idx,
					startCol:  beginLoc[0],
					endCol:    endCol,
					length:    endCol - beginLoc[0],
				})
				idx++
				continue
			}

			prefix := ""
			if isPEMCommentPrefix(line[:beginLoc[0]]) {
				prefix = line[:beginLoc[0]]
			}
			foundEnd := false
			endLine := idx
			endCol := len(line)
			lastBodyLine := idx
			totalLen := len(line) - beginLoc[0]
			for j := idx + 1; j < len(lines); j++ {
				if pemPrivateKeyBeginPattern.MatchString(lines[j]) {
					break
				}
				if endLoc := pemPrivateKeyEndPattern.FindStringIndex(lines[j]); endLoc != nil {
					foundEnd = true
					endLine = j
					endCol = endLoc[1]
					totalLen += endCol
					break
				}
				cleaned := stripPEMLinePrefix(lines[j], prefix)
				if cleaned == "" {
					continue
				}
				if pemHeaderLinePattern.MatchString(cleaned) || pemBase64BodyLinePattern.MatchString(cleaned) || pgpChecksumLinePattern.MatchString(cleaned) {
					if pemHeaderLinePattern.MatchString(cleaned) || pemUnterminatedBodyPattern.MatchString(cleaned) || pgpChecksumLinePattern.MatchString(cleaned) {
						lastBodyLine = j
					}
					totalLen += len(cleaned)
					continue
				}
				break
			}
			if foundEnd {
				blocks = append(blocks, pemPrivateKeyBlock{
					startLine: idx,
					endLine:   endLine,
					startCol:  beginLoc[0],
					endCol:    endCol,
					length:    totalLen,
				})
				idx = endLine + 1
				continue
			}
			blocks = append(blocks, pemPrivateKeyBlock{
				startLine: idx,
				endLine:   lastBodyLine,
				startCol:  beginLoc[0],
				endCol:    len(lines[lastBodyLine]),
				length:    totalLen,
			})
			idx = lastBodyLine + 1
			continue
		}

		if puttyLoc := puttyPrivateKeyPattern.FindStringIndex(line); puttyLoc != nil {
			prefix := ""
			if isPEMCommentPrefix(line[:puttyLoc[0]]) {
				prefix = line[:puttyLoc[0]]
			}
			lastLine := idx
			totalLen := len(line) - puttyLoc[0]
			for j := idx + 1; j < len(lines); j++ {
				cleaned := stripPEMLinePrefix(lines[j], prefix)
				if cleaned == "" {
					break
				}
				if puttyHeaderLinePattern.MatchString(cleaned) || pemUnterminatedBodyPattern.MatchString(cleaned) {
					lastLine = j
					totalLen += len(cleaned)
					continue
				}
				break
			}
			blocks = append(blocks, pemPrivateKeyBlock{
				startLine: idx,
				endLine:   lastLine,
				startCol:  puttyLoc[0],
				endCol:    len(lines[lastLine]),
				length:    totalLen,
			})
			idx = lastLine + 1
			continue
		}

		idx++
	}
	return blocks
}

func isPDFBinaryAsset(filePath string, content []byte) bool {
	return isAllowedBinaryAssetPath(filePath) &&
		strings.ToLower(path.Ext(filePath)) == ".pdf" &&
		isValidAllowedBinaryContent(filePath, content)
}

func shouldSkipBinaryScan(filePath string, content []byte) bool {
	if strings.ToLower(path.Ext(filePath)) == ".pdf" {
		return false
	}
	if isAllowedBinaryAssetPath(filePath) && isValidAllowedBinaryContent(filePath, content) {
		return true
	}
	return false
}

func scanPDFContent(file string, raw []byte) []SecretFinding {
	var combined strings.Builder
	if printable := extractPrintableBinaryRuns(raw); printable != "" {
		combined.WriteString(printable)
		combined.WriteByte('\n')
	}
	if streamText := extractPDFZlibStreamText(raw); streamText != "" {
		combined.WriteString(streamText)
		combined.WriteByte('\n')
	}
	if parsedText := extractPDFParsedPlainText(raw); parsedText != "" {
		combined.WriteString(parsedText)
		combined.WriteByte('\n')
	}
	if combined.Len() == 0 {
		return nil
	}
	return ScanContent(file, combined.String())
}

func extractPrintableBinaryRuns(raw []byte) string {
	var sb strings.Builder
	sb.Grow(min(len(raw), maxPDFTotalDecodedSize))
	lastNewline := true
	for i := 0; i < len(raw) && sb.Len() < maxPDFTotalDecodedSize; {
		b := raw[i]
		if b == '\r' {
			if !lastNewline {
				sb.WriteByte('\n')
				lastNewline = true
			}
			if i+1 < len(raw) && raw[i+1] == '\n' {
				i += 2
			} else {
				i++
			}
			continue
		}
		if b == '\n' {
			if !lastNewline {
				sb.WriteByte('\n')
				lastNewline = true
			}
			i++
			continue
		}
		if b == '\t' || (b >= 0x20 && b <= 0x7e) {
			sb.WriteByte(b)
			lastNewline = false
			i++
			continue
		}
		if b >= 0x80 {
			r, size := utf8.DecodeRune(raw[i:])
			if r != utf8.RuneError && size > 1 && unicode.IsPrint(r) {
				sb.WriteRune(r)
				lastNewline = false
				i += size
				continue
			}
		}
		if !lastNewline {
			sb.WriteByte('\n')
			lastNewline = true
		}
		i++
	}
	return strings.TrimSpace(sb.String())
}

func extractPDFZlibStreamText(raw []byte) string {
	var sb strings.Builder
	streamMarker := []byte("stream")
	endStreamMarker := []byte("endstream")
	offset := 0
	streamsDecoded := 0
	totalDecoded := 0

	for offset < len(raw) && streamsDecoded < maxPDFZlibStreams && totalDecoded < maxPDFTotalDecodedSize {
		idx := bytes.Index(raw[offset:], streamMarker)
		if idx < 0 {
			break
		}
		start := offset + idx + len(streamMarker)
		// PDF stream keyword must be immediately followed by CRLF or LF (and not "endstream").
		if offset+idx >= 3 && bytes.Equal(raw[offset+idx-3:offset+idx], []byte("end")) {
			offset = start
			continue
		}
		if start < len(raw) && raw[start] == '\r' && start+1 < len(raw) && raw[start+1] == '\n' {
			start += 2
		} else if start < len(raw) && (raw[start] == '\n' || raw[start] == '\r') {
			start++
		} else {
			offset = start
			continue
		}
		endIdx := bytes.Index(raw[start:], endStreamMarker)
		if endIdx < 0 {
			break
		}
		chunk := bytes.TrimRight(raw[start:start+endIdx], "\r\n")
		offset = start + endIdx + len(endStreamMarker)
		if len(chunk) < 2 {
			continue
		}
		zr, err := zlib.NewReader(bytes.NewReader(chunk))
		if err != nil {
			continue
		}
		remaining := min(maxPDFStreamDecodedSize, maxPDFTotalDecodedSize-totalDecoded)
		decoded, readErr := io.ReadAll(io.LimitReader(zr, int64(remaining)))
		_ = zr.Close()
		if len(decoded) == 0 || (readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF)) {
			continue
		}
		streamsDecoded++
		totalDecoded += len(decoded)
		if text := extractPrintableBinaryRuns(decoded); text != "" {
			sb.WriteString(text)
			sb.WriteByte('\n')
		}
	}
	return strings.TrimSpace(sb.String())
}

func extractPDFParsedPlainText(raw []byte) (extracted string) {
	defer func() {
		if recover() != nil {
			extracted = ""
		}
	}()
	reader, err := pdf.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil || reader.NumPage() <= 0 || reader.NumPage() > maxPDFExtractedPages {
		return ""
	}
	var sb strings.Builder
	for page := 1; page <= reader.NumPage() && sb.Len() < maxPDFTotalDecodedSize; page++ {
		text, pageErr := reader.Page(page).GetPlainText(nil)
		if pageErr != nil {
			continue
		}
		if strings.TrimSpace(text) != "" {
			sb.WriteString(text)
			sb.WriteByte('\n')
		}
	}
	return strings.TrimSpace(sb.String())
}
