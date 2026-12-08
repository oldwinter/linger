package needsyouinbox

import (
	"strings"
	"testing"

	"pgregory.net/rapid"
)

// Regression commits: bb37a450b
func TestPropertyParseHerdrTerminalItemID(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		var raw string
		switch rapid.IntRange(0, 4).Draw(t, "shape") {
		case 0:
			// Completely arbitrary string.
			raw = rapid.String().Draw(t, "arbitrary")
		case 1:
			// Structured valid composite ID, possibly containing additional slashes in address.
			comp := rapid.StringMatching(`[A-Za-z0-9][A-Za-z0-9_-]{0,20}`).Draw(t, "comp")
			addrSegs := rapid.SliceOfN(rapid.StringMatching(`[A-Za-z0-9._-]{1,12}`), 1, 4).Draw(t, "addrSegs")
			raw = comp + "/" + strings.Join(addrSegs, "/")
		case 2:
			// Whitespace-padded around either segment or the slash delimiter.
			comp := rapid.StringMatching(`[A-Za-z0-9_-]{1,12}`).Draw(t, "comp")
			addr := rapid.StringMatching(`[A-Za-z0-9_/-]{1,12}`).Draw(t, "addr")
			ws := rapid.SampledFrom([]string{" ", "\t", "\n", "\r", "\u00a0"}).Draw(t, "ws")
			switch rapid.IntRange(0, 3).Draw(t, "wsPos") {
			case 0:
				raw = ws + comp + "/" + addr
			case 1:
				raw = comp + ws + "/" + addr
			case 2:
				raw = comp + "/" + ws + addr
			case 3:
				raw = comp + "/" + addr + ws
			}
		case 3:
			// Missing slash or empty segment.
			part := rapid.StringMatching(`[A-Za-z0-9_-]{0,16}`).Draw(t, "part")
			switch rapid.IntRange(0, 2).Draw(t, "missingKind") {
			case 0:
				raw = part
			case 1:
				raw = "/" + part
			case 2:
				raw = part + "/"
			}
		case 4:
			// Internal spaces inside segments (allowed iff no leading/trailing space).
			comp := rapid.StringMatching(`[A-Za-z0-9]+ [A-Za-z0-9]+`).Draw(t, "compInnerSpace")
			addr := rapid.StringMatching(`[A-Za-z0-9]+ [A-Za-z0-9]+`).Draw(t, "addrInnerSpace")
			raw = comp + "/" + addr
		}

		comp, addr, ok := parseHerdrTerminalItemID(raw)

		idx := strings.IndexByte(raw, '/')
		wantOK := false
		if idx > 0 && idx < len(raw)-1 {
			left := raw[:idx]
			right := raw[idx+1:]
			wantOK = strings.TrimSpace(left) == left && strings.TrimSpace(right) == right
		}

		if ok != wantOK {
			t.Fatalf("parseHerdrTerminalItemID(%q) ok=%v, want %v (comp=%q, addr=%q)", raw, ok, wantOK, comp, addr)
		}
		if ok {
			if comp == "" || addr == "" {
				t.Fatalf("parseHerdrTerminalItemID(%q) returned empty segment: comp=%q addr=%q", raw, comp, addr)
			}
			if comp+"/"+addr != raw {
				t.Fatalf("round-trip failed: %q + \"/\" + %q != %q", comp, addr, raw)
			}
			if strings.Contains(comp, "/") {
				t.Fatalf("computerID %q must not contain '/'", comp)
			}
			if strings.TrimSpace(comp) != comp || strings.TrimSpace(addr) != addr {
				t.Fatalf("parsed segments have leading/trailing whitespace: comp=%q addr=%q", comp, addr)
			}
		} else if comp != "" || addr != "" {
			t.Fatalf("failed parse returned non-empty segments: comp=%q addr=%q", comp, addr)
		}
	})
}
