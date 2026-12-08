package native

import (
	"slices"
	"testing"
)

func TestResidentShapeEnvDropsTempAndGoTmpDir(t *testing.T) {
	input := []string{
		"PATH=/usr/bin",
		"TMPDIR=/tmp/op-1",
		"TMP=/tmp/op-1",
		"TEMP=/tmp/op-1",
		"GOTMPDIR=/tmp/op-1",
		"gotmpdir=/tmp/op-1",
		"HOME=/Users/dev",
	}
	want := []string{"PATH=/usr/bin", "HOME=/Users/dev"}

	cases := []struct {
		name string
		fn   func([]string) []string
	}{
		{name: "claude", fn: claudeShapeEnv},
		{name: "antigravity", fn: antigravityShapeEnv},
		{name: "pi", fn: piShapeEnv},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.fn(input); !slices.Equal(got, want) {
				t.Fatalf("%s shape env = %v, want %v", tc.name, got, want)
			}
		})
	}
}
