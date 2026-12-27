//go:build !windows

package provider

import (
	"os"
	"testing"
)

func TestMain(m *testing.M) {
	code := m.Run()
	cleanupAntigravityFakeBinary()
	os.Exit(code)
}
