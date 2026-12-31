//go:build windows

package mcpproxy

import "testing"

func createTestFIFO(t *testing.T, _ string) bool {
	t.Helper()
	return false
}
