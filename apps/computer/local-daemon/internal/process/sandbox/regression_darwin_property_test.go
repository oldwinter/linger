//go:build darwin

package sandbox

import (
	"fmt"
	"strings"
	"testing"

	"pgregory.net/rapid"
)

// TestPropertyDarwinSeatbeltLiteralAndDeviceRules verifies default-deny
// Seatbelt literal and device rules.
func TestPropertyDarwinSeatbeltLiteralAndDeviceRules(t *testing.T) {
	t.Parallel()

	requiredSweepDevices := []string{
		`(literal "/dev/null")`,
		`(literal "/dev/zero")`,
		`(literal "/dev/tty")`,
		`(literal "/dev/stdout")`,
		`(literal "/dev/stderr")`,
		`(subpath "/dev/fd")`,
	}

	rapid.Check(t, func(t *rapid.T) {
		mkUniquePaths := func(prefix string) []string {
			n := rapid.IntRange(1, 3).Draw(t, prefix+"Count")
			out := make([]string, 0, n)
			for i := range n {
				leaf := rapid.StringMatching(`^[a-z0-9_-]{1,10}$`).Draw(t, fmt.Sprintf("%s_%d", prefix, i))
				out = append(out, fmt.Sprintf("/tmp/linger-sbpl-%s-%d-%s", prefix, i, leaf))
			}
			return out
		}

		policy := Policy{
			ReadOnlySweep: rapid.Bool().Draw(t, "readOnlySweep"),
			WritablePaths: mkUniquePaths("write"),
			ReadOnlyPaths: mkUniquePaths("ro"),
			DeniedPaths:   mkUniquePaths("deny"),
		}

		profile, err := BuildSeatbeltProfile(policy)
		if err != nil {
			t.Fatalf("BuildSeatbeltProfile(%+v) failed: %v", policy, err)
		}

		if !strings.HasPrefix(profile, "(version 1)\n(deny default)\n") || strings.Contains(profile, "(allow default)") {
			t.Fatalf("profile missing SBPL header:\n%s", profile)
		}

		var lastWritableIdx int
		if policy.ReadOnlySweep {
			for _, devRule := range requiredSweepDevices {
				if !strings.Contains(profile, devRule) {
					t.Fatalf("ReadOnlySweep profile missing device write rule %s:\n%s", devRule, profile)
				}
			}
			for _, p := range expandDarwinPaths(policy.WritablePaths) {
				sub := fmt.Sprintf("(subpath %q)", sbplEscape(p))
				lit := fmt.Sprintf("(literal %q)", sbplEscape(p))
				subIdx := strings.Index(profile, sub)
				litIdx := strings.Index(profile, lit)
				if subIdx < 0 || litIdx < 0 {
					t.Fatalf("ReadOnlySweep profile missing writable subpath/literal for %q:\n%s", p, profile)
				}
				if subIdx > lastWritableIdx {
					lastWritableIdx = subIdx
				}
				if litIdx > lastWritableIdx {
					lastWritableIdx = litIdx
				}
			}
		}

		firstReadOnlyIdx := len(profile)
		lastReadOnlyIdx := -1
		for _, p := range expandDarwinPaths(policy.ReadOnlyPaths) {
			rule := fmt.Sprintf("(deny file-write* (subpath %q) (literal %q))", sbplEscape(p), sbplEscape(p))
			idx := strings.Index(profile, rule)
			if idx < 0 {
				t.Fatalf("profile missing ReadOnlyPaths rule %q:\n%s", rule, profile)
			}
			if idx < firstReadOnlyIdx {
				firstReadOnlyIdx = idx
			}
			if idx > lastReadOnlyIdx {
				lastReadOnlyIdx = idx
			}
		}

		firstDeniedIdx := len(profile)
		for _, p := range expandDarwinPaths(policy.DeniedPaths) {
			subRule := fmt.Sprintf("(deny file-read* file-write* (subpath %q))", sbplEscape(p))
			litRule := fmt.Sprintf("(deny file-read* file-write* (literal %q))", sbplEscape(p))
			subIdx := strings.Index(profile, subRule)
			litIdx := strings.Index(profile, litRule)
			if subIdx < 0 || litIdx < 0 {
				t.Fatalf("profile missing DeniedPaths subpath/literal rules for %q:\n%s", p, profile)
			}
			if subIdx < firstDeniedIdx {
				firstDeniedIdx = subIdx
			}
			if litIdx < firstDeniedIdx {
				firstDeniedIdx = litIdx
			}
		}

		// Seatbelt last-match-wins ordering: WritablePaths allows < ReadOnlyPaths denies < DeniedPaths denies.
		if policy.ReadOnlySweep && lastWritableIdx >= firstReadOnlyIdx {
			t.Fatalf("ReadOnlyPaths deny appeared before WritablePaths allow (writable=%d ro=%d)", lastWritableIdx, firstReadOnlyIdx)
		}
		if lastReadOnlyIdx >= firstDeniedIdx {
			t.Fatalf("DeniedPaths deny appeared before ReadOnlyPaths deny (ro=%d denied=%d)", lastReadOnlyIdx, firstDeniedIdx)
		}
	})
}
