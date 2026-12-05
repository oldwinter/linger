//go:build !unix

package multimodal

import (
	"testing"
	"time"
)

func assertGrandchildReaped(t *testing.T, _ int, _ time.Duration) {
	t.Helper()
}
