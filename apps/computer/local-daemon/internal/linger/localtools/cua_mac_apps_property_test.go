package localtools

import (
	"bytes"
	"context"
	"errors"
	"math"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"pgregory.net/rapid"
)

// Commit 6ea5049d3: mac-window-id-and-app-bundle-path-validation.
func TestPropertyValidMacWindowID6ea5049d3(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		var w float64
		switch rapid.IntRange(0, 8).Draw(t, "case") {
		case 0:
			w = math.NaN()
		case 1:
			w = math.Inf(1)
		case 2:
			w = math.Inf(-1)
		case 3:
			// Valid integral boundary values and arbitrary uint32s >= 1.
			w = float64(rapid.Uint32Range(1, math.MaxUint32).Draw(t, "u32"))
		case 4:
			// Exact boundary values: -0.0, 0, 1, MaxUint32, MaxUint32+1, -1.
			w = rapid.SampledFrom([]float64{
				math.Copysign(0, -1), 0, 1, -1,
				float64(math.MaxUint32),
				float64(math.MaxUint32) + 1,
				float64(math.MaxUint32) * 2,
			}).Draw(t, "boundary")
		case 5:
			// Fractional number inside [1, MaxUint32].
			base := float64(rapid.IntRange(1, 100000).Draw(t, "base"))
			frac := rapid.Float64Range(0.0001, 0.9999).Draw(t, "frac")
			w = base + frac
		case 6:
			// Negative numbers.
			w = -rapid.Float64Range(0.0001, 1e12).Draw(t, "neg")
		case 7:
			// Numbers larger than MaxUint32.
			w = float64(math.MaxUint32) + rapid.Float64Range(1, 1e12).Draw(t, "over")
		default:
			w = rapid.Float64().Draw(t, "arb")
		}

		gotID, gotOK := validMacWindowID(w)
		wantOK := !math.IsNaN(w) && !math.IsInf(w, 0) && w >= 1 && w <= math.MaxUint32 && math.Trunc(w) == w

		if gotOK != wantOK {
			t.Fatalf("validMacWindowID(%v) ok=%v, want %v", w, gotOK, wantOK)
		}
		if wantOK {
			if gotID != uint32(w) {
				t.Fatalf("validMacWindowID(%v) id=%d, want %d", w, gotID, uint32(w))
			}
		} else if gotID != 0 {
			t.Fatalf("validMacWindowID(%v) rejected id=%d, want 0", w, gotID)
		}
	})
}

