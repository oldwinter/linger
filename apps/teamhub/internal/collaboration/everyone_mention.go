package collaboration

import (
	"strings"
	"unicode"
	"unicode/utf8"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	everyoneKeywordASCII = "everyone"
	// Chinese alias for "@everyone" (Unicode escapes keep the repository English-only).
	everyoneKeywordZH = "\u6240\u6709\u4eba"
)

// HasEveryoneMention reports whether the Message's text segments contain a
// boundary-valid @everyone (ASCII case-insensitive) or Chinese @all-members
// mention outside Markdown fenced code blocks and inline code spans.
func HasEveryoneMention(segments []httpapi.MessageSegment) bool {
	var state markdownScanState
	for _, segment := range segments {
		discriminator, err := segment.Discriminator()
		if err != nil {
			continue
		}
		if discriminator != "text" {
			// Non-text segments (references, files, skills, etc.) break an
			// adjacent word run without entering or leaving a fenced block.
			state.atLineStart = false
			continue
		}
		textSeg, err := segment.AsTextSegment()
		if err != nil {
			continue
		}
		if state.scanForEveryoneMention(textSeg.Content) {
			return true
		}
	}
	return false
}

// TextHasEveryoneMention reports whether plain or Markdown text contains a
// boundary-valid @everyone mention outside code spans and fenced code blocks.
func TextHasEveryoneMention(text string) bool {
	state := markdownScanState{atLineStart: true}
	return state.scanForEveryoneMention(text)
}

type markdownScanState struct {
	initialized bool
	atLineStart bool
	inFence     bool
	fenceChar   byte
	fenceLen    int
}

func (s *markdownScanState) ensureInit() {
	if !s.initialized {
		s.initialized = true
		s.atLineStart = true
	}
}

func (s *markdownScanState) scanForEveryoneMention(text string) bool {
	s.ensureInit()
	i := 0
	for i < len(text) {
		if s.atLineStart {
			if next, handled := s.consumeFenceLine(text, i); handled {
				i = next
				continue
			}
			if s.inFence {
				i = skipToNextLine(text, i)
				s.atLineStart = true
				continue
			}
			s.atLineStart = false
		}
		if s.inFence {
			i = skipToNextLine(text, i)
			s.atLineStart = true
			continue
		}
		switch text[i] {
		case '\n':
			i++
			s.atLineStart = true
		case '`':
			i = consumeInlineCodeSpan(text, i)
		case '@':
			if matchLen := matchEveryoneTokenAt(text, i); matchLen > 0 {
				return true
			}
			i++
		default:
			_, size := utf8.DecodeRuneInString(text[i:])
			if size <= 0 {
				size = 1
			}
			i += size
		}
	}
	return false
}

func (s *markdownScanState) consumeFenceLine(text string, lineStart int) (int, bool) {
	pos := lineStart
	// Allow up to 3 leading spaces per CommonMark, plus optional blockquote markers.
	for {
		spaces := 0
		for pos < len(text) && text[pos] == ' ' && spaces < 3 {
			pos++
			spaces++
		}
		if pos < len(text) && text[pos] == '>' {
			pos++
			if pos < len(text) && text[pos] == ' ' {
				pos++
			}
			continue
		}
		break
	}
	if pos >= len(text) || (text[pos] != '`' && text[pos] != '~') {
		return lineStart, false
	}
	ch := text[pos]
	run := 0
	for pos+run < len(text) && text[pos+run] == ch {
		run++
	}
	if run < 3 {
		return lineStart, false
	}
	lineEnd := pos + run
	for lineEnd < len(text) && text[lineEnd] != '\n' {
		lineEnd++
	}
	rest := text[pos+run : lineEnd]
	if s.inFence {
		if ch == s.fenceChar && run >= s.fenceLen && strings.Trim(rest, " \t\r") == "" {
			s.inFence = false
			s.fenceChar = 0
			s.fenceLen = 0
			if lineEnd < len(text) && text[lineEnd] == '\n' {
				lineEnd++
			}
			s.atLineStart = true
			return lineEnd, true
		}
		return lineStart, false
	}
	// Backtick info strings cannot contain backticks in CommonMark.
	if ch == '`' && strings.ContainsRune(rest, '`') {
		return lineStart, false
	}
	s.inFence = true
	s.fenceChar = ch
	s.fenceLen = run
	if lineEnd < len(text) && text[lineEnd] == '\n' {
		lineEnd++
	}
	s.atLineStart = true
	return lineEnd, true
}

