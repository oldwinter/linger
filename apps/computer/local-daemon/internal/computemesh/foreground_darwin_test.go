//go:build darwin

package computemesh

import (
	"bytes"
	"context"
	"testing"
	"time"
)

func TestIsForegroundCacheFreshHandlesTTLAndNegativeClockStep(t *testing.T) {
	t.Parallel()

	base := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	if !isForegroundCacheFresh(base, base) {
		t.Fatal("zero-age entry must be fresh")
	}
	if !isForegroundCacheFresh(base.Add(foregroundASNCacheTTL-time.Millisecond), base) {
		t.Fatal("entry just under TTL must be fresh")
	}
	if isForegroundCacheFresh(base.Add(foregroundASNCacheTTL), base) {
		t.Fatal("entry at TTL must be expired")
	}
	if isForegroundCacheFresh(base.Add(-time.Second), base) {
		t.Fatal("entry cached in the future after backward clock step must not be treated as fresh")
	}
}

func TestLimitedForegroundBufferCapsOutputAndDrainsWrites(t *testing.T) {
	t.Parallel()

	out := &limitedForegroundBuffer{max: 16}
	payload := bytes.Repeat([]byte("A"), 64)
	n, err := out.Write(payload)
	if err != nil || n != len(payload) {
		t.Fatalf("Write returned (%d, %v), want (%d, nil)", n, err, len(payload))
	}
	if got := out.buf.Len(); got != 16 {
		t.Fatalf("buffer length = %d, want 16", got)
	}
	n2, err := out.Write([]byte("extra"))
	if err != nil || n2 != 5 {
		t.Fatalf("second Write returned (%d, %v), want (5, nil)", n2, err)
	}
	if got := out.buf.String(); got != "AAAAAAAAAAAAAAAA" {
		t.Fatalf("buffer contents = %q, want 16 As", got)
	}
}

func TestRunForegroundCmdSafeCancellationAndShortLivedExit(t *testing.T) {
	t.Parallel()

	// Short-lived command exits cleanly and returns stdout.
	out, ok := runForegroundCmd(context.Background(), "/bin/echo", "ASN:0x0-0x1")
	if !ok || out != "ASN:0x0-0x1\n" {
		t.Fatalf("runForegroundCmd echo = (%q, %v), want (ASN:0x0-0x1\\n, true)", out, ok)
	}

	// Slow command terminates cleanly on parent context cancellation without PID/PGID reuse races.
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, ok := runForegroundCmd(ctx, "/bin/sleep", "5"); ok {
		t.Fatal("expected cancelled sleep command to fail cleanly")
	}
}
