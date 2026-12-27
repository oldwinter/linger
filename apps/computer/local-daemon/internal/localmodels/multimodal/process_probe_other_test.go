//go:build !unix

package multimodal

import (
	"testing"
	"time"
)

const supportsProcessAliveProbe = false

func processAlive(_ int) bool {
	return false
}

func assertGrandchildReaped(t *testing.T, _ int, _ time.Duration) {
	t.Helper()
}