// Commit 6ea5049d3: mac-window-id-and-app-bundle-path-validation.
func TestPropertySanitizeMacAppBundlePath6ea5049d3(t *testing.T) {
	sanitizeSpec := func(raw string) string {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || strings.HasPrefix(trimmed, "-") || !filepath.IsAbs(trimmed) {
			return ""
		}
		for _, r := range trimmed {
			if r < 0x20 || r == 0x7f {
				return ""
			}
		}
		for _, seg := range strings.Split(filepath.ToSlash(trimmed), "/") {
			if seg == ".." {
				return ""
			}
		}
		cleaned := filepath.Clean(trimmed)
		if !strings.HasSuffix(strings.ToLower(cleaned), ".app") {
			return ""
		}
		return cleaned
	}

	absPrefix := "/Applications"
	if runtime.GOOS == "windows" {
		absPrefix = `C:\Applications`
	}

	rapid.Check(t, func(t *rapid.T) {
		var raw string
		switch rapid.IntRange(0, 9).Draw(t, "path_case") {
		case 0:
			// Valid absolute .app path with random casing and optional surrounding whitespace.
			name := rapid.StringMatching(`[A-Za-z0-9 _-]{1,20}`).Draw(t, "app_name")
			ext := rapid.SampledFrom([]string{".app", ".APP", ".App", ".aPp"}).Draw(t, "ext")
			padL := rapid.SampledFrom([]string{"", " ", "  ", "\t"}).Draw(t, "pad_l")
			padR := rapid.SampledFrom([]string{"", " ", "\n", "\r\n"}).Draw(t, "pad_r")
			raw = padL + absPrefix + "/" + name + ext + padR
		case 1:
			// Leading dash (flag injection).
			raw = rapid.SampledFrom([]string{"", " "}).Draw(t, "dash_pad") + "-" + rapid.StringMatching(`[a-z]{1,8}`).Draw(t, "flag") + ".app"
		case 2:
			// Relative path ending in .app.
			raw = rapid.StringMatching(`[A-Za-z0-9_-]{1,10}`).Draw(t, "rel") + "/Foo.app"
		case 3:
			// Path containing a ".." traversal segment.
			raw = absPrefix + "/../etc/" + rapid.StringMatching(`[A-Za-z]{1,8}`).Draw(t, "trav") + ".app"
		case 4:
			// Control bytes < 0x20 or 0x7f embedded inside path.
			ctrl := rapid.SampledFrom([]byte{0x00, 0x01, 0x07, 0x09, 0x0a, 0x0d, 0x1b, 0x1f, 0x7f}).Draw(t, "ctrl")
			raw = absPrefix + "/App" + string([]byte{ctrl}) + "Name.app"
		case 5:
			// Missing .app suffix.
			raw = absPrefix + "/" + rapid.StringMatching(`[A-Za-z0-9_-]{1,12}`).Draw(t, "noext") + rapid.SampledFrom([]string{"", ".exe", ".appx", ".app.bak"}).Draw(t, "bad_suf")
		case 6:
			// Redundant slashes / single-dot segments (no "..") should clean cleanly.
			raw = absPrefix + "//./Sub//" + rapid.StringMatching(`[A-Za-z0-9]{1,10}`).Draw(t, "clean_name") + ".app/"
		case 7:
			// Blank / whitespace only.
			raw = rapid.SampledFrom([]string{"", " ", "\t\r\n"}).Draw(t, "blank")
		case 8:
			// Leading dash after trimming even with trailing .app.
			raw = "  -e /Applications/Fake.app"
		default:
			raw = rapid.String().Draw(t, "arb")
		}

		got := sanitizeMacAppBundlePath(raw)
		want := sanitizeSpec(raw)
		if got != want {
			t.Fatalf("sanitizeMacAppBundlePath(%q) = %q, want %q", raw, got, want)
		}
	})
}

// Commit 6ea5049d3: mac-window-id-and-app-bundle-path-validation.
func TestPropertyRunBoundedCommandOutput6ea5049d3(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX /bin/sh helper")
	}
	rapid.Check(t, func(t *rapid.T) {
		maxBytes := int64(rapid.IntRange(1, 256).Draw(t, "max_bytes"))
		var outLen int
		switch rapid.IntRange(0, 4).Draw(t, "len_case") {
		case 0:
			outLen = 0
		case 1:
			outLen = int(maxBytes) - 1
		case 2:
			outLen = int(maxBytes)
		case 3:
			outLen = int(maxBytes) + 1
		default:
			outLen = int(maxBytes) + rapid.IntRange(2, 2048).Draw(t, "over")
		}

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		// Use POSIX sh built-in printf to emit exactly outLen space bytes in one process.
		out, err := runBoundedCommandOutput(ctx, maxBytes, "/bin/sh", "-c", `printf '%*s' "$1" ""`, "--", strconv.Itoa(outLen))
		if int64(outLen) > maxBytes {
			if !errors.Is(err, errCommandOutputTooLarge) {
				t.Fatalf("outLen=%d > maxBytes=%d: err=%v, want errCommandOutputTooLarge", outLen, maxBytes, err)
			}
			return
		}
		if err != nil {
			t.Fatalf("outLen=%d <= maxBytes=%d: unexpected err=%v", outLen, maxBytes, err)
		}
		want := bytes.Repeat([]byte{' '}, outLen)
		if !bytes.Equal(out, want) {
			t.Fatalf("outLen=%d: got %d bytes, want %d bytes", outLen, len(out), len(want))
		}
	})
}
