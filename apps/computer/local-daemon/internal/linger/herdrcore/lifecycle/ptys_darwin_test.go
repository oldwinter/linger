//go:build darwin

package lifecycle

import (
	"fmt"
	"testing"
)

func TestReadDarwinPTYUsageSimulated511And430(t *testing.T) {
	names := make([]string, 0, 440)
	for i := 0; i < 430; i++ {
		names = append(names, fmt.Sprintf("ttys%03d", i))
	}
	// Non-PTY entries that must be ignored.
	names = append(names, "tty", "ttys", "ttysa0", "ptmx", "null", "ttys001a")

	usage, err := readDarwinPTYUsage(
		func() (int, error) { return 511, nil },
		func() ([]string, error) { return names, nil },
	)
	if err != nil {
		t.Fatalf("readDarwinPTYUsage error: %v", err)
	}
	if usage.Used != 430 || usage.Max != 511 || usage.Reserve != 102 {
		t.Fatalf("got %+v, want {Used:430 Max:511 Reserve:102}", usage)
	}
}
