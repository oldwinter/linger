package herdr_test

import (
	"runtime"
	"strings"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/herdr"
)

func TestSanitizeTerminalTextCarriageReturnSemantics(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		raw  string
		want string
	}{
		{
			name: "overwrite_first_line",
			raw:  "step 1\rstep 2\r\rdone",
			want: "done",
		},
		{
			name: "preserve_scrollback_and_overwrite_current_line",
			raw:  "header\nprogress 10%\rprogress 50%\rprogress 100%\r\nnext\x07\x7f",
			want: "header\nprogress 100%\nnext",
		},
		{
			name: "ansi_and_utf8_with_cr",
			raw:  "\x1b]7501;state=working\x07\x1b[32m\u5b8c\u6210\x1b[0m\r\n\u52a0\u8f7d\u4e2d...\r\u5c31\u7eea \u2713\n\t\u7f29\u8fdb",
			want: "\u5b8c\u6210\n\u5c31\u7eea \u2713\n\t\u7f29\u8fdb",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := herdr.SanitizeTerminalText(tc.raw); got != tc.want {
				t.Fatalf("SanitizeTerminalText(%q) = %q, want %q", tc.raw, got, tc.want)
			}
		})
	}
}

func TestSanitizeTerminalTextProgressBarLinearAllocations(t *testing.T) {
	t.Parallel()
	// Regression test for #949: standalone CR spinners/progress bars must run in O(N)
	// time and memory instead of O(N*R) quadratic reallocations.
	scrollback := strings.Repeat("scrollback line with build output\n", 1500) // ~51 KiB
	var b strings.Builder
	b.WriteString(scrollback)
	for i := 0; i < 3000; i++ {
		b.WriteString("downloading 42%\r")
	}
	b.WriteString("download complete")
	raw := b.String()

	// Warm up once, then measure total heap allocation across the call.
	want := scrollback + "download complete"
	if got := herdr.SanitizeTerminalText(raw); got != want {
		t.Fatalf("unexpected sanitized output length %d, want %d", len(got), len(want))
	}

	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	got := herdr.SanitizeTerminalText(raw)
	runtime.ReadMemStats(&after)

	if got != want {
		t.Fatalf("unexpected sanitized output length %d, want %d", len(got), len(want))
	}
	allocated := after.TotalAlloc - before.TotalAlloc
	// Linear implementation allocates only the scratch []byte and returned string (~2x len(raw));
	// allow up to 10x headroom for -race instrumentation (vs ~1,735x before the fix).
	maxAllowed := uint64(len(raw)) * 10
	if allocated > maxAllowed {
		t.Fatalf("quadratic heap amplification in SanitizeTerminalText: input=%d bytes allocated=%d bytes (max allowed %d)", len(raw), allocated, maxAllowed)
	}
}
