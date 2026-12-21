package unifiedgateway

import "strings"

const (
	thinkOpenTag  = "<think>"
	thinkCloseTag = "</think>"
)

// thinkSplitter incrementally splits inline <think>...</think> segments from
// streaming model deltas without leaking partial tag prefixes across chunk
// boundaries.
type thinkSplitter struct {
	inThink bool
	pending string
}

// Push feeds one text chunk and returns separated (reasoning, content) deltas.
func (s *thinkSplitter) Push(chunk string) (reasoning string, content string) {
	if chunk == "" {
		return "", ""
	}
	buf := s.pending + chunk
	s.pending = ""

	var rBuf, cBuf strings.Builder
	for len(buf) > 0 {
		if !s.inThink {
			idx := strings.Index(buf, thinkOpenTag)
			if idx >= 0 {
				if idx > 0 {
					cBuf.WriteString(buf[:idx])
				}
				buf = buf[idx+len(thinkOpenTag):]
				s.inThink = true
				continue
			}
			hold := partialTagSuffixLen(buf, thinkOpenTag)
			if hold > 0 {
				cBuf.WriteString(buf[:len(buf)-hold])
				s.pending = buf[len(buf)-hold:]
			} else {
				cBuf.WriteString(buf)
			}
			break
		}
		idx := strings.Index(buf, thinkCloseTag)
		if idx >= 0 {
			if idx > 0 {
				rBuf.WriteString(buf[:idx])
			}
			buf = buf[idx+len(thinkCloseTag):]
			s.inThink = false
			continue
		}
		hold := partialTagSuffixLen(buf, thinkCloseTag)
		if hold > 0 {
			rBuf.WriteString(buf[:len(buf)-hold])
			s.pending = buf[len(buf)-hold:]
		} else {
			rBuf.WriteString(buf)
		}
		break
	}
	return rBuf.String(), cBuf.String()
}

// Flush emits any remaining buffered bytes at stream EOF.
func (s *thinkSplitter) Flush() (reasoning string, content string) {
	if s.pending == "" {
		return "", ""
	}
	rem := s.pending
	s.pending = ""
	if s.inThink {
		return rem, ""
	}
	return "", rem
}

// partialTagSuffixLen returns the longest suffix of text that is a strict
// prefix of tag (so we hold it until the next chunk clarifies whether it
// completes the tag).
func partialTagSuffixLen(text, tag string) int {
	maxCheck := len(tag) - 1
	if len(text) < maxCheck {
		maxCheck = len(text)
	}
	for n := maxCheck; n >= 1; n-- {
		if strings.HasSuffix(text, tag[:n]) {
			return n
		}
	}
	return 0
}