func skipToNextLine(text string, start int) int {
	nl := strings.IndexByte(text[start:], '\n')
	if nl < 0 {
		return len(text)
	}
	return start + nl + 1
}

// consumeInlineCodeSpan skips a CommonMark inline code span starting at index
// when a matching run of the exact same number of backticks closes it;
// otherwise it advances past the opening backtick run as literal text.
func consumeInlineCodeSpan(text string, start int) int {
	tickLen := 0
	for start+tickLen < len(text) && text[start+tickLen] == '`' {
		tickLen++
	}
	cursor := start + tickLen
	for cursor < len(text) {
		if text[cursor] != '`' {
			cursor++
			continue
		}
		closeLen := 0
		for cursor+closeLen < len(text) && text[cursor+closeLen] == '`' {
			closeLen++
		}
		if closeLen == tickLen {
			return cursor + closeLen
		}
		cursor += closeLen
	}
	return start + tickLen
}

func matchEveryoneTokenAt(text string, index int) int {
	if !startsEveryoneMentionToken(text, index) {
		return 0
	}
	rest := text[index+1:]
	if len(rest) >= len(everyoneKeywordASCII) && strings.EqualFold(rest[:len(everyoneKeywordASCII)], everyoneKeywordASCII) {
		after := index + 1 + len(everyoneKeywordASCII)
		if endsASCIIEveryoneMentionToken(text, after) {
			return 1 + len(everyoneKeywordASCII)
		}
	}
	if strings.HasPrefix(rest, everyoneKeywordZH) {
		after := index + 1 + len(everyoneKeywordZH)
		if endsZHEveryoneMentionToken(text, after) {
			return 1 + len(everyoneKeywordZH)
		}
	}
	return 0
}

// startsEveryoneMentionToken mirrors apps/web/src/features/teamhub/mention-boundary.ts:
// a token starts at index 0, after whitespace/punctuation, or after an unspaced
// script rune (Han/Hiragana/Katakana/Hangul/Thai), and never after a spaced
// word rune or address delimiter (_, @, /).
func startsEveryoneMentionToken(text string, index int) bool {
	if index <= 0 {
		return true
	}
	prev, _ := utf8.DecodeLastRuneInString(text[:index])
	if prev == utf8.RuneError {
		return true
	}
	if !isMentionWordRune(prev) {
		return true
	}
	return isUnspacedScriptRune(prev)
}

func endsASCIIEveryoneMentionToken(text string, after int) bool {
	if after >= len(text) {
		return true
	}
	next, size := utf8.DecodeRuneInString(text[after:])
	if next == utf8.RuneError {
		return true
	}
	if next == '@' || next == '/' || next == '_' {
		return false
	}
	if next == '.' || next == '-' {
		// Reject domains like "@everyone.com" or hyphenated identifiers like
		// "@everyone-team", while keeping sentence-ending periods valid.
		if after+size < len(text) {
			following, _ := utf8.DecodeRuneInString(text[after+size:])
			if unicode.IsLetter(following) || unicode.IsDigit(following) {
				return false
			}
		}
		return true
	}
	if isUnspacedScriptRune(next) {
		return true
	}
	if unicode.IsLetter(next) || unicode.IsMark(next) || unicode.IsNumber(next) {
		return false
	}
	return true
}

func endsZHEveryoneMentionToken(text string, after int) bool {
	if after >= len(text) {
		return true
	}
	next, size := utf8.DecodeRuneInString(text[after:])
	if next == utf8.RuneError {
		return true
	}
	if next == '@' || next == '/' || next == '_' {
		return false
	}
	if next == '.' && after+size < len(text) {
		following, _ := utf8.DecodeRuneInString(text[after+size:])
		if unicode.IsLetter(following) || unicode.IsDigit(following) {
			return false
		}
	}
	return true
}

func isMentionWordRune(r rune) bool {
	return r == '_' || r == '@' || r == '/' || unicode.IsLetter(r) || unicode.IsMark(r) || unicode.IsNumber(r)
}

func isUnspacedScriptRune(r rune) bool {
	return r == 0x30FC || r == 0xFF70 ||
		unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul, unicode.Thai)
}
