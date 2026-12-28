package plugins

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func TestStdioDeadlineInterruptsBlockedWrite(t *testing.T) {
	r, w := io.Pipe()
	defer func() { _ = r.Close() }()
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	s := &stdioRPCSession{stdin: w, stdout: r, frames: make(process.FrameWriter, 1), closed: make(chan struct{}), pending: map[int64]chan stdioRPCResult{}}
	done := make(chan error, 1)
	go func() { _, err := s.call(ctx, "tools/list", nil); done <- err }()
	select {
	case err := <-done:
		bridge := &connectorBridgeServer{stdioSession: s}
		if bridge.liveStdioLocked() != nil {
			t.Fatal("blocked writer left a reusable session")
		}
		if !errors.Is(err, context.DeadlineExceeded) || len(s.pending) != 0 {
			t.Fatalf("pending request: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("blocked after cancellation")
	}
}

func TestOversizedStdioReplyRetainsAmbiguousOutcome(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixture")
	}
	path := filepath.Join(t.TempDir(), "oversize")
	if err := os.WriteFile(path, []byte("#!/bin/sh\nread -r line\nprintf '%2200000s\\n' x\n"), 0700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	session, err := startStdioRPC(ctx, path, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = session.close() }()
	_, err = toolResult(session.call(ctx, "tools/call", nil))
	if !errors.Is(err, errOutcomeUnknown) || !errors.Is(err, errFrameTooLarge) {
		t.Fatalf("unexpected failure: %v", err)
	}
}

func TestConnectorBridgeRepeatedClosePreservesCleanupUnconfirmedError(t *testing.T) {
	bridge, err := openConnectorBridgeServer(t.Context(), mcpproxy.OperationIdentity{OperationID: "op-bridge-close"}, resolvedConnector{
		pluginID: "sample",
		spec:     ConnectorSpec{ID: "chat", Transport: "stdio"},
	})
	if err != nil {
		t.Fatalf("openConnectorBridgeServer: %v", err)
	}
	bridge.mu.Lock()
	bridge.initCloseErr = mcpproxy.ErrCleanupUnconfirmed
	bridge.mu.Unlock()

	err1 := bridge.close()
	if !errors.Is(err1, mcpproxy.ErrCleanupUnconfirmed) {
		t.Fatalf("first close() = %v, want ErrCleanupUnconfirmed", err1)
	}
	err2 := bridge.close()
	if !errors.Is(err2, mcpproxy.ErrCleanupUnconfirmed) {
		t.Fatalf("second close() = %v, want ErrCleanupUnconfirmed", err2)
	}

	// Verify concurrent repeated callers also observe the stored close error.
	var wg sync.WaitGroup
	errs := make(chan error, 4)
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs <- bridge.close()
		}()
	}
	wg.Wait()
	close(errs)
	for got := range errs {
		if !errors.Is(got, mcpproxy.ErrCleanupUnconfirmed) {
			t.Fatalf("concurrent close() = %v, want ErrCleanupUnconfirmed", got)
		}
	}
}
