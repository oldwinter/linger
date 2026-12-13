package corebridge

import (
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/herdr"
)

var paintEndsAtColumnOne = regexp.MustCompile(`\x1b\[[0-9]+;1H(\x1b\[[0-9;?]*[a-zA-Z])*$`)

// applyTerminalOutput retains scrollback above the redrawn viewport. The caller holds st.mu.
func (st *terminalsRuntimeState) applyTerminalOutput(out herdr.AttachOutput, clean string) (string, bool) {
	replace := out.Replace || out.RepaintRows > 0
	if out.Replace {
		st.attachBuffer = ""
	} else if out.RepaintRows > 0 {
		end := len(st.attachBuffer)
		for range out.RepaintRows {
			end = strings.LastIndexByte(st.attachBuffer[:end], '\n')
			if end < 0 {
				break
			}
		}
		st.attachBuffer = st.attachBuffer[:end+1]
		// A repaint positions the cursor on an empty next line without emitting a final CRLF.
		if clean != "" && !strings.HasSuffix(clean, "\n") && paintEndsAtColumnOne.MatchString(out.Text) {
			clean += "\n"
		}
	}
	st.attachBuffer += clean
	if len(st.attachBuffer) > maxTerminalAttachBufferBytes {
		trim := len(st.attachBuffer) - maxTerminalAttachBufferBytes
		for trim < len(st.attachBuffer) && !utf8.RuneStart(st.attachBuffer[trim]) {
			trim++
		}
		st.attachBuffer = st.attachBuffer[trim:]
	}
	if replace {
		return st.attachBuffer, true
	}
	return clean, false
}
