//go:build darwin

package workspace

import (
	"slices"
	"testing"
)

func TestAntigravityKeychainMetadataArgsNeverPromptForSecret(t *testing.T) {
	t.Parallel()
	args := antigravityKeychainMetadataArgs()
	want := []string{"find-generic-password", "-s", "gemini", "-a", "antigravity"}
	if !slices.Equal(args, want) {
		t.Fatalf("args = %v, want %v", args, want)
	}
	for _, forbidden := range []string{"-w", "-g"} {
		if slices.Contains(args, forbidden) {
			t.Fatalf("zero-prompt metadata args must never contain %q: %v", forbidden, args)
		}
	}
}
