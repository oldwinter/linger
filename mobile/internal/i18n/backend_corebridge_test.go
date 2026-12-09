//go:build corebridge

package i18n

import (
	"math"
	"strings"
	"testing"
)

func TestCorebridgeICUQuotedBracesAndLargeFloats(t *testing.T) {
	tmpl := "{count, plural, one {'}' item} other {# items}}"
	if err := validateICUMessage(tmpl); err != nil {
		t.Fatalf("validateICUMessage(%q) failed: %v", tmpl, err)
	}
	gotOne, err := renderICUMessage(LocaleEN, tmpl, map[string]any{"count": 1}, "")
	if err != nil {
		t.Fatalf("renderICUMessage(one): %v", err)
	}
	if gotOne != "} item" {
		t.Fatalf("got %q, want %q", gotOne, "} item")
	}
	gotMany, err := renderICUMessage(LocaleEN, tmpl, map[string]any{"count": 3}, "")
	if err != nil {
		t.Fatalf("renderICUMessage(other): %v", err)
	}
	if gotMany != "3 items" {
		t.Fatalf("got %q, want %q", gotMany, "3 items")
	}

	// Apostrophe inside English contractions must not swallow subsequent braces.
	contraction := "{count, plural, one {Don't miss # item} other {Don't miss # items}}"
	if err := validateICUMessage(contraction); err != nil {
		t.Fatalf("validateICUMessage(contraction): %v", err)
	}

	// Large floats and +/-Inf must not overflow int64 to 9223372036854775807.
	_, hugeStr := toPluralNumber(1e30)
	if hugeStr == "9223372036854775807" || !strings.HasPrefix(hugeStr, "1000000") {
		t.Fatalf("toPluralNumber(1e30) = %q, expected non-overflow decimal string", hugeStr)
	}
	_, posInfStr := toPluralNumber(math.Inf(1))
	if posInfStr != "+Inf" {
		t.Fatalf("toPluralNumber(+Inf) = %q, want +Inf", posInfStr)
	}
	_, negInfStr := toPluralNumber(math.Inf(-1))
	if negInfStr != "-Inf" {
		t.Fatalf("toPluralNumber(-Inf) = %q, want -Inf", negInfStr)
	}
	_, nanStr := toPluralNumber(math.NaN())
	if nanStr != "NaN" {
		t.Fatalf("toPluralNumber(NaN) = %q, want NaN", nanStr)
	}
	_, huge32Str := toPluralNumber(float32(1e30))
	if huge32Str == "9223372036854775807" {
		t.Fatalf("toPluralNumber(float32(1e30)) overflowed to %q", huge32Str)
	}
}
